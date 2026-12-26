import { assert, it } from "@effect/vitest";
import { CommandId, GuestMessageId, MessageId, RunId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  TEST_PROVIDER_DRIVER,
  TEST_MODEL_SELECTION,
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderTurnStartFixtures from "../../testkit/ProviderTurnStartFixtures.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as KeepWorking from "./KeepWorking.ts";

const threadId = ThreadId.make("thread:keep-working");
const at = "2026-11-06T12:00:00.000Z";

function runtime(answer: (prompt: string) => Effect.Effect<string>) {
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
          generateBotReply: ({ prompt }) =>
            answer(prompt).pipe(Effect.map((answer) => ({ answer }))),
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
          text: "Build the parser and exercise it.",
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

it.effect("recovers a timed dependency check across worker restart without a callback", () =>
  Effect.gen(function* () {
    yield* seed;
    yield* Effect.gen(function* () {
      const control = yield* enable;
      yield* TestClock.adjust("5 seconds");
      const state = yield* control.get({ threadId });
      assert.equal(state.status, "waiting");
      assert.isNotNull(state.nextCheckAt);
    }).pipe(Effect.scoped);
    yield* TestClock.adjust("3 minutes");
    assert.equal((yield* readThread).runs.length, 1);
    yield* Layer.build(worker);
    yield* TestClock.adjust("5 seconds");
    const { messages, runs } = yield* readThread;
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
] as const)(
  "leaves a stable $status state without starting more work",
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

it.effect.each(["PARALLEL", "INPUT"] as const)(
  "joins parallel specialists once and respects the evidence reviewer's %s decision",
  (result) => {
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
