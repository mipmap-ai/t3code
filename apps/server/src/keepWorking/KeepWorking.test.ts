import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  RuntimeRequestId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  GuestMessageId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  KeepWorkingError,
  KeepWorkingSetInput,
  KeepWorkingSnapshot,
} from "@t3tools/contracts/keepWorking";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  TEST_PROVIDER_DRIVER,
  TEST_MODEL_SELECTION,
  makeNode,
  nodeUpdatedEvent,
  makeMessage,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderTurnStartFixtures from "../../testkit/ProviderTurnStartFixtures.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import { EffectOutboxV2 } from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as KeepWorking from "./KeepWorking.ts";

const threadId = ThreadId.make("thread:keep-working");
const at = "2026-11-06T12:00:00.000Z";
const assignment = "Build the parser and exercise it.";
const decodeKeepWorkingSetInput = Schema.decodeUnknownEffect(KeepWorkingSetInput);
const decodeKeepWorkingSnapshot = Schema.decodeUnknownEffect(KeepWorkingSnapshot);

function runtime(
  answer: (prompt: string, modelSelection: ModelSelection) => Effect.Effect<string>,
) {
  const databaseLayer = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    databaseLayer,
    ProviderReplayHarness.layerWithRegistry(
      { name: "keep-working" },
      ProviderAdapterRegistry.layerSingle(
        McpToolkitSupport.makeScriptedProviderAdapter({
          ...TEST_MODEL_SELECTION,
          driver: TEST_PROVIDER_DRIVER,
          cwd: process.cwd(),
          capabilities: CodexProviderCapabilities,
          turns: [],
        }),
      ),
      {
        databaseLayer,
        runEffectWorker: false,
        textGeneration: {
          generateBotReply: ({ prompt, modelSelection }) =>
            answer(prompt, modelSelection).pipe(Effect.map((answer) => ({ answer }))),
        },
      },
    ),
    ProviderTurnStartFixtures.layer,
  );
}

const seed = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(at));
  const now = yield* DateTime.now;
  const sink = yield* EventSink.EventSinkV2;
  const thread = makeThread(threadId, now);
  yield* (yield* ProjectService.ProjectService).bootstrap({
    commandId: CommandId.make("command:bootstrap"),
    projectId: thread.projectId,
    title: "Replay",
    workspaceRoot: process.cwd(),
  });
  const runId = RunId.make("run:initial");
  const run = makeRun(threadId, runId, now);
  yield* sink.write({
    events: [
      threadCreatedEvent("event:thread", thread, now),
      runEvent("event:run", "run.created", run, now),
      messageUpdatedEvent(
        "event:request",
        makeMessage(threadId, run.userMessageId, now, {
          runId,
          role: "user",
          text: assignment,
        }),
      ),
      messageUpdatedEvent(
        "event:answer",
        makeMessage(threadId, MessageId.make("message:reply"), now, {
          runId,
          text: "I built the parser.",
        }),
      ),
    ],
  });
});

const worker = KeepWorking.layer.pipe(Layer.provide(Scheduler.layer));
const enable = Effect.gen(function* () {
  const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
  yield* control.set({ threadId, enabled: true });
  return control;
});
const readThread = Effect.gen(function* () {
  return yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
    "messages",
    "runs",
  ]);
});

it.effect.each(["no edit", "other file", "requested file", "status", "steer"] as const)(
  "requires a real check after two DONE replies with %s",
  (scenario) => {
    const prompts: string[] = [];
    return Effect.gen(function* () {
      yield* seed;
      const now = yield* DateTime.now;
      const run = makeRun(threadId, RunId.make("run:initial"), now);
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "event:explicit-request",
            makeMessage(threadId, run.userMessageId, now, {
              runId: run.id,
              role: "user",
              text: "Fix the parser. Change only parser.ts. Run the parser tests.",
            }),
          ),
        ],
      });
      if (scenario === "status") yield* appendDirect(["Continue.", "Any update?"]);
      if (scenario === "steer") {
        yield* sink.write({
          events: [
            messageUpdatedEvent(
              "event:steer",
              makeMessage(
                threadId,
                MessageId.make("message:steer"),
                DateTime.add(now, { seconds: 1 }),
                {
                  runId: run.id,
                  role: "user",
                  text: "Keep going.",
                },
              ),
            ),
          ],
        });
      }
      if (scenario !== "no edit") {
        yield* sink.write({
          events: [
            turnItemUpdatedEvent("event:edit", {
              type: "file_change",
              fileName: scenario === "other file" ? "unrelated.ts" : "parser.ts",
              id: TurnItemId.make("item:edit"),
              threadId,
              runId: run.id,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: ProviderTurnId.make("turn:edit"),
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              additions: 1,
              diffStr: "private fixture contents",
            }),
          ],
        });
      }
      const afterSequence = yield* sink.latestSequence();
      const control = yield* enable;
      yield* TestClock.adjust("10 seconds");
      yield* sink
        .stream({ afterSequence, eventType: "run.created" })
        .pipe(Stream.take(1), Stream.runDrain);
      const { messages, runs } = yield* readThread;
      assert.equal(prompts.length, 2);
      assert.notInclude(prompts.join(" "), "private fixture contents");
      assert.notInclude(prompts.join(" "), "unrelated.ts");
      const snapshot = yield* control.get({ threadId });
      assert.notEqual(snapshot.status, "complete");
      assert.equal(runs.length, scenario === "status" ? 4 : 2, JSON.stringify(snapshot));
      const automatic = messages.filter((message) => message.creationSource === "server");
      assert.lengthOf(automatic, 1);
      assert.include(automatic[0]!.text, "Independently check the original artifacts");
      if (scenario !== "requested file" && scenario !== "other file") return;
      const checkRun = runs.at(-1)!;
      const later = yield* DateTime.now;
      yield* sink.write({
        events: [
          turnItemUpdatedEvent("event:test", {
            type: "command_execution",
            id: TurnItemId.make("item:test"),
            threadId,
            runId: checkRun.id,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: ProviderTurnId.make("turn:check"),
            nativeItemRef: { driver: TEST_PROVIDER_DRIVER, nativeId: "test", strength: "strong" },
            parentItemId: null,
            ordinal: 4,
            status: "completed",
            title: null,
            startedAt: later,
            completedAt: later,
            updatedAt: later,
            input: "node --test parser.test.ts",
            exitCode: 0,
            output: "1 passed",
          }),
          runEvent(
            "event:checked",
            "run.updated",
            { ...checkRun, status: "completed", startedAt: later, completedAt: later },
            later,
          ),
        ],
      });
      yield* TestClock.adjust("10 seconds");
      const afterCheck = yield* control.get({ threadId });
      assert.equal(prompts.length, 4);
      assert.equal(
        afterCheck.status === "complete",
        scenario === "requested file",
        JSON.stringify(afterCheck),
      );
      if (scenario === "other file") assert.include(prompts.at(-1)!, "Provider change · other");
    }).pipe(
      Effect.provide(
        runtime((prompt) => {
          prompts.push(prompt);
          return Effect.succeed("DONE I fixed the parser and the tests passed.");
        }),
      ),
    );
  },
);

it.effect("services another thread while a slow review holds one of four slots", () => {
  const other = ThreadId.make("thread:other");
  let slowReviews = 0;
  let released = false;
  return Effect.gen(function* () {
    yield* seed;
    const control = yield* enable;
    yield* TestClock.adjust("5 seconds");
    assert.equal(slowReviews, 1);
    const now = yield* DateTime.now;
    const thread = makeThread(other, now, { projectId: makeThread(threadId, now).projectId });
    const run = makeRun(other, RunId.make("run:other"), now);
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        threadCreatedEvent("event:other", thread, now),
        runEvent("event:other-run", "run.created", run, now),
        messageUpdatedEvent(
          "event:other-request",
          makeMessage(other, run.userMessageId, now, {
            role: "user",
            runId: run.id,
            text: "Independent request",
          }),
        ),
      ],
    });
    yield* control.set({ threadId: other, enabled: true });
    yield* TestClock.adjust("10 seconds");
    assert.equal((yield* control.get({ threadId: other })).status, "needsInput");
    assert.equal(slowReviews, 1);
    yield* control.set({ threadId, enabled: false });
    yield* TestClock.adjust("5 seconds");
    assert.isTrue(released, "disabling frees the slot before the provider timeout");
  }).pipe(
    Effect.provide(
      runtime((prompt) =>
        Effect.suspend(() => {
          if (prompt.includes("Independent request")) return Effect.succeed("INPUT Which fixture?");
          slowReviews++;
          return Effect.never.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                released = true;
              }),
            ),
          );
        }),
      ),
    ),
  );
});

const permissionUpdates = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const createdAt = yield* DateTime.now;
  let sequence = 0;
  return Effect.fnUntraced(function* (
    status: "pending" | "resolved",
    decision?: "accept" | "decline",
  ) {
    const now = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          id: EventId.make("event:" + status + ++sequence),
          type: "runtime-request.updated",
          threadId,
          runId: RunId.make("run:initial"),
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("request:approval"),
            nodeId: NodeId.make("node:approval"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status,
            ...(decision === undefined ? {} : { decision }),
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make("session:approval"),
            },
            createdAt,
            resolvedAt: status === "pending" ? null : now,
          },
        },
      ],
    });
  });
});

const startIdleCompaction = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const run = makeRun(threadId, RunId.make("run:maintenance"), now, {
    ordinal: (yield* readThread).runs.length + 1,
    status: "running",
    completedAt: null,
  });
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({
    events: [
      runEvent("event:maintenance", "run.created", run, now),
      messageUpdatedEvent(
        "event:maintenance-message",
        makeMessage(threadId, run.userMessageId, now, {
          role: "user",
          runId: run.id,
          createdBy: "agent",
          creationSource: "server",
          text: "/compact",
          idleCompaction: "beforeCacheExpires",
        }),
      ),
    ],
  });
  return Effect.gen(function* () {
    const later = yield* DateTime.now;
    yield* sink.write({
      events: [
        runEvent(
          "event:compacted",
          "run.updated",
          { ...run, status: "completed", completedAt: later },
          later,
        ),
      ],
    });
  });
});

it.effect.each([
  "disable",
  "accept",
  "decline",
  "stale run",
  "idle compaction",
  "settled compaction",
] as const)(
  "handles a late %s while the automatic message is waiting for dispatch planning",
  (action) =>
    Effect.gen(function* () {
      yield* seed;
      const manager = yield* ThreadManagement.ThreadManagementService;
      const ready = yield* Deferred.make<void>();
      const settled = yield* Deferred.make<void>();
      let attempts = 0;
      const control = Context.get(
        yield* Layer.build(worker).pipe(
          Effect.provideService(ThreadManagement.ThreadManagementService, {
            ...manager,
            dispatch: (command) =>
              Effect.gen(function* () {
                attempts++;
                yield* Deferred.await(ready);
                if (action === "stale run" && command.type === "message.dispatch") {
                  return yield* manager.dispatch({
                    ...command,
                    keepWorkingAfterRunId: RunId.make("run:stale"),
                  });
                }
                if (action === "settled compaction") {
                  return yield* manager
                    .dispatch(command)
                    .pipe(Effect.tapError(() => Deferred.await(settled)));
                }
                return yield* manager.dispatch(command);
              }),
          }),
        ),
        KeepWorking.KeepWorking,
      );
      yield* control.set({ threadId, enabled: true });
      yield* TestClock.adjust("5 seconds");
      assert.equal(attempts, 1);
      if (action === "idle compaction" || action === "settled compaction") {
        const finish = yield* startIdleCompaction;
        yield* Deferred.succeed(ready, undefined);
        yield* TestClock.adjust("10 seconds");
        assert.equal(attempts, 1);
        assert.equal((yield* readThread).runs.length, 2);
        yield* finish;
        yield* Deferred.succeed(settled, undefined);
        yield* TestClock.adjust("15 seconds");
        assert.equal(attempts, 2);
        assert.equal((yield* readThread).runs.length, 3);
        return;
      }
      if (action === "stale run") {
        yield* Deferred.succeed(ready, undefined);
        yield* TestClock.adjust("2 minutes");
        assert.equal(attempts, 1);
        assert.equal((yield* control.get({ threadId })).status, "blocked");
        assert.equal((yield* readThread).runs.length, 1);
        return;
      }
      if (action !== "disable") {
        const update = yield* permissionUpdates;
        yield* update("pending");
        yield* Deferred.succeed(ready, undefined);
        yield* TestClock.adjust("10 seconds");
        assert.equal((yield* control.get({ threadId })).status, "needsInput");
        assert.equal(attempts, 1);
        yield* update("resolved", action);
        yield* TestClock.adjust("2 minutes");
        const approved = action === "accept";
        assert.equal(attempts, approved ? 2 : 1);
        assert.equal((yield* readThread).runs.length, approved ? 2 : 1);
        assert.equal(
          (yield* control.get({ threadId })).status,
          approved ? "working" : "needsInput",
        );
        return;
      }
      yield* control
        .set({ threadId, enabled: false })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* control.get({ threadId })).status, "off");
      yield* Deferred.succeed(ready, undefined);
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* readThread).runs.length, 1);
    }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Run tests")))),
);

it.effect.each(["during", "after"] as const)(
  "rechecks the same run when a permission clears %s verification",
  (when) =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<string>();
      let calls = 0;
      yield* Effect.gen(function* () {
        yield* seed;
        const control = yield* enable;
        yield* TestClock.adjust("5 seconds");
        assert.equal(calls, 2);
        const update = yield* permissionUpdates;
        yield* update("pending");
        if (when === "during") yield* update("resolved");
        yield* Deferred.succeed(answer, "DONE All checks passed.");
        yield* TestClock.adjust("10 seconds");
        if (when === "after") {
          assert.equal((yield* control.get({ threadId })).status, "needsInput");
          assert.equal(calls, 2);
          yield* update("resolved");
          yield* TestClock.adjust("10 seconds");
        }
        assert.equal(calls, 3);
        // A separate runtime permission does not answer the reviewer's question.
        yield* update("pending");
        yield* TestClock.adjust("10 seconds");
        yield* update("resolved");
        yield* TestClock.adjust("10 seconds");
        assert.equal(calls, 3);
        assert.equal((yield* control.get({ threadId })).detail, "Which fixture?");
        assert.equal((yield* readThread).runs.length, 1);
      }).pipe(
        Effect.provide(
          runtime(() =>
            Effect.suspend(() => {
              calls++;
              if (calls === 1) return Effect.succeed("DONE Parser complete.");
              if (calls === 2) return Deferred.await(answer);
              return Effect.succeed("INPUT Which fixture?");
            }),
          ),
        ),
      );
    }),
);

it.effect(
  "checks claimed completion independently and starts only one server-authored turn for missing evidence",
  () => {
    const prompts: string[] = [];
    return Effect.gen(function* () {
      yield* seed;
      yield* enable;
      yield* TestClock.adjust("10 seconds");
      assert.equal(prompts.length, 2);
      assert.notEqual(prompts[0], prompts[1]);
      assert.include(prompts[0] ?? "", "Build the parser and exercise it.");
      assert.include(prompts[1] ?? "", "I built the parser.");
      const { messages, runs } = yield* readThread;
      assert.equal(runs.length, 2);
      const continuation = messages.find(
        (message) => message.role === "user" && message.createdBy === "agent",
      );
      assert.equal(continuation?.creationSource, "server");
      assert.include(continuation?.text ?? "", "exercise the parser");
    }).pipe(
      Effect.provide(
        runtime((prompt) =>
          Effect.sync(() => {
            prompts.push(prompt);
            return prompts.length === 1 ? "DONE Parser built" : "VERIFY exercise the parser";
          }),
        ),
      ),
    );
  },
);

it.effect.each(["short snooze", "long snooze", "undo snooze"] as const)(
  "keeps the dependency deadline separate from %s",
  (mode) =>
    Effect.gen(function* () {
      yield* seed;
      const control = yield* enable;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* TestClock.adjust("5 seconds");
      const original = yield* control.get({ threadId });
      assert.equal(original.status, "waiting");
      const due = Date.parse(original.nextCheckAt!);
      const until = due + (mode === "short snooze" ? -60_000 : 60_000);
      yield* threads.dispatch({
        type: "thread.snooze",
        threadId,
        commandId: CommandId.make("snooze"),
        snoozedUntil: DateTime.formatIso(DateTime.makeUnsafe(until)),
      });
      yield* TestClock.adjust("5 seconds");
      if (mode === "undo snooze") {
        yield* threads.dispatch({
          type: "thread.unsnooze",
          reason: "user",
          threadId,
          commandId: CommandId.make("undo"),
        });
      }
      const expected = mode === "long snooze" ? until : due;
      const next = yield* control.get({ threadId });
      assert.equal(Date.parse(next.nextCheckAt!), expected);
      yield* TestClock.adjust(expected - DateTime.toEpochMillis(yield* DateTime.now) - 1);
      assert.equal((yield* readThread).runs.length, 1);
      yield* TestClock.adjust("6 seconds");
      const { messages, runs } = yield* readThread;
      assert.equal(runs.length, 2);
      assert.include(
        messages.find((message) => message.creationSource === "server")?.text ?? "",
        "build 42",
      );
    }).pipe(Effect.provide(runtime(() => Effect.succeed("WAIT Check build 42.")))),
);

it.effect.each(["3 minutes", "21 minutes"] as const)(
  "respects the dependency deadline after restarting the worker %s later",
  (delay) =>
    Effect.gen(function* () {
      yield* seed;
      yield* Effect.gen(function* () {
        const control = yield* enable;
        yield* TestClock.adjust("5 seconds");
        const state = yield* control.get({ threadId });
        assert.equal(state.status, "waiting");
        assert.isNotNull(state.nextCheckAt);
      }).pipe(Effect.scoped);
      yield* TestClock.adjust(delay);
      assert.equal((yield* readThread).runs.length, 1);
      const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
      yield* TestClock.adjust("5 seconds");
      const { messages, runs } = yield* readThread;
      if (delay === "21 minutes") {
        const state = yield* control.get({ threadId });
        assert.equal(state.status, "blocked");
        assert.isNull(state.nextCheckAt);
        assert.equal(runs.length, 1);
        return;
      }
      assert.equal(runs.length, 2);
      assert.include(
        messages.find((message) => message.creationSource === "server")?.text ?? "",
        "build 42",
      );
    }).pipe(Effect.provide(runtime(() => Effect.succeed("WAIT Check build 42.")))),
);

it.effect.each(["turning off", "a newer human message"] as const)(
  "%s during a pending review invalidates its proposed follow-up",
  (reason) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<string>();
      yield* Effect.gen(function* () {
        yield* seed;
        const control = yield* enable;
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(started);
        if (reason === "turning off") {
          yield* control.set({ threadId, enabled: false });
        } else {
          yield* (yield* ThreadManagement.ThreadManagementService).dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("command:human"),
            messageId: MessageId.make("message:human"),
            threadId,
            createdBy: "user",
            creationSource: "web",
            text: "Explain the parser instead.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        }
        yield* Deferred.succeed(reply, "CONTINUE Run tests");
        yield* TestClock.adjust("10 seconds");
        const { runs, messages } = yield* readThread;
        assert.equal(runs.length, reason === "turning off" ? 1 : 2);
        assert.isFalse(messages.some((message) => message.creationSource === "server"));
        if (reason === "turning off")
          assert.equal((yield* control.get({ threadId })).status, "off");
      }).pipe(
        Effect.provide(
          runtime(() =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply))),
          ),
        ),
      );
    }),
);

it.effect.each([
  { reply: "DONE Parser behavior verified.", status: "complete", reviews: 2 },
  { reply: "", status: "blocked", reviews: 3 },
  { reply: null, status: "blocked", reviews: 3 },
] as const)(
  "leaves a stable $status state without starting more work for reply $reply",
  ({ reply, status, reviews }) => {
    let calls = 0;
    return Effect.gen(function* () {
      yield* seed;
      const control = yield* enable;
      yield* TestClock.adjust("3 minutes");
      const result = yield* control.get({ threadId });
      assert.equal(result.status, status);
      assert.isNull(result.nextCheckAt);
      assert.equal(calls, reviews);
      assert.equal((yield* readThread).runs.length, 1);
    }).pipe(
      Effect.provide(
        runtime(() =>
          Effect.sync(() => {
            calls++;
            if (reply === null) throw new Error("Reviewer threw.");
            return reply;
          }),
        ),
      ),
    );
  },
);

it.effect(
  "retains the user's assignment beyond 48 automatic turns without promoting guest or generated messages",
  () => {
    const prompts: string[] = [];
    return Effect.gen(function* () {
      yield* seed;
      const now = yield* DateTime.now;
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: Array.from({ length: 51 }, (_, index) => {
          const ordinal = index + 2;
          const when = DateTime.add(now, { seconds: ordinal });
          const runId = RunId.make(`run:continuation:${ordinal}`);
          const guest = index === 49;
          const run = makeRun(threadId, runId, when, {
            ordinal,
            userMessageId: MessageId.make(
              guest ? "message:guest" : `keep-working:session:${ordinal}`,
            ),
          });
          return [
            runEvent(`event:run:${ordinal}`, "run.created", run, when),
            messageUpdatedEvent(
              `event:request:${ordinal}`,
              makeMessage(threadId, run.userMessageId, when, {
                runId,
                role: "user",
                ...(guest
                  ? {
                      text: "guest-only suggestion",
                      context: {
                        version: 1,
                        records: [],
                        guest: {
                          guestMessageId: GuestMessageId.make("guest:message"),
                          name: "Visitor",
                          text: "guest-only suggestion",
                        },
                      },
                    }
                  : { createdBy: "agent", creationSource: "server", text: "automatic suggestion" }),
              }),
            ),
          ];
        }).flat(),
      });
      yield* TestClock.adjust("1 minute");
      const control = yield* enable;
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* control.get({ threadId })).status, "needsInput");
      assert.equal(prompts.length, 1);
      assert.include(prompts[0] ?? "", "Build the parser and exercise it.");
      assert.notInclude(prompts[0] ?? "", "guest-only suggestion");
      assert.notInclude(prompts[0] ?? "", "automatic suggestion");
    }).pipe(
      Effect.provide(
        runtime((prompt) =>
          Effect.sync(() => {
            prompts.push(prompt);
            return "INPUT Which fixture is correct?";
          }),
        ),
      ),
    );
  },
);

const appendDirect = Effect.fnUntraced(function* (texts: readonly string[], freshContext = false) {
  const now = yield* DateTime.now;
  yield* (yield* EventSink.EventSinkV2).write({
    events: texts.flatMap((text, index) => {
      const ordinal = index + 2;
      const when = DateTime.add(now, { seconds: index + 1 });
      const run = makeRun(threadId, RunId.make(`run:direct:${ordinal}`), when, {
        ordinal,
        freshContext,
      });
      return [
        runEvent(`event:direct:${ordinal}`, "run.created", run, when),
        messageUpdatedEvent(
          `event:message:${ordinal}`,
          makeMessage(threadId, run.userMessageId, when, { runId: run.id, role: "user", text }),
        ),
      ];
    }),
  });
  yield* TestClock.adjust(`${texts.length} seconds`);
});

it.effect("keeps the entire seventh most recent instruction in both reviews", () => {
  const instruction = "a".repeat(1200) + "Exercise malformed input too." + "b".repeat(1200);
  const prompts: string[] = [];
  return Effect.gen(function* () {
    yield* seed;
    yield* appendDirect([instruction, ...Array<string>(6).fill("status?")]);
    yield* enable;
    yield* TestClock.adjust("10 seconds");
    assert.equal(prompts.length, 2);
    assert.notEqual(prompts[0], prompts[1]);
    for (const prompt of prompts) assert.include(prompt, instruction);
  }).pipe(
    Effect.provide(
      runtime((prompt) =>
        Effect.sync(() => {
          prompts.push(prompt);
          return "DONE Parser verified.";
        }),
      ),
    ),
  );
});

it.effect.each([
  { limit: "32,001 characters", texts: ["x".repeat(32_001 - assignment.length)] },
  { limit: "257 instructions", texts: Array<string>(256).fill("status?") },
])("requires input without review or dispatch for $limit of direct history", ({ texts }) => {
  let calls = 0;
  return Effect.gen(function* () {
    yield* seed;
    yield* appendDirect(texts);
    const control = yield* enable;
    yield* TestClock.adjust("10 seconds");
    assert.equal((yield* control.get({ threadId })).status, "needsInput");
    assert.equal(calls, 0);
    assert.equal((yield* readThread).runs.length, texts.length + 1);
  }).pipe(
    Effect.provide(
      runtime(() =>
        Effect.sync(() => {
          calls++;
          return "CONTINUE Run tests.";
        }),
      ),
    ),
  );
});

it.effect.each([
  { source: "coordinator", result: "PARALLEL" },
  { source: "coordinator", result: "INPUT" },
  { source: "verifier", result: "PARALLEL" },
  { source: "verifier", result: "INPUT" },
] as const)(
  "checks a split from the $source and respects the evidence reviewer's $result decision",
  ({ source, result }) => {
    const reviewers = new Set<string>();
    return Effect.gen(function* () {
      yield* seed;
      const control = yield* enable;
      yield* TestClock.adjust("10 seconds");
      assert.equal(reviewers.size, 2);
      const { messages, runs } = yield* readThread;
      if (result === "INPUT") {
        assert.equal((yield* control.get({ threadId })).status, "needsInput");
        assert.equal(runs.length, 1);
      } else {
        assert.equal(runs.length, 2);
        const followup = messages.find((message) => message.creationSource === "server");
        assert.include(followup?.text ?? "", "Separate parser and tests");
        assert.include(followup?.text ?? "", "Verify invalid inputs");
      }
    }).pipe(
      Effect.provide(
        runtime((prompt) =>
          Effect.gen(function* () {
            if (source === "verifier" && prompt.startsWith("You are Ultra"))
              return "DONE Parser complete.";
            const plan = prompt.startsWith("Plan independent work");
            if (!plan && !prompt.startsWith("Independently identify"))
              return "PARALLEL Split implementation and tests";
            reviewers.add(plan ? "plan" : "audit");
            yield* Effect.sleep("1 second");
            assert.equal(reviewers.size, 2);
            return plan ? "PARALLEL Separate parser and tests" : result + " Verify invalid inputs";
          }),
        ),
      ),
    );
  },
);

it.effect("resets the old wait when a new human assignment starts before the next check", () => {
  const prompts: string[] = [];
  return Effect.gen(function* () {
    yield* seed;
    const control = yield* enable;
    yield* TestClock.adjust("10 seconds");
    assert.equal((yield* control.get({ threadId })).status, "waiting");
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const runId = RunId.make("run:next-human");
    const run = makeRun(threadId, runId, now, { ordinal: 2, status: "running" });
    yield* sink.write({
      events: [
        runEvent("event:human-start", "run.created", run, now),
        messageUpdatedEvent(
          "event:human-request",
          makeMessage(threadId, run.userMessageId, now, {
            runId,
            role: "user",
            text: "Check a different build.",
          }),
        ),
      ],
    });
    yield* TestClock.adjust("21 minutes");
    assert.equal((yield* control.get({ threadId })).status, "working");
    const finished = yield* DateTime.now;
    yield* sink.write({
      events: [
        runEvent(
          "event:human-finished",
          "run.updated",
          { ...run, status: "completed", completedAt: finished },
          finished,
        ),
      ],
    });
    yield* TestClock.adjust("65 seconds");
    assert.equal(prompts.length, 2);
    assert.include(prompts[1] ?? "", "Check a different build.");
    assert.include(prompts[1] ?? "", '"previousAction":""');
    assert.equal((yield* control.get({ threadId })).status, "waiting");
    assert.equal((yield* readThread).runs.length, 2);
  }).pipe(
    Effect.provide(
      runtime((prompt) =>
        Effect.sync(() => {
          prompts.push(prompt);
          return "WAIT Check the current build.";
        }),
      ),
    ),
  );
});

it.effect.each([
  "decline",
  "correction",
  "correction then status",
  "answer after clear",
  "decline then status",
  "decline then manual compaction",
  "decline then manual compaction with focus",
  "decline then manual compaction with focus then status",
  "decline then manual compaction then status",
  "decline then fresh assignment",
  "schedule",
  "scheduled restart",
  "rollback",
  "side answer",
] as const)("respects a later %s before continuing a direct assignment", (kind) => {
  const prompts: string[] = [];
  return Effect.gen(function* () {
    yield* seed;
    const cleared = kind === "answer after clear";
    if (cleared) yield* appendDirect(["Check another build."], true);
    yield* TestClock.adjust("1 second");
    const now = yield* DateTime.now;
    const sink = yield* EventSink.EventSinkV2;
    const declined = kind.startsWith("decline");
    const response = declined ? "Wrong fixture." : "Use only local fixtures.";
    const status = kind.endsWith("then status");
    const compact = kind.includes("manual compaction");
    const fresh = kind === "decline then fresh assignment";
    const discarded = kind === "rollback" || kind === "side answer";
    const side = kind === "scheduled restart" || kind === "side answer" || kind === "schedule";
    if (side || discarded) {
      const run = makeRun(threadId, RunId.make("run:schedule"), now, {
        ordinal: 2,
        freshContext: side,
        ...(kind === "rollback" ? { status: "rolled_back" as const } : {}),
      });
      yield* sink.write({
        events: [
          runEvent("event:schedule", "run.created", run, now),
          messageUpdatedEvent(
            "event:scheduled-message",
            makeMessage(threadId, run.userMessageId, now, {
              runId: run.id,
              role: "user",
              createdBy: "agent",
              creationSource: "mcp",
              ...(side ? { scheduledTaskId: ScheduledTaskId.make("task:scheduled") } : {}),
              text: "External delivery",
            }),
          ),
        ],
      });
      if (side) {
        yield* sink.write({
          events: [
            turnItemUpdatedEvent("event:scheduled-prompt", {
              id: TurnItemId.make("scheduled-prompt"),
              threadId,
              runId: run.id,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              createdBy: "agent",
              creationSource: "mcp",
              messageId: run.userMessageId,
              scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
              inputIntent: "turn_start",
              text: "External delivery",
              attachments: [],
            }),
          ],
        });
      }
      if (kind !== "schedule") {
        const next = makeRun(threadId, RunId.make("run:resume"), now, {
          ordinal: 3,
          ...(kind === "scheduled restart" ? { restartContinuationOfRunId: run.id } : {}),
        });
        yield* sink.write({
          events: [
            runEvent("event:resume", "run.created", next, now),
            messageUpdatedEvent(
              "event:resume-message",
              makeMessage(threadId, next.userMessageId, now, {
                runId: next.id,
                role: "user",
                createdBy: "agent",
                creationSource: "server",
                text: "Resume the existing conversation.",
              }),
            ),
          ],
        });
      }
    }
    if (!side || discarded) {
      const runId = RunId.make(discarded ? "run:schedule" : "run:initial");
      const id = RuntimeRequestId.make("request:resolved");
      // A message-based question stays on its original node when its answer
      // goes to a separate run. Neither run alone establishes eligibility.
      const nodeId = NodeId.make("node:resolved");
      const original = RunId.make("run:initial");
      const split = cleared || kind === "rollback";
      const answer = makeRun(threadId, RunId.make("run:async"), now, {
        ordinal: 3,
        userMessageId: MessageId.make("async-answer:" + id),
      });
      if (split) {
        const question = makeNode(threadId, nodeId, DateTime.makeUnsafe(Date.parse(at)), {
          runId: original,
          kind: "user_input_request",
          runtimeRequestId: id,
          status: "completed",
          completedAt: now,
        });
        yield* sink.write({
          events: [
            nodeUpdatedEvent("event:question", question, now),
            ...(cleared ? [runEvent("event:async", "run.created", answer)] : []),
          ],
        });
      }
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:resolved"),
            type: "runtime-request.updated",
            threadId,
            runId: split ? original : runId,
            occurredAt: now,
            payload: {
              id,
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              status: "resolved",
              createdAt: split ? DateTime.makeUnsafe(Date.parse(at)) : now,
              resolvedAt: now,
              responseCapability: { type: "message" },
              ...(declined
                ? {
                    kind: "command" as const,
                    decision: "decline" as const,
                    feedback: response,
                  }
                : {
                    kind: "user_input" as const,
                    answers: { choice: response },
                  }),
            },
          },
          messageUpdatedEvent(
            "event:correction",
            makeMessage(
              threadId,
              MessageId.make((declined ? "approval-feedback:" : "async-answer:") + id),
              now,
              {
                role: "user",
                creationSource: "server",
                runId: cleared ? answer.id : runId,
                text: response,
              },
            ),
          ),
        ],
      });
    }
    if (kind === "decline") {
      yield* TestClock.adjust("1 second");
      const later = yield* DateTime.now;
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "event:unrelated",
            makeMessage(threadId, MessageId.make("async-answer:other"), later, {
              role: "user",
              runId: RunId.make("run:initial"),
              creationSource: "mobile",
              text: "The blue fixture.",
            }),
          ),
        ],
      });
    }
    if (compact || status) {
      const command = kind.includes("with focus") ? "/compact focus on tests" : " /COMPACT ";
      yield* appendDirect([...(compact ? [command] : []), ...(status ? ["status?"] : [])]);
    }
    if (fresh) yield* appendDirect(["Check a different build."], true);
    const control = yield* enable;
    yield* TestClock.adjust("10 seconds");
    if (status) {
      assert.equal(prompts.length, 1);
      const prompt = prompts[0] ?? "";
      if (declined) assert.include(prompt, "User refused");
      assert.notInclude(prompt.toLowerCase(), "/compact");
      assert.include(prompt, response);
      assert.isBelow(prompt.indexOf(response), prompt.indexOf("status?"));
    } else if (fresh) {
      assert.equal(prompts.length, 1);
      assert.include(prompts[0] ?? "", "Check a different build.");
      assert.notInclude(prompts[0] ?? "", "User refused");
      assert.notInclude(prompts[0] ?? "", response);
    } else if (kind === "correction") {
      assert.equal(prompts.length, 1);
      assert.include(prompts[0] ?? "", response);
    } else if (discarded) {
      assert.equal(prompts.length, 1);
      assert.notInclude(prompts[0] ?? "", response);
    } else {
      assert.equal(prompts.length, 0);
    }
    assert.equal((yield* control.get({ threadId })).status, "needsInput");
    assert.equal(
      (yield* readThread).runs.length,
      (kind === "schedule" || status || fresh ? 2 : side || discarded || cleared ? 3 : 1) +
        Number(compact),
    );
  }).pipe(
    Effect.provide(
      runtime((prompt) =>
        Effect.sync(() => {
          prompts.push(prompt);
          return kind.startsWith("decline then manual compaction") && !kind.endsWith("then status")
            ? "CONTINUE Retry the task."
            : "INPUT Confirm fixture.";
        }),
      ),
    ),
  );
});

const inputEvents = (
  run: ReturnType<typeof makeRun>,
  now: DateTime.Utc,
  text: string,
  scheduled: boolean,
  intent: "turn_start" | "steer" | "promoted_queued_to_steer" = "turn_start",
) => {
  const first = intent === "turn_start";
  const key = run.ordinal + "-" + intent;
  const messageId = first ? run.userMessageId : MessageId.make("message:" + key);
  const origin = scheduled
    ? ({
        createdBy: "agent",
        creationSource: "mcp",
        scheduledTaskId: ScheduledTaskId.make("task:side"),
      } as const)
    : ({ createdBy: "user", creationSource: "web" } as const);
  return [
    messageUpdatedEvent(
      "event:message:" + key,
      makeMessage(threadId, messageId, now, { runId: run.id, role: "user", text, ...origin }),
    ),
    turnItemUpdatedEvent("event:item:" + key, {
      ...origin,
      id: TurnItemId.make("item:" + key),
      threadId,
      runId: run.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: run.ordinal * 100 + (first ? 0 : 1),
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      messageId,
      inputIntent: intent,
      text,
      attachments: [],
    }),
  ];
};

it.effect.each([
  "queued fresh assignment",
  "scheduled steer",
  "promoted scheduled steer",
  "human steer into a side session",
  "human steer restarting a side session",
] as const)("keeps the right assignment after a %s", (scenario) => {
  const prompts: string[] = [];
  return Effect.gen(function* () {
    yield* seed;
    const sink = yield* EventSink.EventSinkV2;
    const queued = scenario === "queued fresh assignment";
    const side = scenario.startsWith("human");
    const now = yield* DateTime.now;
    const atSecond = (seconds: number) => DateTime.add(now, { seconds });
    const run = makeRun(threadId, RunId.make("run:active"), atSecond(1), {
      ordinal: 2,
      status: "running",
      freshContext: side,
    });
    const next = makeRun(threadId, RunId.make("run:next"), atSecond(queued ? 2 : 6), {
      ordinal: 3,
      freshContext: queued,
      ...(queued
        ? { status: "queued" as const, startedAt: null, completedAt: null, queuePosition: 1 }
        : {}),
    });
    const startNext = [
      runEvent("event:next", "run.created", next),
      ...inputEvents(next, next.requestedAt, "Check another build.", false),
    ];
    yield* sink.write({
      events: [
        runEvent("event:active", "run.created", run),
        ...inputEvents(run, run.requestedAt, side ? "Send a digest." : "Test the CLI.", side),
        ...(queued
          ? startNext
          : inputEvents(
              run,
              atSecond(2),
              side ? "Limit the digest to today." : "Send a digest.",
              !side,
              scenario === "promoted scheduled steer" ? "promoted_queued_to_steer" : "steer",
            )),
      ],
    });
    if (!side) {
      // This request opened and closed after the fresh prompt was queued, on the earlier run.
      const id = RuntimeRequestId.make("request:choice");
      const resolvedAt = atSecond(4);
      const response = queued ? "No network." : "Use the local fixture.";
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:choice"),
            type: "runtime-request.updated",
            threadId,
            runId: run.id,
            occurredAt: resolvedAt,
            payload: {
              id,
              nodeId: NodeId.make("node:choice"),
              providerTurnId: null,
              nativeRequestRef: null,
              status: "resolved",
              createdAt: atSecond(3),
              resolvedAt,
              responseCapability: { type: "message" },
              ...(queued
                ? { kind: "command" as const, decision: "decline" as const, feedback: response }
                : { kind: "user_input" as const, answers: { choice: response } }),
            },
          },
          messageUpdatedEvent(
            "event:choice-answer",
            makeMessage(
              threadId,
              MessageId.make((queued ? "approval-feedback:" : "async-answer:") + id),
              resolvedAt,
              { role: "user", creationSource: "server", runId: run.id, text: response },
            ),
          ),
        ],
      });
    }
    yield* sink.write({
      events: [
        runEvent(
          "event:end",
          "run.updated",
          {
            ...run,
            ...(scenario === "human steer restarting a side session"
              ? { userMessageId: MessageId.make("message:2-steer") }
              : {}),
            status: "completed",
            completedAt: atSecond(5),
          },
          atSecond(5),
        ),
        ...(side ? startNext : []),
        ...(queued
          ? [
              runEvent(
                "event:promoted",
                "run.updated",
                {
                  ...next,
                  status: "completed",
                  queuePosition: null,
                  startedAt: atSecond(6),
                  completedAt: atSecond(7),
                },
                atSecond(7),
              ),
            ]
          : []),
      ],
    });
    yield* TestClock.adjust("8 seconds");
    yield* enable;
    yield* TestClock.adjust("10 seconds");
    assert.equal(prompts.length, 1);
    const review = JSON.parse(prompts[0]!.split("\n").at(-1)!);
    assert.deepEqual(
      review.instructions,
      queued
        ? ["Check another build."]
        : side
          ? [assignment, "Check another build."]
          : [
              assignment,
              "Test the CLI.",
              "User response to a previous request: Use the local fixture.",
            ],
    );
  }).pipe(
    Effect.provide(
      runtime((prompt) =>
        Effect.sync(() => {
          prompts.push(prompt);
          return "INPUT Choose a fixture.";
        }),
      ),
    ),
  );
});

it.effect("resumes once when a registered child clears after thirty minutes", () => {
  let calls = 0;
  return Effect.gen(function* () {
    yield* seed;
    const sink = yield* EventSink.EventSinkV2;
    const provider = makeProviderThread(
      threadId,
      ProviderThreadId.make("child"),
      yield* DateTime.now,
    );
    yield* sink.write({
      events: [
        providerThreadUpdatedEvent("event:pending", {
          ...provider,
          pendingBackgroundTasks: [{ kind: "subagent", taskId: "child" }],
        }),
      ],
    });
    const control = yield* enable;
    yield* TestClock.adjust("31 minutes");
    const state = yield* control.get({ threadId });
    assert.equal(state.status, "waiting");
    assert.isNotNull(state.nextCheckAt);
    assert.equal(calls, 0);
    yield* sink.write({
      events: [
        providerThreadUpdatedEvent("event:clear", {
          ...provider,
          updatedAt: yield* DateTime.now,
          pendingBackgroundTasks: [],
        }),
      ],
    });
    yield* TestClock.adjust("5 minutes");
    assert.equal(calls, 1);
    assert.equal((yield* readThread).runs.length, 2);
  }).pipe(
    Effect.provide(
      runtime(() =>
        Effect.sync(() => {
          calls++;
          return "VERIFY Check the remaining tests.";
        }),
      ),
    ),
  );
});

it.effect.each([true, false])(
  "retains the refusal when queue order changes (items=%s)",
  (items) => {
    const prompts: string[] = [];
    return Effect.gen(function* () {
      yield* seed;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const at = (seconds: number) => DateTime.add(now, { seconds });
      // Queue the status first, then start the newer assignment before it.
      const first = makeRun(threadId, RunId.make("run:fresh"), at(2), {
        ordinal: 3,
        freshContext: true,
        startedAt: at(3),
        completedAt: at(5),
      });
      const last = makeRun(threadId, RunId.make("run:status"), at(1), {
        ordinal: 4,
        startedAt: at(6),
        completedAt: at(7),
      });
      const inputs = (run: typeof first, text: string) => {
        const [message] = inputEvents(run, run.requestedAt, text, false);
        const [, item] = inputEvents(run, run.startedAt!, text, false);
        return items ? [message!, item!] : [message!];
      };
      const id = RuntimeRequestId.make("request:order");
      yield* sink.write({
        events: [
          runEvent("event:fresh", "run.created", first),
          ...inputs(first, "Check the export."),
          {
            id: EventId.make("event:refused"),
            type: "runtime-request.updated",
            threadId,
            runId: first.id,
            occurredAt: at(4),
            payload: {
              id,
              nodeId: NodeId.make("node:order"),
              providerTurnId: null,
              nativeRequestRef: null,
              status: "resolved",
              createdAt: at(3),
              resolvedAt: at(4),
              responseCapability: { type: "message" },
              kind: "command",
              decision: "decline",
              feedback: "No upload.",
            },
          },
          messageUpdatedEvent(
            "event:denial",
            makeMessage(threadId, MessageId.make("approval-feedback:" + id), at(4), {
              role: "user",
              creationSource: "server",
              runId: first.id,
              text: "No upload.",
            }),
          ),
          runEvent("event:status", "run.created", last),
          ...inputs(last, "Status?"),
        ],
      });
      yield* TestClock.adjust("8 seconds");
      yield* enable;
      yield* TestClock.adjust("10 seconds");
      assert.equal(prompts.length, 1);
      const { instructions } = JSON.parse(prompts[0]!.split("\n").at(-1)!);
      assert.deepEqual(instructions, [
        "Check the export.",
        "User refused the previous request. Do not retry it. No upload.",
        "Status?",
      ]);
    }).pipe(
      Effect.provide(
        runtime((prompt) =>
          Effect.sync(() => {
            prompts.push(prompt);
            return "INPUT Which artifact?";
          }),
        ),
      ),
    );
  },
);

it.effect.each(["side", "main", "side retry", "main retry"] as const)(
  "respects the provider session of an untagged background wake (%s)",
  (kind) => {
    let reviews = 0;
    return Effect.gen(function* () {
      yield* seed;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const side = kind.startsWith("side");
      const retry = kind.endsWith("retry");
      const mainId = ProviderThreadId.make("provider:main");
      const sideId = ProviderThreadId.make("provider:scheduled");
      const scheduled = makeRun(threadId, RunId.make("run:scheduled"), now, {
        ordinal: 2,
        freshContext: true,
        providerThreadId: sideId,
      });
      const nodeId = NodeId.make("node:wake");
      const run = makeRun(threadId, RunId.make("run:wake"), now, {
        ordinal: 3,
        providerThreadId: side ? sideId : mainId,
        rootNodeId: nodeId,
        status: retry ? "failed" : "completed",
      });
      yield* sink.write({
        events: [
          providerThreadUpdatedEvent(
            "event:main",
            makeProviderThread(threadId, mainId, now, { lastRunOrdinal: side ? 1 : 3 }),
          ),
          providerThreadUpdatedEvent(
            "event:side",
            makeProviderThread(threadId, sideId, now, {
              firstRunOrdinal: 2,
              lastRunOrdinal: side ? 3 : 2,
            }),
          ),
          runEvent("event:schedule", "run.created", scheduled),
          ...inputEvents(scheduled, now, "Send a digest.", true),
          runEvent("event:wake", "run.created", run),
          messageUpdatedEvent(
            "event:notification",
            makeMessage(threadId, run.userMessageId, now, {
              runId: run.id,
              role: "user",
              createdBy: "agent",
              creationSource: "provider",
              notification: {
                source: { kind: "background_task" },
                outcome: "updated",
                summary: "Background activity updated",
              },
            }),
          ),
        ],
      });
      if (retry)
        yield* sink.write({
          events: [
            turnItemUpdatedEvent("event:error", {
              id: TurnItemId.make("error:wake"),
              threadId,
              runId: run.id,
              nodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 300,
              status: "failed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "error",
              failure: {
                class: "transport_error",
                message: "Transient disconnect.",
                retryable: true,
                code: null,
              },
            }),
          ],
        });
      const control = yield* enable;
      yield* TestClock.adjust("10 seconds");
      assert.equal(reviews, side || retry ? 0 : 1);
      assert.equal((yield* readThread).runs.length, side ? 3 : 4);
      if (side) assert.equal((yield* control.get({ threadId })).status, "needsInput");
    }).pipe(
      Effect.provide(
        runtime(() =>
          Effect.sync(() => {
            reviews++;
            return "VERIFY Check the remaining tests.";
          }),
        ),
      ),
    );
  },
);

it.effect.each(["pending", "departing"] as const)(
  "disarms a %s move even when it is cancelled before the next tick",
  (state) =>
    Effect.gen(function* () {
      yield* seed;
      const control = yield* enable;
      const host = yield* OrchestratorV2;
      yield* host.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:move"),
        threadId,
        expected: null,
        handoff: {
          state,
          handoffId: "move",
          environmentId: EnvironmentId.make("other"),
          label: "Other host",
        },
      });
      assert.equal((yield* control.get({ threadId })).status, "off");
      assert.isTrue(yield* Effect.isFailure(control.set({ threadId, enabled: true })));
      yield* host.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:cancel-move"),
        threadId,
        expected: state,
        handoff: null,
      });
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* readThread).runs.length, 1);
      yield* control.set({ threadId, enabled: true });
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* readThread).runs.length, 2);
    }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Check the parser.")))),
);

it.effect.each(["captured", "failed"] as const)(
  "defers review until the completed run's checkpoint settles (%s)",
  (result) => {
    let calls = 0;
    return Effect.gen(function* () {
      yield* seed;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutboxV2;
      const run = (yield* readThread).runs[0]!;
      const effectId = `effect:checkpoint.capture:${run.id}`;
      const workerId = "checkpoint-worker";
      yield* sink.writeWithEffects({
        events: [runEvent("event:settled", "run.updated", run)],
        effects: [
          {
            id: effectId,
            commandId: CommandId.make(`command:${effectId}`),
            threadId,
            request: {
              type: "checkpoint.capture",
              runId: run.id,
              scopeId: CheckpointScopeId.make("scope:initial"),
            },
          },
        ],
      });
      const control = yield* enable;
      yield* TestClock.adjust("5 seconds");
      yield* outbox.claimNext({ workerId });
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* control.get({ threadId })).status, "waiting");
      assert.equal(calls, 0);
      if (result === "captured") {
        yield* sink.write({
          events: [
            runEvent(
              "event:captured",
              "run.updated",
              { ...run, checkpointId: CheckpointId.make("checkpoint:initial") },
              yield* DateTime.now,
            ),
          ],
        });
        assert.isTrue(yield* outbox.succeed({ effectId, workerId }));
      } else {
        assert.isTrue(yield* outbox.fail({ effectId, workerId, error: "capture failed" }));
      }
      yield* TestClock.adjust("10 seconds");
      assert.equal(calls, 1);
      assert.equal((yield* readThread).runs.length, 2);
    }).pipe(
      Effect.provide(
        runtime(() =>
          Effect.sync(() => {
            calls++;
            return "VERIFY Check the parser.";
          }),
        ),
      ),
    );
  },
);

it.effect.each(["17 minutes", "18 minutes"] as const)(
  "preserves the dependency deadline when the automatic checkpoint takes %s",
  (duration) => {
    let reviews = 0;
    return Effect.gen(function* () {
      yield* seed;
      const control = yield* enable;
      yield* TestClock.adjust("125 seconds");
      const run = (yield* readThread).runs[1]!;
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutboxV2;
      const workerId = "checkpoint-worker";
      const turn = Option.getOrThrow(yield* outbox.claimNext({ workerId, lane: "turns" }));
      assert.isTrue(yield* outbox.succeed({ workerId, effectId: turn.id }));
      const effectId = `effect:checkpoint.capture:${run.id}`;
      const now = yield* DateTime.now;
      yield* sink.writeWithEffects({
        events: [
          runEvent(
            "event:check",
            "run.updated",
            { ...run, status: "completed", completedAt: now },
            now,
          ),
        ],
        effects: [
          {
            id: effectId,
            commandId: CommandId.make(`command:${effectId}`),
            threadId,
            request: {
              type: "checkpoint.capture",
              runId: run.id,
              scopeId: CheckpointScopeId.make("scope:check"),
            },
          },
        ],
      });
      yield* outbox.claimNext({ workerId, lane: "housekeeping" });
      yield* TestClock.adjust(duration);
      assert.equal(reviews, 1);
      assert.isTrue(yield* outbox.succeed({ effectId, workerId }));
      yield* TestClock.adjust("65 seconds");
      const result = yield* control.get({ threadId });
      assert.equal(reviews, 2);
      assert.equal(result.status, "blocked");
      assert.isNull(result.nextCheckAt);
      assert.equal((yield* readThread).runs.length, 2);
    }).pipe(
      Effect.provide(
        runtime(() =>
          Effect.sync(() => {
            reviews++;
            return "WAIT Check build 42.";
          }),
        ),
      ),
    );
  },
);
it.effect("does not let a new generation start work during a rewind", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* enable;
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutboxV2;
    const now = yield* DateTime.now;
    const effectId = "effect:rollback";
    const workerId = "rollback-worker";
    const scopeId = CheckpointScopeId.make("scope:initial");
    const checkpointId = CheckpointId.make("checkpoint:initial");
    yield* sink.writeWithEffects({
      events: [
        {
          id: EventId.make("event:rewind"),
          type: "checkpoint.rollback-requested",
          threadId,
          occurredAt: now,
          payload: { scopeId, checkpointId, requestedAt: now },
        },
      ],
      effects: [
        {
          id: effectId,
          commandId: CommandId.make("command:rewind"),
          threadId,
          request: {
            type: "provider-thread.rollback",
            providerThreadId: ProviderThreadId.make("provider:initial"),
            scopeId,
            checkpointId,
          },
        },
      ],
    });
    assert.equal((yield* control.get({ threadId })).status, "off");
    const pending = yield* Effect.isFailure(control.set({ threadId, enabled: true }));
    yield* outbox.claimNext({ workerId });
    const running = yield* Effect.isFailure(control.set({ threadId, enabled: true }));
    yield* TestClock.adjust("10 seconds");
    assert.equal((yield* readThread).runs.length, 1);
    assert.isTrue(pending);
    assert.isTrue(running);
    assert.isTrue(yield* outbox.fail({ effectId, workerId, error: "rewind failed" }));
    assert.equal((yield* control.get({ threadId })).status, "off");
    yield* control.set({ threadId, enabled: true });
    yield* TestClock.adjust("5 seconds");
    assert.equal((yield* readThread).runs.length, 2);
  }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Check the parser.")))),
);

it.effect.each(["cancelled", "interrupted", "rolled_back"] as const)(
  "reports off immediately when enabled on a stopped run (%s)",
  (status) =>
    Effect.gen(function* () {
      yield* seed;
      const run = (yield* readThread).runs[0]!;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [runEvent("event:stopped", "run.updated", { ...run, status })],
      });
      const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
      assert.equal((yield* control.set({ threadId, enabled: true })).status, "off");
      yield* appendDirect(["Another task."]);
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* control.get({ threadId })).status, "off");
      assert.equal((yield* readThread).runs.length, 2);
    }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Check the parser.")))),
);

it.effect.each(["onReturn", "beforeCacheExpires"] as const)(
  "keeps the saved dependency time during %s compaction",
  (idleCompaction) =>
    Effect.gen(function* () {
      yield* seed;
      const control = yield* enable;
      yield* TestClock.adjust("10 seconds");
      const initial = yield* control.get({ threadId });
      assert.equal(initial.status, "waiting");
      const now = yield* DateTime.now;
      const run = makeRun(threadId, RunId.make("run:compact"), now, { ordinal: 2 });
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          runEvent("event:compact", "run.created", run, now),
          messageUpdatedEvent(
            "event:compact-message",
            makeMessage(threadId, run.userMessageId, now, {
              role: "user",
              runId: run.id,
              text: "/compact",
              idleCompaction,
            }),
          ),
        ],
      });
      yield* TestClock.adjust("15 seconds");
      assert.equal((yield* readThread).runs.length, 2);
      assert.equal((yield* control.get({ threadId })).nextCheckAt, initial.nextCheckAt);
      yield* TestClock.adjust("2 minutes");
      assert.equal((yield* readThread).runs.length, 3);
    }).pipe(Effect.provide(runtime(() => Effect.succeed("WAIT Check the build.")))),
);

it.effect.each(["review", "timer", "disable", "expired"] as const)(
  "defers work during a running hidden compaction (%s)",
  (kind) => {
    let reviews = 0;
    return Effect.gen(function* () {
      yield* seed;
      const control = yield* enable;
      if (kind !== "review") yield* TestClock.adjust("10 seconds");
      const finish = yield* startIdleCompaction;
      yield* TestClock.adjust("2 minutes");
      assert.equal((yield* readThread).runs.length, 2);
      assert.isNotNull((yield* control.get({ threadId })).nextCheckAt);
      assert.equal(reviews, kind === "review" ? 0 : 1);
      if (kind === "disable") yield* control.set({ threadId, enabled: false });
      if (kind === "expired") yield* TestClock.adjust("19 minutes");
      yield* finish;
      yield* TestClock.adjust("15 seconds");
      const state = yield* control.get({ threadId });
      if (kind === "disable" || kind === "expired") {
        assert.equal(state.status, kind === "disable" ? "off" : "blocked");
        assert.equal((yield* readThread).runs.length, 2);
      } else {
        assert.equal((yield* readThread).runs.length, 3);
        assert.equal(reviews, 1);
      }
    }).pipe(
      Effect.provide(
        runtime(() =>
          Effect.sync(() => {
            reviews++;
            return kind === "review" ? "CONTINUE Check the parser." : "WAIT Check the build.";
          }),
        ),
      ),
    );
  },
);

it.effect.each([true, false])(
  "recovers after shutdown at a compaction rejection (concurrent approval: %s)",
  (approval) => {
    let reviews = 0;
    return Effect.gen(function* () {
      yield* seed;
      const manager = yield* ThreadManagement.ThreadManagementService;
      const ready = yield* Deferred.make<void>();
      const update = yield* permissionUpdates;
      const rejected = yield* Deferred.make<void>();
      const finish = yield* Effect.gen(function* () {
        const control = Context.get(
          yield* Layer.build(worker).pipe(
            Effect.provideService(ThreadManagement.ThreadManagementService, {
              ...manager,
              dispatch: (command) =>
                Deferred.await(ready).pipe(
                  Effect.andThen(() => manager.dispatch(command)),
                  Effect.tapError(() =>
                    Deferred.succeed(rejected, undefined).pipe(Effect.andThen(Effect.never)),
                  ),
                ),
            }),
          ),
          KeepWorking.KeepWorking,
        );
        yield* control.set({ threadId, enabled: true });
        yield* TestClock.adjust("125 seconds");
        const complete = yield* startIdleCompaction;
        if (approval) yield* update("pending");
        yield* Deferred.succeed(ready, undefined);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* Deferred.isDone(rejected));
        return complete;
      }).pipe(Effect.scoped);
      yield* finish;
      if (approval) yield* update("resolved", "accept");
      yield* Layer.build(worker);
      yield* TestClock.adjust("30 seconds");
      const { runs, messages } = yield* readThread;
      if (approval) {
        assert.equal(reviews, 2);
        assert.equal(runs.length, 2);
        return;
      }
      assert.equal(runs.length, 3);
      assert.include(
        messages.find((message) => message.id === runs[2]!.userMessageId)!.text,
        "Check build 42.",
      );
      assert.equal(reviews, 1);
    }).pipe(
      Effect.provide(
        runtime(() =>
          Effect.sync(() => {
            reviews++;
            return reviews === 1 ? "WAIT Check build 42." : "INPUT Which parser?";
          }),
        ),
      ),
    );
  },
);

it.effect.each(["previous answer", "expired check", "force stop"] as const)(
  "handles hidden compaction with %s",
  (kind) => {
    let reviews = 0;
    return Effect.gen(function* () {
      yield* seed;
      const control = yield* enable;
      const sink = yield* EventSink.EventSinkV2;
      yield* TestClock.adjust(kind === "expired check" ? "125 seconds" : "10 seconds");
      const now = yield* DateTime.now;
      if (kind === "previous answer") {
        const run = makeRun(threadId, RunId.make("run:replacement"), now, { ordinal: 2 });
        yield* sink.write({
          events: [
            runEvent("event:replacement", "run.created", run, now),
            ...inputEvents(run, now, "Test the second parser.", false),
          ],
        });
      } else if (kind === "expired check") {
        const run = (yield* readThread).runs[1]!;
        yield* sink.write({
          events: [
            runEvent(
              "event:checked",
              "run.updated",
              { ...run, status: "completed", completedAt: now },
              now,
            ),
          ],
        });
      }
      const finish = yield* startIdleCompaction;
      if (kind === "force stop") {
        yield* finish;
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* threads.forceStopThread({ threadId, runId: RunId.make("run:maintenance") });
        yield* TestClock.adjust("3 minutes");
        assert.equal((yield* control.get({ threadId })).status, "off");
        assert.equal((yield* readThread).runs.length, 2);
        return;
      }
      yield* TestClock.adjust(kind === "expired check" ? "19 minutes" : "10 seconds");
      assert.equal(reviews, 1);
      yield* finish;
      yield* TestClock.adjust("15 seconds");
      assert.equal(reviews, 2);
      assert.equal((yield* readThread).runs.length, 3);
    }).pipe(
      Effect.provide(
        runtime(() =>
          Effect.sync(() => {
            reviews++;
            return kind !== "previous answer" && reviews === 1
              ? "WAIT Check the build."
              : "INPUT Which parser?";
          }),
        ),
      ),
    );
  },
);

it.effect("disarms a force stop even when the target finished before teardown", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* enable;
    yield* TestClock.adjust("10 seconds");
    const threads = yield* ThreadManagement.ThreadManagementService;
    const stale = yield* Effect.flip(
      threads.forceStopThread({ threadId, runId: RunId.make("run:old") }),
    );
    assert.equal(stale.reason, "superseded");
    assert.equal((yield* control.get({ threadId })).status, "waiting");
    yield* threads.forceStopThread({ threadId, runId: RunId.make("run:initial") });
    yield* TestClock.adjust("3 minutes");
    assert.equal((yield* control.get({ threadId })).status, "off");
    assert.equal((yield* readThread).runs.length, 1);
  }).pipe(Effect.provide(runtime(() => Effect.succeed("WAIT Check the build.")))),
);

it.effect("keeps an unsent dependency while a maintenance checkpoint settles", () => {
  let reviews = 0;
  return Effect.gen(function* () {
    yield* seed;
    const control = yield* enable;
    yield* TestClock.adjust("10 seconds");
    const finish = yield* startIdleCompaction;
    const run = (yield* readThread).runs[1]!;
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutboxV2;
    const workerId = "checkpoint-worker";
    const effectId = `effect:checkpoint.capture:${run.id}`;
    yield* finish;
    yield* sink.writeWithEffects({
      events: [
        runEvent("event:capture", "run.updated", {
          ...run,
          status: "completed",
          completedAt: yield* DateTime.now,
        }),
      ],
      effects: [
        {
          id: effectId,
          commandId: CommandId.make("command:capture"),
          threadId,
          request: {
            type: "checkpoint.capture",
            runId: run.id,
            scopeId: CheckpointScopeId.make("scope:maintenance"),
          },
        },
      ],
    });
    yield* outbox.claimNext({ workerId });
    yield* TestClock.adjust("2 minutes");
    assert.equal((yield* control.get({ threadId })).detail, "Check build 42.");
    assert.isTrue(yield* outbox.succeed({ effectId, workerId }));
    yield* TestClock.adjust("15 seconds");
    assert.equal((yield* readThread).runs.length, 3);
    assert.equal(reviews, 1);
  }).pipe(
    Effect.provide(
      runtime(() =>
        Effect.sync(() => {
          reviews++;
          return "WAIT Check build 42.";
        }),
      ),
    ),
  );
});

it.effect("never resumes work from a provider sign-out command", () => {
  let reviews = 0;
  return Effect.gen(function* () {
    yield* seed;
    const now = yield* DateTime.now;
    const logout = makeRun(threadId, RunId.make("run:logout"), now, { ordinal: 2 });
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        runEvent("event:logout", "run.created", logout, now),
        ...inputEvents(logout, now, " /LOGOUT ", false),
      ],
    });
    const control = yield* enable;
    yield* TestClock.adjust("10 seconds");
    assert.equal(reviews, 0);
    assert.equal((yield* readThread).runs.length, 2);
    assert.equal((yield* control.get({ threadId })).status, "needsInput");
  }).pipe(
    Effect.provide(
      runtime(() =>
        Effect.sync(() => {
          reviews++;
          return "CONTINUE Run tests.";
        }),
      ),
    ),
  );
});

it.effect("a cancelled queued follow-up cannot supersede a force stop", () =>
  Effect.gen(function* () {
    yield* seed;
    const now = yield* DateTime.now;
    const queued = makeRun(threadId, RunId.make("run:queued"), now, {
      ordinal: 2,
      status: "cancelled",
      startedAt: null,
      completedAt: now,
    });
    yield* (yield* EventSink.EventSinkV2).write({
      events: [runEvent("event:cancelled", "run.created", queued, now)],
    });
    const control = yield* enable;
    yield* TestClock.adjust("10 seconds");
    assert.equal((yield* control.get({ threadId })).status, "waiting");
    yield* (yield* ThreadManagement.ThreadManagementService).forceStopThread({
      threadId,
      runId: RunId.make("run:initial"),
    });
    assert.equal((yield* control.get({ threadId })).status, "off");
  }).pipe(Effect.provide(runtime(() => Effect.succeed("WAIT Check the build.")))),
);

it.effect("force stop releases a stalled reviewer even after immediate re-enable", () => {
  let reviews = 0;
  let released = false;
  return Effect.gen(function* () {
    yield* seed;
    const control = yield* enable;
    yield* TestClock.adjust("10 seconds");
    assert.equal(reviews, 1);
    yield* (yield* ThreadManagement.ThreadManagementService).forceStopThread({ threadId });
    yield* control.set({ threadId, enabled: true });
    yield* TestClock.adjust("10 seconds");
    assert.isTrue(released);
    assert.equal(reviews, 2);
    assert.equal((yield* control.get({ threadId })).status, "waiting");
  }).pipe(
    Effect.provide(
      runtime(() => {
        reviews++;
        return reviews === 1
          ? Effect.never.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  released = true;
                }),
              ),
            )
          : Effect.succeed("WAIT Check the build.");
      }),
    ),
  );
});

it.effect("force stop still tears down the agent if disarming fails", () => {
  let killed = false;
  return Effect.gen(function* () {
    yield* seed;
    yield* enable;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TRIGGER fail_disarm BEFORE DELETE ON ultra_keep_working
      BEGIN SELECT RAISE(ABORT, 'disarm failed'); END`;
    yield* Effect.flip(
      (yield* ThreadManagement.ThreadManagementService).forceStopThread({ threadId }),
    );
    assert.isTrue(killed);
  }).pipe(
    Effect.provide(
      runtime(() => Effect.never).pipe(
        Layer.provide(
          Layer.succeed(AgentScope, {
            ...AgentScope.defaultValue(),
            kill: () => Effect.sync(() => (killed = true)),
          }),
        ),
      ),
    ),
  );
});

it.effect("waits for an interrupted compaction checkpoint that began during dispatch", () =>
  Effect.gen(function* () {
    yield* seed;
    const manager = yield* ThreadManagement.ThreadManagementService;
    const ready = yield* Deferred.make<void>();
    const control = Context.get(
      yield* Layer.build(worker).pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          ...manager,
          dispatch: (command) =>
            Deferred.await(ready).pipe(Effect.andThen(() => manager.dispatch(command))),
        }),
      ),
      KeepWorking.KeepWorking,
    );
    yield* control.set({ threadId, enabled: true });
    yield* TestClock.adjust("125 seconds");
    yield* Effect.asVoid(startIdleCompaction);
    const run = (yield* readThread).runs[1]!;
    const effectId = `effect:checkpoint.capture:${run.id}`;
    yield* (yield* EventSink.EventSinkV2).writeWithEffects({
      events: [
        runEvent("event:capture", "run.updated", {
          ...run,
          status: "interrupted",
          completedAt: yield* DateTime.now,
        }),
      ],
      effects: [
        {
          id: effectId,
          commandId: CommandId.make("command:capture"),
          threadId,
          request: {
            type: "checkpoint.capture",
            runId: run.id,
            scopeId: CheckpointScopeId.make("scope:maintenance"),
          },
        },
      ],
    });
    yield* Deferred.succeed(ready, undefined);
    yield* TestClock.adjust("10 seconds");
    assert.equal((yield* readThread).runs.length, 2);
    const outbox = yield* EffectOutboxV2;
    const workerId = "checkpoint-worker";
    yield* outbox.claimNext({ workerId });
    yield* TestClock.adjust("10 seconds");
    assert.equal((yield* readThread).runs.length, 2);
    assert.isTrue(yield* outbox.succeed({ effectId, workerId }));
    yield* TestClock.adjust("15 seconds");
    assert.equal((yield* readThread).runs.length, 3);
  }).pipe(Effect.provide(runtime(() => Effect.succeed("WAIT Check build 42.")))),
);

it.effect("persists the retry limit before an accepted dispatch returns", () =>
  Effect.gen(function* () {
    yield* seed;
    const fail = Effect.gen(function* () {
      const now = yield* DateTime.now;
      const run = (yield* readThread).runs.at(-1)!;
      const nodeId = run.rootNodeId ?? NodeId.make("node:error");
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          runEvent("event:failed:" + run.id, "run.updated", {
            ...run,
            status: "failed",
            rootNodeId: nodeId,
            completedAt: now,
          }),
          turnItemUpdatedEvent("event:error:" + run.id, {
            id: TurnItemId.make("error:" + run.id),
            threadId,
            runId: run.id,
            nodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: run.ordinal * 100,
            status: "failed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: {
              class: "transport_error",
              message: "Transient disconnect.",
              retryable: true,
              code: null,
            },
          }),
        ],
      });
    });
    yield* fail;
    const manager = yield* ThreadManagement.ThreadManagementService;
    yield* Effect.gen(function* () {
      const control = Context.get(
        yield* Layer.build(worker).pipe(
          Effect.provideService(ThreadManagement.ThreadManagementService, {
            ...manager,
            dispatch: (command) => manager.dispatch(command).pipe(Effect.tap(() => Effect.never)),
          }),
        ),
        KeepWorking.KeepWorking,
      );
      yield* control.set({ threadId, enabled: true });
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* readThread).runs.length, 2);
    }).pipe(Effect.scoped);
    yield* fail;
    const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
    yield* TestClock.adjust("65 seconds");
    assert.equal((yield* readThread).runs.length, 2);
    assert.equal((yield* control.get({ threadId })).detail, "Retry failed.");
  }).pipe(Effect.provide(runtime(() => Effect.die("Unexpected review")))),
);

it.effect(
  "rejects a delayed desktop enable after another client turned Keep working on and off, and accepts a fresh re-enable",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
      const desktopOff = yield* control.get({ threadId });
      assert.equal(desktopOff.enabled, false);
      assert.equal(desktopOff.revision, "0");

      const otherOn = yield* control.set({
        threadId,
        enabled: true,
        expectedRevision: desktopOff.revision!,
      });
      assert.equal(otherOn.enabled, true);
      assert.equal(otherOn.revision, "1");

      const otherOff = yield* control.set({ threadId, enabled: false });
      assert.equal(otherOff.enabled, false);
      assert.equal(otherOff.status, "off");
      assert.equal(otherOff.revision, "2");

      const staleError = yield* Effect.flip(
        control.set({
          threadId,
          enabled: true,
          expectedRevision: desktopOff.revision!,
        }),
      );
      assert.instanceOf(staleError, KeepWorkingError);
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* readThread).runs.length, 1);
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* readThread).runs.length, 1);
      const afterStale = yield* control.get({ threadId });
      assert.equal(afterStale.enabled, false);
      assert.equal(afterStale.status, "off");
      assert.equal(afterStale.revision, "2");

      const freshOn = yield* control.set({
        threadId,
        enabled: true,
        expectedRevision: afterStale.revision!,
      });
      assert.equal(freshOn.enabled, true);
      assert.equal(freshOn.revision, "3");
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* readThread).runs.length, 2);
    }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Exercise the parser.")))),
);

it.effect(
  "rejects a delayed mobile enable tapped against a stale off snapshot before another client disabled it",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
      const staleMobileOff = yield* control.get({ threadId });
      assert.equal(staleMobileOff.revision, "0");

      yield* control.set({
        threadId,
        enabled: true,
        expectedRevision: staleMobileOff.revision!,
      });
      // Mobile taps On against staleMobileOff while Keep working is On, then the other client turns Off
      // before mobile's delayed RPC reaches the server.
      const disabled = yield* control.set({ threadId, enabled: false });
      assert.equal(disabled.enabled, false);
      assert.equal(disabled.revision, "2");

      const staleError = yield* Effect.flip(
        control.set({
          threadId,
          enabled: true,
          expectedRevision: staleMobileOff.revision!,
        }),
      );
      assert.instanceOf(staleError, KeepWorkingError);
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* readThread).runs.length, 1);
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* readThread).runs.length, 1);
      assert.equal((yield* control.get({ threadId })).status, "off");
    }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Exercise the parser.")))),
);

it.effect(
  "accepts explicit off while already off or stale and invalidates earlier off enable tokens",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
      const staleOff = yield* control.get({ threadId });
      assert.equal(staleOff.revision, "0");

      const offWhileOff = yield* control.set({ threadId, enabled: false });
      assert.equal(offWhileOff.enabled, false);
      assert.equal(offWhileOff.revision, "1");

      const staleOffWhileOff = yield* control.set({
        threadId,
        enabled: false,
        expectedRevision: "stale",
      });
      assert.equal(staleOffWhileOff.enabled, false);
      assert.equal(staleOffWhileOff.revision, "2");

      const rejected = yield* Effect.flip(
        control.set({
          threadId,
          enabled: true,
          expectedRevision: staleOff.revision!,
        }),
      );
      assert.instanceOf(rejected, KeepWorkingError);
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* readThread).runs.length, 1);

      const enabled = yield* control.set({
        threadId,
        enabled: true,
        expectedRevision: staleOffWhileOff.revision!,
      });
      assert.equal(enabled.enabled, true);
      assert.equal(enabled.revision, "3");

      const staleDisableWhileOn = yield* control.set({
        threadId,
        enabled: false,
        expectedRevision: "0",
      });
      assert.equal(staleDisableWhileOn.enabled, false);
      assert.equal(staleDisableWhileOn.revision, "4");
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* readThread).runs.length, 1);
    }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Exercise the parser.")))),
);

it.effect("keeps duplicate enable idempotent without resetting an active Keep working row", () =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
    const initialOff = yield* control.get({ threadId });

    yield* control.set({
      threadId,
      enabled: true,
      expectedRevision: initialOff.revision!,
    });
    yield* TestClock.adjust("5 seconds");
    const [before] = yield* sql<{
      generation: string;
      status: string;
      detail: string;
      due_ms: number | null;
    }>`SELECT generation, status, detail, due_ms FROM ultra_keep_working WHERE thread_id = ${threadId}`;
    assert.equal(before?.status, "waiting");
    assert.equal(before?.detail, "Check build 42.");

    const duplicate = yield* control.set({
      threadId,
      enabled: true,
      expectedRevision: initialOff.revision!,
    });
    assert.equal(duplicate.enabled, true);
    assert.equal(duplicate.status, "waiting");
    assert.equal(duplicate.detail, "Check build 42.");
    assert.equal(duplicate.revision, "1");

    const [after] = yield* sql<{
      generation: string;
      status: string;
      detail: string;
      due_ms: number | null;
    }>`SELECT generation, status, detail, due_ms FROM ultra_keep_working WHERE thread_id = ${threadId}`;
    assert.deepEqual(after, before);
  }).pipe(Effect.provide(runtime(() => Effect.succeed("WAIT Check build 42.")))),
);

it.effect(
  "preserves off revision across automatic disarm and server restart so outdated tokens stay rejected",
  () =>
    Effect.gen(function* () {
      yield* seed;
      let staleRevision = "";
      yield* Effect.gen(function* () {
        const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
        const off = yield* control.get({ threadId });
        staleRevision = off.revision!;
        assert.equal(staleRevision, "0");
        yield* control.set({
          threadId,
          enabled: true,
          expectedRevision: staleRevision,
        });
        yield* (yield* ThreadManagement.ThreadManagementService).forceStopThread({ threadId });
        const disarmed = yield* control.get({ threadId });
        assert.equal(disarmed.enabled, false);
        assert.equal(disarmed.revision, "2");
      }).pipe(Effect.scoped);

      const restarted = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
      const afterRestart = yield* restarted.get({ threadId });
      assert.equal(afterRestart.enabled, false);
      assert.equal(afterRestart.revision, "2");

      const staleError = yield* Effect.flip(
        restarted.set({
          threadId,
          enabled: true,
          expectedRevision: staleRevision,
        }),
      );
      assert.instanceOf(staleError, KeepWorkingError);
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* readThread).runs.length, 1);

      const fresh = yield* restarted.set({
        threadId,
        enabled: true,
        expectedRevision: afterRestart.revision!,
      });
      assert.equal(fresh.enabled, true);
      assert.equal(fresh.revision, "3");
    }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Exercise the parser.")))),
);

it.effect(
  "scopes Keep working revisions per thread so other threads do not invalidate enables",
  () =>
    Effect.gen(function* () {
      yield* seed;
      const other = ThreadId.make("thread:independent");
      const now = yield* DateTime.now;
      const otherThread = makeThread(other, now, {
        projectId: makeThread(threadId, now).projectId,
      });
      const otherRun = makeRun(other, RunId.make("run:independent"), now);
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          threadCreatedEvent("event:independent-thread", otherThread, now),
          runEvent("event:independent-run", "run.created", otherRun, now),
          messageUpdatedEvent(
            "event:independent-request",
            makeMessage(other, otherRun.userMessageId, now, {
              role: "user",
              runId: otherRun.id,
              text: assignment,
            }),
          ),
          messageUpdatedEvent(
            "event:independent-answer",
            makeMessage(other, MessageId.make("message:independent-reply"), now, {
              runId: otherRun.id,
              text: "Done part one.",
            }),
          ),
        ],
      });

      const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
      const firstOff = yield* control.get({ threadId });
      assert.equal(firstOff.revision, "0");

      yield* control.set({ threadId: other, enabled: true, expectedRevision: "0" });
      const otherOff = yield* control.set({ threadId: other, enabled: false });
      assert.equal(otherOff.revision, "2");

      const firstOn = yield* control.set({
        threadId,
        enabled: true,
        expectedRevision: firstOff.revision!,
      });
      assert.equal(firstOn.enabled, true);
      assert.equal(firstOn.revision, "1");
      assert.equal((yield* control.get({ threadId: other })).enabled, false);
    }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Exercise the parser.")))),
);

it.effect("preserves legacy Keep working contract compatibility and optionalKey validation", () =>
  Effect.gen(function* () {
    assert.deepEqual(yield* decodeKeepWorkingSetInput({ threadId, enabled: true }), {
      threadId,
      enabled: true,
    });
    assert.deepEqual(
      yield* decodeKeepWorkingSetInput({
        threadId,
        enabled: true,
        expectedRevision: "0",
      }),
      { threadId, enabled: true, expectedRevision: "0" },
    );
    assert.isTrue(
      yield* Effect.isFailure(
        decodeKeepWorkingSetInput({
          threadId,
          enabled: true,
          expectedRevision: undefined,
        }),
      ),
    );
    assert.deepEqual(
      yield* decodeKeepWorkingSnapshot({
        threadId,
        enabled: false,
        status: "off",
        detail: "",
        nextCheckAt: null,
      }),
      {
        threadId,
        enabled: false,
        status: "off",
        detail: "",
        nextCheckAt: null,
      },
    );
    assert.isTrue(
      yield* Effect.isFailure(
        decodeKeepWorkingSnapshot({
          threadId,
          enabled: false,
          status: "off",
          detail: "",
          nextCheckAt: null,
          revision: undefined,
        }),
      ),
    );

    yield* seed;
    const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
    const initialOff = yield* control.get({ threadId });
    assert.equal(initialOff.revision, "0");

    // Legacy clients omit expectedRevision and still turn Keep working on while advancing revision.
    const legacyOn = yield* control.set({ threadId, enabled: true });
    assert.equal(legacyOn.enabled, true);
    assert.equal(legacyOn.revision, "1");
    const legacyOff = yield* control.set({ threadId, enabled: false });
    assert.equal(legacyOff.revision, "2");

    // A revision-aware stale request is still blocked after legacy activity.
    assert.instanceOf(
      yield* Effect.flip(
        control.set({ threadId, enabled: true, expectedRevision: initialOff.revision! }),
      ),
      KeepWorkingError,
    );

    // Another legacy enable still works without expectedRevision.
    const legacyReenable = yield* control.set({ threadId, enabled: true });
    assert.equal(legacyReenable.enabled, true);
    assert.equal(legacyReenable.revision, "3");
  }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Exercise the parser.")))),
);

it.effect("seeds durable revision 1 for active rows when migrating from 178 to 179", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations({ toMigrationInclusive: 178 });
    yield* sql`
      INSERT INTO ultra_keep_working
      VALUES (${threadId}, 'existing-gen', NULL, 'queued', '', 0, 0, '', 0, NULL)
    `;
    yield* runMigrations();
    const rows = yield* sql<{ thread_id: ThreadId; revision: number }>`
      SELECT thread_id, revision FROM ultra_keep_working_revisions WHERE thread_id = ${threadId}
    `;
    assert.deepEqual(rows, [{ thread_id: threadId, revision: 1 }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each(["forceStop", "settleReopen", "archiveUnarchive"] as const)(
  "invalidates an in-flight enable after disarm while off (%s) and still allows fresh re-enable",
  (kind) =>
    Effect.gen(function* () {
      yield* seed;
      const control = Context.get(yield* Layer.build(worker), KeepWorking.KeepWorking);
      const initialOff = yield* control.get({ threadId });
      assert.equal(initialOff.enabled, false);
      assert.equal(initialOff.revision, "0");

      const now = yield* DateTime.now;
      const thread = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(threadId);
      if (kind === "forceStop") {
        yield* (yield* ThreadManagement.ThreadManagementService).forceStopThread({ threadId });
      } else if (kind === "settleReopen") {
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:settle-while-off"),
              threadId,
              type: "thread.settled",
              occurredAt: now,
              payload: { ...thread, settledOverride: "settled", settledAt: now },
            },
          ],
        });
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:reopen-after-settle"),
              threadId,
              type: "thread.unsettled",
              occurredAt: now,
              payload: { ...thread, settledOverride: "active", settledAt: null },
            },
          ],
        });
      } else {
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:archive-while-off"),
              threadId,
              type: "thread.archived",
              occurredAt: now,
              payload: { ...thread, archivedAt: now },
            },
          ],
        });
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:unarchive-after-archive"),
              threadId,
              type: "thread.unarchived",
              occurredAt: now,
              payload: { ...thread, archivedAt: null },
            },
          ],
        });
      }

      // Negative: delayed On(0) captured before the disarm must be rejected with zero +5s dispatches.
      const rejected = yield* Effect.flip(
        control.set({
          threadId,
          enabled: true,
          expectedRevision: initialOff.revision!,
        }),
      );
      assert.instanceOf(rejected, KeepWorkingError);
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* readThread).runs.length, 1);

      const postDisarm = yield* control.get({ threadId });
      assert.equal(postDisarm.enabled, false);
      assert.equal(postDisarm.revision, "1");

      // Positive: fresh re-enable carrying the post-disarm off revision succeeds and dispatches.
      const reenabled = yield* control.set({
        threadId,
        enabled: true,
        expectedRevision: postDisarm.revision!,
      });
      assert.equal(reenabled.enabled, true);
      assert.equal(reenabled.revision, "2");
      yield* TestClock.adjust("5 seconds");
      assert.equal((yield* readThread).runs.length, 2);
    }).pipe(Effect.provide(runtime(() => Effect.succeed("CONTINUE Exercise the parser.")))),
);

it.effect("rolls back standalone disarm atomically if revision update fails", () =>
  Effect.gen(function* () {
    yield* seed;
    const control = yield* enable;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TRIGGER fail_revision_bump BEFORE UPDATE ON ultra_keep_working_revisions
      BEGIN SELECT RAISE(ABORT, 'revision failed'); END`;
    yield* Effect.flip((yield* EventSink.EventSinkV2).disarmKeepWorking(threadId));
    const state = yield* control.get({ threadId });
    assert.equal(state.enabled, true);
    assert.equal(state.revision, "1");
  }).pipe(Effect.provide(runtime(() => Effect.succeed("WAIT Check build 42.")))),
);

it.effect.each(["INPUT", "BLOCKED", "DONE", "WAIT", "CONTINUE", "EMPTY"] as const)(
  "discards a stale %s outcome and re-reviews on the new provider after a same-millisecond provider switch",
  (staleCode) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const firstReply = yield* Deferred.make<string>();
      const selections: ModelSelection[] = [];
      const switchedInstance = ProviderInstanceId.make("claude");
      const switchedSelection: ModelSelection = {
        instanceId: switchedInstance,
        model: "claude-sonnet-4-6",
      };
      yield* Effect.gen(function* () {
        yield* seed;
        const originalThread = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(
          threadId,
        );
        const sql = yield* SqlClient.SqlClient;
        const control = yield* enable;
        const [before] = yield* sql<{ generation: string }>`
          SELECT generation FROM ultra_keep_working WHERE thread_id = ${threadId}
        `;
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(started);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:provider-switched"),
              type: "thread.provider-switched",
              threadId,
              occurredAt: originalThread.updatedAt,
              payload: {
                ...originalThread,
                providerInstanceId: switchedInstance,
                modelSelection: switchedSelection,
                updatedAt: originalThread.updatedAt,
              },
            },
          ],
        });
        yield* Deferred.succeed(
          firstReply,
          staleCode === "EMPTY" ? "" : `${staleCode} Old provider decision.`,
        );
        yield* TestClock.adjust("15 seconds");
        assert.deepEqual(selections, [TEST_MODEL_SELECTION, switchedSelection]);
        assert.equal((yield* readThread).runs.length, 1);
        const [after] = yield* sql<{ generation: string; attempts: number }>`
          SELECT generation, attempts FROM ultra_keep_working WHERE thread_id = ${threadId}
        `;
        assert.equal(after?.generation, before?.generation);
        assert.equal(after?.attempts, 0);
        const state = yield* control.get({ threadId });
        assert.equal(state.status, "needsInput");
        assert.equal(state.detail, "New provider decision.");
        assert.isNull(state.nextCheckAt);
      }).pipe(
        Effect.provide(
          runtime((_prompt, modelSelection) =>
            Effect.suspend(() => {
              selections.push(modelSelection);
              if (selections.length === 1) {
                return Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Deferred.await(firstReply)),
                );
              }
              return Effect.succeed("INPUT New provider decision.");
            }),
          ),
        ),
      );
    }),
);

it.effect(
  "discards a stale verifier completion and same-millisecond A->B->A switch without rotating generation",
  () =>
    Effect.gen(function* () {
      const switchedInstance = ProviderInstanceId.make("claude");
      const switchedSelection: ModelSelection = {
        instanceId: switchedInstance,
        model: "claude-sonnet-4-6",
      };

      // Case 1: switch during verifier review after coordinator returned DONE.
      const verifierStarted = yield* Deferred.make<void>();
      const verifierReply = yield* Deferred.make<string>();
      const verifierSelections: ModelSelection[] = [];
      yield* Effect.gen(function* () {
        yield* seed;
        const originalThread = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(
          threadId,
        );
        const control = yield* enable;
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(verifierStarted);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:verifier-provider-switched"),
              type: "thread.provider-switched",
              threadId,
              occurredAt: originalThread.updatedAt,
              payload: {
                ...originalThread,
                providerInstanceId: switchedInstance,
                modelSelection: switchedSelection,
                updatedAt: originalThread.updatedAt,
              },
            },
          ],
        });
        yield* Deferred.succeed(verifierReply, "DONE Old verifier approved.");
        yield* TestClock.adjust("15 seconds");
        assert.deepEqual(verifierSelections, [
          TEST_MODEL_SELECTION,
          TEST_MODEL_SELECTION,
          switchedSelection,
        ]);
        const state = yield* control.get({ threadId });
        assert.equal(state.status, "needsInput");
        assert.equal(state.detail, "New provider review.");
        assert.isNull(state.nextCheckAt);
      }).pipe(
        Effect.provide(
          runtime((_prompt, modelSelection) =>
            Effect.suspend(() => {
              verifierSelections.push(modelSelection);
              if (verifierSelections.length === 1) return Effect.succeed("DONE Old coordinator.");
              if (verifierSelections.length === 2) {
                return Deferred.succeed(verifierStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(verifierReply)),
                );
              }
              return Effect.succeed("INPUT New provider review.");
            }),
          ),
        ),
      );

      // Case 2: same-millisecond A->B->A leaves identical model, run, and updatedAt.
      const abaStarted = yield* Deferred.make<void>();
      const abaReply = yield* Deferred.make<string>();
      const abaSelections: ModelSelection[] = [];
      yield* Effect.gen(function* () {
        yield* seed;
        const originalThread = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(
          threadId,
        );
        const sql = yield* SqlClient.SqlClient;
        const control = yield* enable;
        const [before] = yield* sql<{ generation: string }>`
          SELECT generation FROM ultra_keep_working WHERE thread_id = ${threadId}
        `;
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(abaStarted);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:aba-1"),
              type: "thread.provider-switched",
              threadId,
              occurredAt: originalThread.updatedAt,
              payload: {
                ...originalThread,
                providerInstanceId: switchedInstance,
                modelSelection: switchedSelection,
                updatedAt: originalThread.updatedAt,
              },
            },
            {
              id: EventId.make("event:aba-2"),
              type: "thread.provider-switched",
              threadId,
              occurredAt: originalThread.updatedAt,
              payload: {
                ...originalThread,
                providerInstanceId: originalThread.providerInstanceId,
                modelSelection: TEST_MODEL_SELECTION,
                updatedAt: originalThread.updatedAt,
              },
            },
          ],
        });
        yield* Deferred.succeed(abaReply, "INPUT Stale before A->B->A.");
        yield* TestClock.adjust("15 seconds");
        assert.deepEqual(abaSelections, [TEST_MODEL_SELECTION, TEST_MODEL_SELECTION]);
        const [after] = yield* sql<{ generation: string }>`
          SELECT generation FROM ultra_keep_working WHERE thread_id = ${threadId}
        `;
        assert.equal(after?.generation, before?.generation);
        const state = yield* control.get({ threadId });
        assert.equal(state.status, "needsInput");
        assert.equal(state.detail, "Fresh after A->B->A.");
        assert.isNull(state.nextCheckAt);
      }).pipe(
        Effect.provide(
          runtime((_prompt, modelSelection) =>
            Effect.suspend(() => {
              abaSelections.push(modelSelection);
              if (abaSelections.length === 1) {
                return Deferred.succeed(abaStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(abaReply)),
                );
              }
              return Effect.succeed("INPUT Fresh after A->B->A.");
            }),
          ),
        ),
      );
    }),
);

it.effect("preserves an accepted WAIT timer and generation across a later provider switch", () => {
  let calls = 0;
  return Effect.gen(function* () {
    yield* seed;
    const originalThread = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(threadId);
    const sql = yield* SqlClient.SqlClient;
    const control = yield* enable;
    const [before] = yield* sql<{ generation: string }>`
      SELECT generation FROM ultra_keep_working WHERE thread_id = ${threadId}
    `;
    yield* TestClock.adjust("5 seconds");
    const waiting = yield* control.get({ threadId });
    assert.equal(calls, 1);
    assert.equal(waiting.status, "waiting");
    assert.isNotNull(waiting.nextCheckAt);
    const switchedInstance = ProviderInstanceId.make("claude");
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          id: EventId.make("event:wait-provider-switched"),
          type: "thread.provider-switched",
          threadId,
          occurredAt: originalThread.updatedAt,
          payload: {
            ...originalThread,
            providerInstanceId: switchedInstance,
            modelSelection: { instanceId: switchedInstance, model: "claude-sonnet-4-6" },
            updatedAt: originalThread.updatedAt,
          },
        },
      ],
    });
    yield* TestClock.adjust("15 seconds");
    const [after] = yield* sql<{ generation: string }>`
      SELECT generation FROM ultra_keep_working WHERE thread_id = ${threadId}
    `;
    assert.equal(after?.generation, before?.generation);
    assert.equal(calls, 1);
    const stillWaiting = yield* control.get({ threadId });
    assert.equal(stillWaiting.status, "waiting");
    assert.equal(stillWaiting.detail, "Check build 42.");
    assert.equal(stillWaiting.nextCheckAt, waiting.nextCheckAt);
  }).pipe(
    Effect.provide(
      runtime(() =>
        Effect.sync(() => {
          calls++;
          return "WAIT Check build 42.";
        }),
      ),
    ),
  );
});

it.effect(
  "keeps unchanged review outcomes stable and respects disable across a provider switch",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<string>();
      const selections: ModelSelection[] = [];
      yield* Effect.gen(function* () {
        yield* seed;
        const control = yield* enable;
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(started);
        yield* Deferred.succeed(reply, "INPUT Confirm parser fixture.");
        yield* TestClock.adjust("15 seconds");
        assert.deepEqual(selections, [TEST_MODEL_SELECTION]);
        const state = yield* control.get({ threadId });
        assert.equal(state.status, "needsInput");
        assert.equal(state.detail, "Confirm parser fixture.");
        assert.isNull(state.nextCheckAt);
        assert.equal((yield* readThread).runs.length, 1);
      }).pipe(
        Effect.provide(
          runtime((_prompt, modelSelection) =>
            Effect.suspend(() => {
              selections.push(modelSelection);
              return Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(reply)),
              );
            }),
          ),
        ),
      );

      const switchedStarted = yield* Deferred.make<void>();
      const switchedReply = yield* Deferred.make<string>();
      const switchedSelections: ModelSelection[] = [];
      const switchedInstance = ProviderInstanceId.make("claude");
      yield* Effect.gen(function* () {
        yield* seed;
        const originalThread = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(
          threadId,
        );
        const control = yield* enable;
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(switchedStarted);
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("event:provider-switched-disabled"),
              type: "thread.provider-switched",
              threadId,
              occurredAt: originalThread.updatedAt,
              payload: {
                ...originalThread,
                providerInstanceId: switchedInstance,
                modelSelection: { instanceId: switchedInstance, model: "claude-sonnet-4-6" },
                updatedAt: originalThread.updatedAt,
              },
            },
          ],
        });
        yield* control.set({ threadId, enabled: false });
        yield* Deferred.succeed(switchedReply, "INPUT Old provider decision.");
        yield* TestClock.adjust("15 seconds");
        assert.deepEqual(switchedSelections, [TEST_MODEL_SELECTION]);
        assert.equal((yield* control.get({ threadId })).status, "off");
        assert.equal((yield* readThread).runs.length, 1);
      }).pipe(
        Effect.provide(
          runtime((_prompt, modelSelection) =>
            Effect.suspend(() => {
              switchedSelections.push(modelSelection);
              return Deferred.succeed(switchedStarted, undefined).pipe(
                Effect.andThen(Deferred.await(switchedReply)),
              );
            }),
          ),
        ),
      );
    }),
);
