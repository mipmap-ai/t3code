import { assert, expect, it } from "@effect/vitest";
import {
  type MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  type ScheduledTaskListResult,
  ScheduledTaskUpsertInput,
  ThreadId,
  UltraBot,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeScheduledTaskServiceLayer } from "../../testkit/ScheduledTaskHarness.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import type * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeBot = Schema.decodeEffect(UltraBot);
const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect(
  "event triggers delay execution by delaySeconds, default to immediate, and cancel when paused",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sentPrompts = yield* Ref.make<Array<string>>([]);
      const immediateRan = yield* Deferred.make<void>();
      const delayedRan = yield* Deferred.make<void>();
      const threadId = ThreadId.make("thread:event-delay");
      const layer = makeScheduledTaskServiceLayer({
        sql,
        scheduler: { register: () => Effect.void },
        decorateThreadManagement: (real) => ({
          ...real,
          getThreadShell: (id) =>
            Effect.succeed({
              ...liveThreadShell(id),
              projectId: ProjectId.make("project:test"),
            }),
          getThreadRecords: () =>
            Effect.succeed({ runs: [], providerThreads: [], messages: [] } as never),
          sendToThread: (input) =>
            Ref.update(sentPrompts, (all) => [...all, input.text]).pipe(
              Effect.andThen(
                input.text.includes("Immediate disk check")
                  ? Deferred.succeed(immediateRan, undefined)
                  : input.text.includes("Delayed disk check")
                    ? Deferred.succeed(delayedRan, undefined)
                    : Effect.void,
              ),
              Effect.as({} as never),
            ),
        }),
      });

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const baseInput = {
          enabled: true,
          projectId: ProjectId.make("project:test"),
          threadId,
          workspaceStrategy: { type: "root" as const },
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access" as const,
          interactionMode: "default" as const,
        };

        // Legacy / no-offset event trigger runs immediately
        yield* service.upsert({
          ...baseInput,
          id: ScheduledTaskId.make("task:event-immediate"),
          title: "Immediate disk check",
          prompt: "Immediate disk check",
          schedule: { type: "event", event: "host.disk.low" },
        });

        // Delayed event trigger waits 5 minutes (300s) before firing
        yield* service.upsert({
          ...baseInput,
          id: ScheduledTaskId.make("task:event-delayed"),
          title: "Delayed disk check",
          prompt: "Delayed disk check",
          schedule: { type: "event", event: "host.disk.low", delaySeconds: 300 },
        });

        // Delayed event trigger that will be paused before the offset elapses
        const cancelledTask = yield* service.upsert({
          ...baseInput,
          id: ScheduledTaskId.make("task:event-cancelled"),
          title: "Cancelled disk check",
          prompt: "Cancelled disk check",
          schedule: { type: "event", event: "host.disk.low", delaySeconds: 300 },
        });

        // Delayed event trigger whose delay is edited before the offset elapses
        const editedTask = yield* service.upsert({
          ...baseInput,
          id: ScheduledTaskId.make("task:event-edited"),
          title: "Edited disk check",
          prompt: "Edited disk check",
          schedule: { type: "event", event: "host.disk.low", delaySeconds: 300 },
        });

        const first = yield* service.triggerEvent({
          event: "host.disk.low",
          episodeKey: "host.disk.low:1000",
          details: "Event: host.disk.low\nLevel: elevated",
        });
        assert.deepEqual(first, { triggered: 4, skipped: 0 });

        yield* Deferred.await(immediateRan);
        assert.lengthOf(yield* Ref.get(sentPrompts), 1);

        // Duplicate episode while delayed tasks are pending is skipped
        const dup = yield* service.triggerEvent({
          event: "host.disk.low",
          episodeKey: "host.disk.low:1000",
          details: "Event: host.disk.low\nLevel: elevated",
        });
        assert.deepEqual(dup, { triggered: 0, skipped: 4 });

        // Advance 4 minutes: delayed tasks must still not have fired
        yield* TestClock.adjust("240 seconds");
        assert.lengthOf(yield* Ref.get(sentPrompts), 1);

        // Pause one delayed trigger and update another's delay before the 5-minute offset elapses
        yield* service.setEnabled({ id: cancelledTask.task.id, enabled: false });
        yield* service.upsert({
          ...baseInput,
          id: editedTask.task.id,
          title: "Edited disk check",
          prompt: "Edited disk check",
          schedule: { type: "event", event: "host.disk.low", delaySeconds: 600 },
        });

        // Advance remaining 60 seconds: only the untouched delayed trigger runs
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.await(delayedRan);
        const prompts = yield* Ref.get(sentPrompts);
        assert.lengthOf(prompts, 2);
        assert.isTrue(prompts.some((p) => p.includes("Immediate disk check")));
        assert.isTrue(
          prompts.some(
            (p) => p.includes("Delayed disk check") && p.includes("Event: host.disk.low"),
          ),
        );
        assert.isFalse(prompts.some((p) => p.includes("Cancelled disk check")));
        assert.isFalse(prompts.some((p) => p.includes("Edited disk check")));
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("pausing a delayed event trigger after its run starts does not interrupt the run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sendStarted = yield* Deferred.make<void>();
    const releaseSend = yield* Deferred.make<void>();
    const sendFinished = yield* Deferred.make<void>();
    const interrupted = yield* Ref.make(false);
    const threadId = ThreadId.make("thread:event-delay-in-flight");
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
      decorateThreadManagement: (real) => ({
        ...real,
        getThreadShell: (id) =>
          Effect.succeed({
            ...liveThreadShell(id),
            projectId: ProjectId.make("project:test"),
          }),
        getThreadRecords: () =>
          Effect.succeed({ runs: [], providerThreads: [], messages: [] } as never),
        sendToThread: () =>
          Deferred.succeed(sendStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSend)),
            Effect.andThen(Deferred.succeed(sendFinished, undefined)),
            Effect.onInterrupt(() => Ref.set(interrupted, true)),
            Effect.as({} as never),
          ),
      }),
    });

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert({
        id: ScheduledTaskId.make("task:event-delay-in-flight"),
        title: "In-flight delayed check",
        prompt: "In-flight delayed check",
        enabled: true,
        schedule: { type: "event", event: "host.disk.low", delaySeconds: 60 },
        projectId: ProjectId.make("project:test"),
        threadId,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });

      yield* service.triggerEvent({
        event: "host.disk.low",
        episodeKey: "host.disk.low:2000",
      });
      yield* TestClock.adjust("60 seconds");
      yield* Deferred.await(sendStarted);

      // Pausing after sendToThread started must not interrupt the running dispatch
      yield* service.setEnabled({ id: task.id, enabled: false });
      yield* Deferred.succeed(releaseSend, undefined);
      yield* Deferred.await(sendFinished);
      assert.isFalse(yield* Ref.get(interrupted));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("an owed wake is recorded only once it launches, and retried after the cooldown", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sends = yield* Queue.unbounded<void>();
    const settled = yield* Queue.unbounded<string>();
    let broken = true;
    const layer = makeScheduledTaskServiceLayer({
      sql,
      scheduler: { register: () => Effect.void },
      decorateThreadManagement: (real) => ({
        ...real,
        getThreadShell: (id) =>
          Effect.succeed({ ...liveThreadShell(id), projectId: ProjectId.make("project:test") }),
        getThreadRecords: () =>
          Effect.succeed({ runs: [], providerThreads: [], messages: [] } as never),
        sendToThread: () =>
          Queue.offer(sends, undefined).pipe(
            Effect.andThen(Effect.suspend(() => (broken ? Effect.die("offline") : Effect.void))),
            Effect.as({} as never),
          ),
      }),
    });

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const id = ScheduledTaskId.make("task:event-owed");
      yield* service.upsert({
        id,
        title: "Disk check",
        prompt: "Disk check",
        enabled: true,
        schedule: { type: "event", event: "host.disk.low", cooldownSeconds: 600 },
        projectId: ProjectId.make("project:test"),
        threadId: ThreadId.make("thread:event-owed"),
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      let owed = true;
      const offer = service.triggerEvent({
        event: "host.disk.low",
        episodeKey: "host.disk.low:1000",
        wakes: {
          isOwed: () => owed,
          record: (taskId) =>
            Effect.suspend(() => {
              owed = false;
              return Queue.offer(settled, taskId);
            }),
        },
      });

      assert.deepEqual(yield* offer, { triggered: 1, skipped: 0 });
      yield* Queue.take(sends);
      yield* service.subscribeList().pipe(
        Stream.filter(({ tasks }) => tasks.some((task) => task.lastRunStatus === "failed")),
        Stream.runHead,
      );
      assert.isTrue(owed);
      assert.deepEqual(yield* offer, { triggered: 0, skipped: 1 });

      broken = false;
      yield* TestClock.adjust("10 minutes");
      assert.deepEqual(yield* offer, { triggered: 1, skipped: 0 });
      assert.equal(yield* Queue.take(settled), id);
      yield* TestClock.adjust("10 minutes");
      assert.deepEqual(yield* offer, { triggered: 0, skipped: 1 });
      assert.equal(yield* Queue.size(sends), 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("pausing or deleting an event trigger or its Bot drops the delayed run", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const bot = yield* decodeBot({
        id: "bot:event-delay",
        name: "Event Delay",
        description: "",
        instructions: "Check the disk.",
        enabled: true,
        projectId: "project:test",
        modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
        scheduling: "disabled",
        limitMinutes: null,
      });
      const id = ScheduledTaskId.make("task:event-drop");
      const trigger = yield* decodeUpsertInput({
        ...bot,
        id,
        botId: bot.id,
        title: "Disk check",
        prompt: "Disk check",
        schedule: { type: "event", event: "host.disk.low", delaySeconds: 300 },
        workspaceStrategy: { type: "root" },
      });
      const createBot = service.botCommand({ type: "save", bot, create: true });
      const createTrigger = service.upsert(trigger);
      yield* createBot;
      yield* createTrigger;

      const send = service.triggerEvent({ event: "host.disk.low", episodeKey: "episode" });
      const drops = {
        pauseTrigger: Effect.andThen(
          service.setEnabled({ id, enabled: false }),
          service.setEnabled({ id, enabled: true }),
        ),
        deleteTrigger: Effect.andThen(service.delete({ id }), createTrigger),
        pauseBot: Effect.andThen(
          service.botCommand({ type: "setEnabled", id: bot.id, enabled: false }),
          service.botCommand({ type: "setEnabled", id: bot.id, enabled: true }),
        ),
        deleteBot: service
          .botCommand({ type: "delete", id: bot.id })
          .pipe(Effect.andThen(createBot), Effect.andThen(createTrigger)),
      };
      assert.deepEqual(yield* send, { triggered: 1, skipped: 0 });
      for (const [name, drop] of Object.entries(drops)) {
        assert.deepEqual(yield* send, { triggered: 0, skipped: 1 }, `pending before ${name}`);
        yield* drop;
        assert.deepEqual(yield* send, { triggered: 1, skipped: 0 }, `dropped by ${name}`);
      }
    }).pipe(
      Effect.provide(
        makeScheduledTaskServiceLayer({ sql, scheduler: { register: () => Effect.void } }),
      ),
    );
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("replaying an applied Bot patch republishes the live catalog to stale subscribers", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const layer = makeScheduledTaskServiceLayer({ sql });
    // Two services over one database: the writer's notifications never reach the reader's
    // subscribers, exactly as if the commit's notification had been interrupted.
    const writer = Context.get(
      yield* Layer.build(layer),
      ScheduledTaskService.ScheduledTaskService,
    );
    const reader = Context.get(
      yield* Layer.build(layer),
      ScheduledTaskService.ScheduledTaskService,
    );
    const botId = "bot:replay-notify";
    yield* writer.botCommand({
      type: "save",
      create: true,
      bot: {
        id: botId,
        name: "Replay Notify",
        description: "",
        instructions: "Report status.",
        enabled: true,
        projectId: ProjectId.make("project:test"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
        scheduling: "disabled",
        limitMinutes: null,
      },
    });

    const catalogs = yield* Queue.unbounded<ScheduledTaskListResult>();
    yield* reader.subscribeList().pipe(
      Stream.runForEach((result) => Queue.offer(catalogs, result)),
      Effect.forkChild,
    );
    const identityOf = (result: ScheduledTaskListResult) =>
      result.botIdentities?.find((identity) => identity.botId === botId);
    const awaitRevision = (revision: number) =>
      Effect.gen(function* () {
        while (true) {
          const result = yield* Queue.take(catalogs);
          if (identityOf(result)?.revision === revision) return result;
        }
      });
    const initial = identityOf(yield* Queue.take(catalogs));
    assert.isDefined(initial);
    const base = initial!.revision;

    const linkOnly = {
      operationId: "op:link-name",
      botId,
      expectedRevision: base,
      requestDigest: "digest:link-name",
      clear: [],
      links: [{ field: "name" as const, linkGroupId: "group-name" }],
    };
    const noValues = () => Effect.succeed({});
    const linked = yield* writer.patchBot(linkOnly, noValues);
    assert.deepInclude(linked, { status: "applied", revision: base + 1, replayed: false });
    const linkReplay = yield* reader.patchBot(linkOnly, noValues);
    assert.deepInclude(linkReplay, { status: "applied", revision: base + 1, replayed: true });
    assert.deepEqual(identityOf(yield* awaitRevision(base + 1))?.fieldLinks, [
      { field: "name", linkGroupId: "group-name" },
    ]);

    const definition = {
      operationId: "op:description",
      botId,
      expectedRevision: base + 1,
      requestDigest: "digest:description",
      clear: [],
      links: [],
    };
    const describe = () => Effect.succeed({ description: "Checks the build queue." });
    const described = yield* writer.patchBot(definition, describe);
    assert.deepInclude(described, { status: "applied", revision: base + 2, replayed: false });
    yield* reader.patchBot(definition, describe);
    const afterDefinition = yield* awaitRevision(base + 2);
    assert.equal(
      afterDefinition.bots?.find((bot) => bot.id === botId)?.description,
      "Checks the build queue.",
    );

    const later = {
      operationId: "op:link-description",
      botId,
      expectedRevision: base + 2,
      requestDigest: "digest:link-description",
      clear: [],
      links: [{ field: "description" as const, linkGroupId: "group-description" }],
    };
    yield* writer.patchBot(later, noValues);
    const staleReplay = yield* reader.patchBot(definition, describe);
    assert.deepInclude(staleReplay, { status: "applied", revision: base + 2, replayed: true });
    const latest = yield* awaitRevision(base + 3);
    assert.equal(
      latest.bots?.find((bot) => bot.id === botId)?.description,
      "Checks the build queue.",
    );
    assert.sameDeepMembers(
      [...(identityOf(latest)?.fieldLinks ?? [])],
      [
        { field: "name", linkGroupId: "group-name" },
        { field: "description", linkGroupId: "group-description" },
      ],
    );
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
      const layer = makeScheduledTaskServiceLayer({
        sql,
        scheduler: {
          register: (name, work) =>
            name === "bot-timeouts"
              ? Effect.context<Effect.Services<typeof work>>().pipe(
                  Effect.flatMap((context) =>
                    Ref.set(expire, work.pipe(Effect.provideContext(context), Effect.orDie)),
                  ),
                )
              : Effect.void,
        },
        decorateLaunch: (real) => ({
          ...real,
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
        decorateThreadManagement: (real) => ({
          ...real,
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
      });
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
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
