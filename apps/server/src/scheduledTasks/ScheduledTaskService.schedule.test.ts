import * as Scheduler from "../scheduling/Scheduler.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, expect, it } from "@effect/vitest";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  MessageId,
  ThreadId,
  UltraBot,
  RunId,
  ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const decodeBot = Schema.decodeEffect(UltraBot);
const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect("keeps one queued occurrence of a recurring task while its bound thread is busy", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    // The bound thread's own run never finishes, so every scheduled send lands
    // in its queue and stays there.
    const activeRun = {
      id: RunId.make("run:busy"),
      status: "running",
      userMessageId: MessageId.make("message:busy"),
    } as OrchestrationV2Run;
    const thread = yield* Ref.make<{
      readonly runs: ReadonlyArray<OrchestrationV2Run>;
      readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
      readonly providerThreads: ReadonlyArray<never>;
    }>({ runs: [activeRun], messages: [], providerThreads: [] });
    const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const sql = yield* SqlClient.SqlClient;
    const outcomeDuringLookup = yield* Ref.make(false);
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      ManagedPolicy.layerTest(),
      // Capture the poll pass so the test drives each due interval directly.
      Layer.mock(Scheduler.Scheduler)({
        register: (name, work) =>
          name !== "scheduled-tasks"
            ? Effect.void
            : Effect.context<Effect.Services<typeof work>>().pipe(
                Effect.flatMap((context) =>
                  Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                ),
              ),
      }),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        sendToThread: (input) =>
          Ref.modify(thread, (current) => {
            const run = {
              id: RunId.make(`run:${input.messageId}`),
              status: "queued",
              userMessageId: input.messageId,
            } as OrchestrationV2Run;
            const message = {
              id: input.messageId,
              threadId: input.threadId,
              runId: run.id,
              role: "user",
              text: input.text,
              ...(input.scheduledTaskId === undefined
                ? {}
                : { scheduledTaskId: input.scheduledTaskId }),
            } as OrchestrationV2ConversationMessage;
            return [
              {
                delivery: "queued",
                run,
                message,
              } as ThreadManagementService.ThreadManagementSendResult,
              {
                ...current,
                runs: [...current.runs, run],
                messages: [...current.messages, message],
              },
            ];
          }),
        getThreadRecords: (_id, fields) =>
          Effect.gen(function* () {
            if (
              fields.some((field) => field === "messages") &&
              (yield* Ref.get(outcomeDuringLookup))
            ) {
              yield* Ref.set(outcomeDuringLookup, false);
              yield* sql`UPDATE scheduled_tasks SET last_run_status = 'failed',
                last_run_error = 'Provider failed' WHERE task_id = 'scheduled-task:busy-thread'`;
            }
            return (yield* Ref.get(thread)) as never;
          }).pipe(Effect.orDie),
        getThreadShell: () =>
          Effect.succeed({
            projectId: "project-busy-thread",
            deletedAt: null,
            archivedAt: null,
          } as never),
      }),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeUpsertInput({
          id: "scheduled-task:busy-thread",
          title: "Check progress",
          prompt: "Check progress",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project-busy-thread",
          threadId: "thread:busy",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );

      for (let interval = 0; interval < 3; interval++) {
        yield* TestClock.adjust("61 seconds");
        yield* Effect.flatten(Ref.get(runDueWork));
      }

      const queuedOccurrencesOf = (taskId: typeof task.id) =>
        Ref.get(thread).pipe(
          Effect.map(
            ({ runs, messages }) =>
              runs
                .filter((run) => run.status === "queued")
                .map((run) => messages.find((message) => message.id === run.userMessageId))
                .filter((message) => message?.scheduledTaskId === taskId).length,
          ),
        );
      const queuedOccurrences = queuedOccurrencesOf(task.id);
      expect(yield* queuedOccurrences).toBe(1);
      // Skipped intervals still move the schedule forward.
      const [listed] = (yield* service.list()).tasks;
      expect(Date.parse(listed?.nextRunAt ?? "")).toBeGreaterThan(
        Date.parse("2026-07-01T09:03:03.000Z"),
      );

      yield* Ref.update(thread, (current) => ({
        ...current,
        runs: current.runs.map((run) =>
          run.status === "queued" ? { ...run, queueHeld: true } : run,
        ),
      }));
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      const [blocked] = (yield* service.list()).tasks;
      expect(blocked?.lastRunStatus).toBe("failed");
      expect(blocked?.lastRunError).toBe(
        "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.",
      );
      expect(yield* queuedOccurrences).toBe(1);

      // The prior run can finish while the poll is looking up its held occurrence.
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL
        WHERE task_id = ${task.id}`;
      yield* Ref.set(outcomeDuringLookup, true);
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      const [raced] = (yield* service.list()).tasks;
      expect(raced?.lastRunStatus).toBe("failed");
      expect(raced?.lastRunError).toBe("Provider failed");
      expect(Date.parse(raced?.nextRunAt ?? "")).toBeGreaterThan(
        Date.parse(blocked?.nextRunAt ?? ""),
      );

      // Run now is an explicit request, so it still queues behind the held one.
      yield* service.runNow({ id: task.id });
      expect(yield* queuedOccurrences).toBe(2);

      // Once the queued copies start, the next interval sends again.
      yield* Ref.update(thread, (current) => ({
        ...current,
        runs: current.runs.map((run) =>
          run.status === "queued" ? ({ ...run, status: "running" } as OrchestrationV2Run) : run,
        ),
      }));
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      expect(yield* queuedOccurrences).toBe(1);
      const [resumed] = (yield* service.list()).tasks;
      expect(resumed?.lastRunStatus).toBe("succeeded");
      expect(resumed?.lastRunError).toBeNull();

      // A one-time task's only scheduled occurrence still sends behind a queued Run now.
      const { task: once } = yield* service.upsert(
        yield* decodeUpsertInput({
          id: "scheduled-task:busy-thread-once",
          title: "Check once",
          prompt: "Check once",
          enabled: true,
          schedule: { type: "once", runAt: "2026-07-01T09:07:00.000Z" },
          projectId: "project-busy-thread",
          threadId: "thread:busy",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }),
      );
      yield* service.runNow({ id: once.id });
      yield* TestClock.adjust("61 seconds");
      yield* Effect.flatten(Ref.get(runDueWork));
      expect(yield* queuedOccurrencesOf(once.id)).toBe(2);
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "idle polls still wake for tasks saved later, recorded due times, and beside far-future tasks",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const launched = yield* Deferred.make<string>();
      const layerDependencies = Layer.mergeAll(
        NodeCrypto.layer,
        Scheduler.layer,
        ManagedPolicy.layerTest(),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Deferred.succeed(launched, input.title).pipe(
              Effect.as({ threadId: "thread-idle-poll", resumed: false } as never),
            ),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({}),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        // The first poll finds no tasks and remembers that nothing is due.
        yield* TestClock.adjust("6 seconds");
        // Its year-10000+ next run sorts first as text; it must not hide the task below.
        yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Far future",
            prompt: "Review the open pull requests.",
            enabled: true,
            schedule: { type: "interval", everyMs: 3e14 },
            projectId: "project-idle-poll",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        const created = yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Idle poll",
            prompt: "Review the open pull requests.",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: "project-idle-poll",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        // This poll records the new task's due time; the later ones must still fire it.
        yield* TestClock.adjust("6 seconds");
        yield* TestClock.adjust("60 seconds");
        expect(yield* Deferred.await(launched)).toBe(created.task.title);
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a fixed-time slot missed while the server was off shows on the task", () =>
  Effect.gen(function* () {
    const at = (hour: number, minute = 0, day = 1) =>
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 7, day, hour, minute, second: 0, millisecond: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      );
    yield* TestClock.setTime(DateTime.toEpochMillis(at(8)));
    const launches = yield* Ref.make(0);
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: () =>
          Ref.update(launches, (count) => count + 1).pipe(
            Effect.as({ threadId: "thread-missed-slot", resumed: false } as never),
          ),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    const withServer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))),
      );

    const taskId = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const { task } = yield* service.upsert(
          yield* decodeUpsertInput({
            title: "Morning bookkeeping",
            prompt: "Update yesterday's notes.",
            enabled: true,
            schedule: { type: "fixed_time", timeOfDay: "09:00" },
            projectId: "project-missed-slot",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "codex", model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );
        yield* service.runNow({ id: task.id });
        return task.id;
      }),
    );

    // The server is off across the 09:00 slot and comes back at 09:30.
    yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 30)));
    const [listed] = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        return (yield* service.list()).tasks;
      }),
    );

    expect(listed?.id).toBe(taskId);
    expect(yield* Ref.get(launches)).toBe(1);
    expect(listed?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 2))));
    // The skipped slot must not read as the earlier manual run's clean success.
    expect({ status: listed?.lastRunStatus, error: listed?.lastRunError }).not.toEqual({
      status: "succeeded",
      error: null,
    });

    // Off again across the next slot, it comes back five minutes into the one after: that one runs.
    yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 5, 3)));
    const [later] = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        return (yield* service.list()).tasks;
      }),
    );

    expect(yield* Ref.get(launches)).toBe(2);
    expect(later?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 4))));

    // It stops during that run and stays off across the next slot. Five minutes into the one
    // after, that one runs too.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running'`;
    yield* TestClock.setTime(DateTime.toEpochMillis(at(9, 5, 5)));
    const [recovered] = yield* withServer(
      Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* TestClock.adjust("6 seconds");
        return (yield* service.list()).tasks;
      }),
    );

    expect(yield* Ref.get(launches)).toBe(3);
    expect(recovered?.nextRunAt).toBe(DateTime.formatIso(DateTime.toUtc(at(9, 0, 6))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "holds a fresh-session occurrence while the previous one awaits its background work",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
      const taskId = "scheduled-task:awaiting";
      // The previous occurrence ended its turn after registering a wait on a running command.
      const previousRun = {
        id: RunId.make("run:previous"),
        status: "completed",
        userMessageId: MessageId.make("message:previous"),
      } as OrchestrationV2Run;
      const records = {
        thread: { activeProviderThreadId: "provider-thread:previous" },
        runs: [previousRun],
        messages: [
          {
            id: previousRun.userMessageId,
            runId: previousRun.id,
            role: "user",
            text: "Run the check",
            scheduledTaskId: taskId,
          },
        ],
        providerThreads: [
          {
            id: "provider-thread:previous",
            status: "idle",
            pendingBackgroundTasks: [
              { kind: "command", taskId: "bg-1", runId: previousRun.id, awaited: true },
            ],
          },
        ],
        turnItems: [],
      };
      const sends = yield* Ref.make(0);
      const runDueWork = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const layerDependencies = Layer.mergeAll(
        NodeCrypto.layer,
        ManagedPolicy.layerTest(),
        Layer.mock(Scheduler.Scheduler)({
          register: (name, work) =>
            name !== "scheduled-tasks"
              ? Effect.void
              : Effect.context<Effect.Services<typeof work>>().pipe(
                  Effect.flatMap((context) =>
                    Ref.set(runDueWork, work.pipe(Effect.provideContext(context), Effect.ignore)),
                  ),
                ),
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          sendToThread: (input) =>
            Ref.update(sends, (count) => count + 1).pipe(
              Effect.as({
                delivery: "started",
                run: { id: RunId.make(`run:${input.messageId}`), status: "running" },
              } as ThreadManagementService.ThreadManagementSendResult),
            ),
          getThreadRecords: () => Effect.succeed(records as never),
          getThreadProjection: () => Effect.succeed(records as never),
          getThreadShell: () =>
            Effect.succeed({
              projectId: "project-awaiting",
              deletedAt: null,
              archivedAt: null,
            } as never),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        yield* service.upsert(
          yield* decodeUpsertInput({
            id: taskId,
            title: "Run the check",
            prompt: "Run the check",
            enabled: true,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: "project-awaiting",
            threadId: "thread:awaiting",
            threadMode: "fresh_session",
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
            runtimeMode: "full-access",
            interactionMode: "default",
          }),
        );

        yield* TestClock.adjust("61 seconds");
        yield* Effect.flatten(Ref.get(runDueWork));

        expect(yield* Ref.get(sends)).toBe(0);
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("a dispatch that never returns does not stop other due tasks", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const launched = yield* Ref.make<ReadonlyArray<string>>([]);
    const layerDependencies = Layer.mergeAll(
      NodeCrypto.layer,
      Scheduler.layer,
      ManagedPolicy.layerTest(),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        launch: (input) =>
          Ref.update(launched, (titles) => [...titles, input.title]).pipe(
            Effect.andThen(
              input.title === "Hangs"
                ? Effect.never
                : Effect.succeed({ threadId: `thread-${input.title}`, resumed: false } as never),
            ),
          ),
        isNonGitProject: () => Effect.succeed(false),
      }),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(SecretRequests.SecretRequests)({}),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const upsert = (title: string) =>
        decodeUpsertInput({
          title,
          prompt: "Review the open pull requests.",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          projectId: "project-hung-dispatch",
          workspaceStrategy: { type: "root" },
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
        }).pipe(Effect.flatMap(service.upsert));
      yield* upsert("Hangs");
      yield* TestClock.adjust("1 second");
      yield* upsert("Healthy");
      // Both are due within one tick; the first one's launch never returns.
      for (let minute = 0; minute < 5; minute++) yield* TestClock.adjust("61 seconds");
      expect(yield* Ref.get(launched)).toContain("Healthy");
    }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(layerDependencies))));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect(
  "shares Bot bindings across manual and timed wakes, preserves ownership and refuses paused triggers",
  () =>
    Effect.gen(function* () {
      const launching = yield* Deferred.make<ThreadId>();
      const release = yield* Deferred.make<void>();
      const child = ThreadId.make("thread:child");
      const sql = yield* SqlClient.SqlClient;
      const expire = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const interruptions = yield* Ref.make<
        readonly ThreadManagementService.ThreadManagementInterruptInput[]
      >([]);
      const startedAt = yield* DateTime.now;
      const sends = yield* Ref.make<readonly ThreadManagementService.ThreadManagementSendInput[]>(
        [],
      );
      const launches = yield* Ref.make<readonly ThreadLaunchService.ThreadLaunchInput[]>([]);
      const deps = Layer.mergeAll(
        NodeCrypto.layer,
        ManagedPolicy.layerTest(),
        Layer.mock(Scheduler.Scheduler)({
          register: (name, work) =>
            name === "bot-timeouts"
              ? Effect.context<Effect.Services<typeof work>>().pipe(
                  Effect.flatMap((context) =>
                    Ref.set(expire, work.pipe(Effect.provideContext(context), Effect.orDie)),
                  ),
                )
              : Effect.void,
        }),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Ref.update(launches, (previous) => [...previous, input]).pipe(
              Effect.andThen(Deferred.succeed(launching, input.threadId!)),
              Effect.andThen(Deferred.await(release)),
              Effect.as({
                threadId: input.threadId,
                projection: {
                  runs: [
                    { id: RunId.make("run:first"), userMessageId: input.initialMessage?.messageId },
                  ],
                },
              } as never),
            ),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: (id) =>
            Effect.gen(function* () {
              const parent = yield* Deferred.await(launching);
              return {
                lineage:
                  id === child
                    ? { relationshipToParent: "subagent", parentThreadId: parent }
                    : { relationshipToParent: null },
                projectId: "project:bot",
                runtimeMode: "approval-required",
                interactionMode: "default",
              } as never;
            }),
          getThreadRecords: () =>
            Effect.succeed({ runs: [{ id: "run:first", startedAt }] } as never),
          interruptThread: (input) =>
            Ref.update(interruptions, (previous) => [...previous, input]).pipe(
              Effect.as({ type: "interrupt_requested" } as never),
            ),
          sendToThread: (input) =>
            Ref.update(sends, (previous) => [...previous, input]).pipe(
              Effect.as({ run: { id: RunId.make("run:next") } } as never),
            ),
          getProjectThreadRecords: () => Effect.succeed({ runs: [] } as never),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: () => Effect.succeed(false),
        }),
        Layer.mock(SecretRequests.SecretRequests)({}),
      );
      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const bot = yield* decodeBot({
          id: "bot:fixture",
          name: "Fixture",
          description: "",
          instructions: "Review the fixture.",
          enabled: true,
          projectId: "project:bot",
          modelSelection: { instanceId: "codex", model: "initial" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          threadMode: "continue",
          scheduling: "disabled",
          limitMinutes: 1,
        });
        yield* service.botCommand({ type: "save", bot, create: true });
        expect((yield* service.list()).bots).toEqual([bot]);
        const wake = service.botCommand({ type: "run", id: bot.id, assignment: "First" });
        yield* sql`CREATE TRIGGER reject_wake BEFORE INSERT ON ultra_bot_runs BEGIN SELECT RAISE(ABORT,'blocked'); END`;
        yield* Effect.flip(wake);
        expect(yield* Ref.get(launches)).toHaveLength(0);
        yield* sql`DROP TRIGGER reject_wake`;
        const pending = yield* Effect.forkChild(wake);
        const threadId = yield* Deferred.await(launching);
        yield* Effect.flip(service.botAuthority(threadId));
        yield* Effect.flip(service.botAuthority(child));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(pending);
        yield* Effect.flatten(Ref.get(expire));
        const privateContext = (messageId: MessageId) =>
          sql<{ private_context: string }>`
            SELECT private_context FROM ultra_bot_runs
            WHERE thread_id = ${threadId} AND message_id = ${messageId} AND bot_id = ${bot.id}
          `;
        const first = (yield* Ref.get(launches))[0]?.initialMessage;
        assert.isDefined(first);
        assert.isDefined(first.messageId);
        expect(first.text).toBe("First");
        expect(yield* privateContext(first.messageId)).toEqual([
          { private_context: "Review the fixture." },
        ]);
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
         VALUES('run:first',${threadId},1,'fixture','running',${DateTime.formatIso(startedAt)},'{}')`;
        yield* Effect.flatten(Ref.get(expire));
        expect(yield* Ref.get(interruptions)).toHaveLength(0);
        yield* TestClock.adjust("61 seconds");
        yield* Effect.flatten(Ref.get(expire));
        yield* Effect.flatten(Ref.get(expire));
        expect(yield* Ref.get(interruptions)).toMatchObject([
          { threadId, runId: "run:first", reason: "Bot maximum run time exceeded." },
        ]);
        yield* Effect.flip(service.botAuthority(threadId));
        const trigger = yield* decodeUpsertInput({
          ...bot,
          botId: bot.id,
          id: "task:fixture",
          title: "Timer",
          prompt: "Next",
          schedule: { type: "interval", everyMs: 60000 },
          workspaceStrategy: { type: "root" },
        });
        const { task } = yield* service.upsert(trigger);
        const edited = {
          ...bot,
          threadMode: "fresh_session" as const,
          scheduling: "self" as const,
          modelSelection: { ...bot.modelSelection, model: "updated" },
        };
        yield* service.botCommand({ type: "save", bot: edited, create: false });
        yield* Effect.flip(service.botAuthority(threadId, task));
        yield* service.botCommand({
          type: "save",
          bot: { ...edited, scheduling: "all" },
          create: false,
        });
        expect((yield* service.botAuthority(threadId, task))?.scheduling).toBe("all");
        const replay = yield* service.upsert(
          { ...trigger, createdBy: "agent", creationSource: "mcp" },
          bot.id,
        );
        expect(replay.task.creatorBotId).toBeUndefined();
        expect(replay.task.createdBy).toBe("user");
        expect(replay.task.creationSource).toBe("web");
        yield* service.botCommand({ type: "save", bot: edited, create: false });
        yield* Effect.flip(service.botAuthority(child, replay.task));
        const own = yield* service.upsert(
          { ...trigger, id: undefined, createdBy: "agent" },
          bot.id,
        );
        expect((yield* service.botAuthority(child, own.task))?.id).toBe(bot.id);
        yield* service.runNow({ id: task.id });
        const timed = yield* Ref.get(sends);
        expect(timed).toMatchObject([
          {
            threadId,
            freshContext: true,
            modelSelection: edited.modelSelection,
            text: "Next",
          },
        ]);
        expect(yield* privateContext(timed[0]!.messageId)).toEqual([
          { private_context: "Review the fixture." },
        ]);
        const history = yield* service.botCommand({ type: "history", id: bot.id, offset: 0 });
        expect(history.runs).toMatchObject([
          { threadId, runId: "run:next", triggerName: "Timer", status: null },
          { threadId, runId: "run:first", assignment: "First", timedOut: true },
        ]);
        yield* service.botCommand({
          type: "save",
          bot: { ...edited, enabled: false },
          create: false,
        });
        yield* Effect.flip(service.runNow({ id: task.id }));
        expect(yield* Ref.get(sends)).toHaveLength(1);
        yield* TestClock.adjust("2 minutes");
        yield* service.botCommand({ type: "setEnabled", id: bot.id, enabled: true });
        const next = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
        expect((yield* service.find(task.id))?.nextRunAt).toBe(next);
        yield* service.botCommand({ type: "setEnabled", id: bot.id, enabled: false });
        const once = yield* service.upsert({
          ...trigger,
          id: undefined,
          schedule: { type: "once", runAt: next },
        });
        yield* TestClock.adjust("2 minutes");
        yield* Effect.flip(service.botCommand({ type: "save", bot: edited, create: false }));
        expect((yield* service.list()).bots?.[0]?.enabled).toBe(false);
        yield* service.setEnabled({ id: once.task.id, enabled: false });
        yield* service.botCommand({ type: "save", bot: edited, create: false });
        expect((yield* service.find(task.id))?.nextRunAt).toBe(
          DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 })),
        );
        expect((yield* service.find(once.task.id))?.enabled).toBe(false);
        yield* service.botCommand({ type: "delete", id: bot.id });
        expect((yield* service.list()).tasks).toHaveLength(0);
        yield* Effect.flip(service.botAuthority(threadId));
      }).pipe(Effect.provide(ScheduledTaskService.layer.pipe(Layer.provide(deps))));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
