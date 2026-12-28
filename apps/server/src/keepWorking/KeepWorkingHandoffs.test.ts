import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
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
import { OrchestrationEffectWorkerV2 } from "../orchestration-v2/EffectWorker.ts";
import { EventSinkV2 } from "../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as KeepWorking from "./KeepWorking.ts";

const threadId = ThreadId.make("thread:handoffs");
const tasks = [
  { prompt: "Inspect the CSV reader for empty field handling.", result: "CSV keeps empty fields." },
  {
    prompt: "Inspect the JSON reader for missing key handling.",
    result: "JSON omits missing keys.",
  },
];
const integrated = "Empty CSV fields are retained, while missing JSON keys are omitted.";

function replay(
  turns: McpToolkitSupport.ScriptedStartedTurn[],
  reviews: string[],
  delegationAvailable: boolean,
) {
  const databaseLayer = SqlitePersistence.layerMemory;
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    ...TEST_MODEL_SELECTION,
    driver: TEST_PROVIDER_DRIVER,
    cwd: process.cwd(),
    capabilities: delegationAvailable ? CodexProviderCapabilities : AcpProviderCapabilities,
    turns,
  });
  const harness = ProviderReplayHarness.layerWithRegistry(
    { name: "keep-working-handoffs" },
    ProviderAdapterRegistry.layerSingle(adapter),
    {
      databaseLayer,
      runEffectWorker: false,
      textGeneration: {
        generateBotReply: ({ prompt }) =>
          Effect.sync(() => {
            reviews.push(prompt);
            if (prompt.includes(integrated)) return { answer: "DONE Both formats compared." };
            if (prompt.startsWith("Plan independent work"))
              return { answer: "PARALLEL " + tasks.map(({ prompt }) => prompt).join(" ") };
            if (prompt.startsWith("Independently identify"))
              return { answer: "PARALLEL Check each reader's missing-value example." };
            // Propose another split even after collection. The receipts must prevent it.
            return { answer: "PARALLEL Compare the two readers independently." };
          }),
      },
    },
  );
  return KeepWorking.layer.pipe(
    Layer.provide(Scheduler.layer),
    Layer.provideMerge(Layer.mergeAll(databaseLayer, harness, ProviderTurnStartFixtures.layer)),
  );
}

const seed = Effect.gen(function* () {
  const now = yield* DateTime.now;
  const thread = makeThread(threadId, now, { runtimeMode: "approval-required" });
  yield* (yield* ProjectService).bootstrap({
    commandId: CommandId.make("bootstrap"),
    projectId: thread.projectId,
    title: "Readers",
    workspaceRoot: process.cwd(),
  });
  const run = makeRun(threadId, RunId.make("run:assignment"), now);
  yield* (yield* EventSinkV2).write({
    events: [
      threadCreatedEvent("event:thread", thread, now),
      runEvent("event:assignment", "run.created", run, now),
      messageUpdatedEvent(
        "event:question",
        makeMessage(threadId, run.userMessageId, now, {
          runId: run.id,
          role: "user",
          text: "How do the CSV and JSON readers handle missing values? Delegate both checks.",
        }),
      ),
    ],
  });
});

// Feed the adapter's event stream so the normal terminal path publishes each child result.
const finish = Effect.fnUntraced(function* (
  { turn, events }: McpToolkitSupport.ScriptedStartedTurn,
  text: string,
) {
  const sink = yield* EventSinkV2;
  const afterSequence = yield* sink.latestSequence();
  const { providerTurns } = yield* (yield* ProjectionStoreV2).getThreadRecords(turn.threadId, [
    "providerTurns",
  ]);
  const providerTurn = providerTurns.find((row) => row.runAttemptId === turn.attemptId);
  assert.isDefined(providerTurn);
  yield* Queue.offerAll(events, [
    {
      type: "message.updated",
      driver: TEST_PROVIDER_DRIVER,
      message: makeMessage(
        turn.threadId,
        MessageId.make("reply:" + turn.runId),
        yield* DateTime.now,
        {
          runId: turn.runId,
          nodeId: turn.rootNodeId,
          text,
        },
      ),
    },
    {
      type: "turn.terminal",
      driver: TEST_PROVIDER_DRIVER,
      providerThreadId: providerTurn.providerThreadId,
      providerTurnId: providerTurn.id,
      runOrdinal: turn.runOrdinal,
      status: "completed",
      failure: null,
      threadDisposition: "reusable",
    },
  ]);
  yield* sink.stream({ afterSequence, threadId: turn.threadId }).pipe(
    Stream.filter(
      ({ event }) =>
        event.type === "run.updated" &&
        event.payload.id === turn.runId &&
        event.payload.status === "completed",
    ),
    Stream.take(1),
    Stream.runDrain,
  );
  yield* (yield* OrchestrationEffectWorkerV2).drain();
  if (turn.threadId !== threadId) {
    yield* sink.stream({ afterSequence, threadId }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "subagent.updated" &&
          event.payload.childThreadId === turn.threadId &&
          event.payload.status === "completed",
      ),
      Stream.take(1),
      Stream.runDrain,
    );
  }
});

it.effect.each(["enabled", "disabled", "retry", "single", "unavailable"] as const)(
  "follows up once on available worker results only while Keep working stays enabled (%s)",
  (mode) => {
    const turns: McpToolkitSupport.ScriptedStartedTurn[] = [];
    const reviews: string[] = [];
    return Effect.gen(function* () {
      yield* seed;
      const control = yield* KeepWorking.KeepWorking;
      const orchestrator = yield* OrchestratorV2;
      const store = yield* ProjectionStoreV2;
      const worker = yield* OrchestrationEffectWorkerV2;
      const sink = yield* EventSinkV2;
      const start = Effect.fnUntraced(function* (count: number) {
        const afterSequence = yield* sink.latestSequence();
        const before = turns.length;
        yield* worker.drain();
        assert.lengthOf(turns, before + count);
        for (const { turn } of turns.slice(before)) {
          assert.equal(turn.runtimePolicy.runtimeMode, "approval-required");
        }
        yield* sink.stream({ afterSequence, eventType: "provider-turn.updated" }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(count),
          Stream.runDrain,
        );
      });
      yield* control.set({ threadId, enabled: true });
      yield* TestClock.adjust("10 seconds");
      yield* start(1);
      const parent = turns[0]!;
      assert.equal(parent.turn.threadId, threadId);
      assert.match(
        parent.turn.message.text.slice(parent.turn.inlineContextLength),
        /^Ultra · Keep working\nDelegate independent parts in parallel/,
      );
      assert.lengthOf(reviews, 3);

      // Only the active provider turn can delegate. Start all supported tasks before any return.
      const launched = mode === "unavailable" ? [] : mode === "single" ? tasks.slice(0, 1) : tasks;
      for (const [index, task] of launched.entries()) {
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate:" + index),
          parentThreadId: threadId,
          parentRunId: parent.turn.runId,
          parentNodeId: parent.turn.rootNodeId,
          task: task.prompt,
          modelSelection: parent.turn.modelSelection,
          runtimeMode: parent.turn.runtimePolicy.runtimeMode,
          interactionMode: parent.turn.runtimePolicy.interactionMode,
          completionWake: "settled_only",
          createdBy: "agent",
          creationSource: "mcp",
        });
      }
      if (launched.length) yield* start(launched.length);
      const children = store.getThreadRecords(threadId, ["subagents"]);
      const { subagents } = yield* children;
      assert.lengthOf(subagents, launched.length);
      if (launched.length === 2) {
        assert.notEqual(subagents[0]!.id, subagents[1]!.id);
        assert.notEqual(subagents[0]!.childThreadId, subagents[1]!.childThreadId);
      }
      for (const { prompt, result } of launched) {
        const task = subagents.find((row) => row.prompt === prompt);
        assert.isDefined(task);
        const child = turns.find(({ turn }) => turn.threadId === task.childThreadId);
        assert.isDefined(child);
        yield* finish(child, result);
        const completed = (yield* children).subagents.find((row) => row.id === task.id);
        assert.equal(completed?.result, result);
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("collect:" + task.id),
          parentThreadId: threadId,
          taskId: task.id,
          observedByRunId: parent.turn.runId,
        });
        const collected = (yield* children).subagents.find((row) => row.id === task.id);
        assert.equal(collected?.status, "completed");
        assert.deepEqual(collected?.completionDelivery, {
          state: "acknowledged",
          observedByRunId: parent.turn.runId,
        });
      }
      if (mode === "disabled") yield* control.set({ threadId, enabled: false });
      if (mode === "retry") {
        // The dispatch receipt rotates this key after a race with a tool update.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE ultra_keep_working SET generation='rotated' WHERE thread_id=${threadId}`;
      }
      yield* finish(
        parent,
        mode === "unavailable"
          ? "Delegation is unavailable. I checked CSV and still need to check JSON."
          : "Collected the available reports.",
      );
      yield* TestClock.adjust("10 seconds");
      if (mode !== "disabled") {
        yield* start(1);
        const integration = turns[1 + launched.length]!;
        assert.equal(integration.turn.threadId, threadId);
        const action = integration.turn.message.text.slice(integration.turn.inlineContextLength);
        assert.lengthOf(reviews, 4);
        if (mode === "unavailable") {
          assert.include(
            parent.turn.message.text,
            "If delegation is unavailable, finish sequentially",
          );
          assert.include(reviews[3]!, "Delegated work · unavailable · 0 distinct worker results");
          assert.match(action, /^Ultra · Keep working\nIndependently check/);
          assert.include(integration.turn.message.text, "sequentially. Do not delegate again.");
          assert.deepEqual(integration.turn.runtimePolicy, parent.turn.runtimePolicy);
        } else {
          assert.match(
            action,
            mode === "single"
              ? /^Ultra · Keep working\nRecover the missing worker results/
              : /^Ultra · Keep working\nIntegrate the collected worker results/,
          );
        }
        assert.include(reviews[3]!, `${launched.length} distinct worker results collected`);
        for (const { result } of tasks) assert.notInclude(reviews[3]!, result);
        yield* finish(integration, integrated);
      }
      yield* TestClock.adjust("2 minutes");
      yield* worker.drain();
      assert.lengthOf(turns, launched.length + (mode === "disabled" ? 1 : 2));
      const history = yield* store.getThreadRecords(threadId, ["subagents", "messages"]);
      assert.lengthOf(history.subagents, launched.length);
      if (mode === "enabled") {
        // Repair guidance belongs to the owner and independent reviews. It must not
        // turn this read-only assignment into a repair request for either child.
        for (const { turn } of turns) {
          if (turn.threadId === threadId) {
            assert.include(
              turn.message.text.slice(0, turn.inlineContextLength),
              "For authorized repairs only",
            );
          } else {
            assert.notInclude(turn.message.text, "For authorized repairs only");
          }
        }
        for (const prompt of reviews) {
          assert.include(prompt, "For authorized repairs only");
          assert.include(prompt, "accepts the handoff");
          assert.include(prompt, "same failing case");
          assert.include(prompt, "each requested target");
        }
        for (const message of history.messages)
          assert.notInclude(message.text, "For authorized repairs only");
      }
      assert.deepEqual(
        history.messages
          .filter((message) => message.creationSource === "server")
          .map((message) => message.id),
        turns
          .filter(({ turn }) => turn.threadId === threadId)
          .map(({ turn }) => turn.message.messageId),
      );
      assert.equal(
        (yield* control.get({ threadId })).status,
        mode === "disabled" ? "off" : "complete",
      );
    }).pipe(Effect.provide(replay(turns, reviews, mode !== "unavailable")));
  },
);
