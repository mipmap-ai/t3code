import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as EventSink from "./EventSink.ts";
import {
  makeRun,
  makeThread,
  makeMessage,
  runEvent,
  messageUpdatedEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { makeCompletionTask } from "./completionContext.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
// Holds model-selection planning until both racing commands have read no receipt.
let capabilityGate: Effect.Effect<void> | undefined;
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => (capabilityGate ?? Effect.void).pipe(Effect.as(CodexProviderCapabilities)),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata controls"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "receipt-race" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

it.effect("a command id reused concurrently for two threads succeeds for only one", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadIds = [ThreadId.make("thread:race-a"), ThreadId.make("thread:race-b")];
    for (const threadId of threadIds) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:receipt-race"),
        title: threadId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }

    const arrived = yield* Ref.make(0);
    const bothArrived = yield* Deferred.make<void>();
    capabilityGate = Effect.gen(function* () {
      if ((yield* Ref.updateAndGet(arrived, (count) => count + 1)) === 2) {
        yield* Deferred.succeed(bothArrived, undefined);
      }
      yield* Deferred.await(bothArrived);
    });
    const setModel = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("command:shared"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-6" },
      });
    const exits = yield* Effect.forEach(threadIds, (threadId) => Effect.exit(setModel(threadId)), {
      concurrency: "unbounded",
    }).pipe(Effect.ensuring(Effect.sync(() => (capabilityGate = undefined))));

    const winner = exits.findIndex(Exit.isSuccess);
    const loser = exits.findIndex(Exit.isFailure);
    assert.isAtLeast(winner, 0);
    assert.isAtLeast(loser, 0);
    const winnerExit = exits[winner]!;
    const loserExit = exits[loser]!;
    assert.isTrue(Exit.isSuccess(winnerExit) && Exit.isFailure(loserExit));
    if (Exit.isFailure(loserExit)) {
      const error = Cause.findErrorOption(loserExit.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.equal(error.value._tag, "OrchestratorCommandIdConflictError");
        if (error.value._tag === "OrchestratorCommandIdConflictError") {
          assert.equal(error.value.receiptThreadId, threadIds[winner]);
          assert.equal(error.value.commandThreadId, threadIds[loser]);
        }
      }
    }

    const models = yield* Effect.forEach(threadIds, (threadId) =>
      projections.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.modelSelection.model)),
    );
    assert.equal(models[winner], "gpt-6");
    assert.equal(models[loser], "gpt-5.1-codex");

    const noOpArrived = yield* Ref.make(0);
    const bothNoOpsArrived = yield* Deferred.make<void>();
    const getThreadRecords = projections.getThreadRecords;
    using _records = vi.spyOn(projections, "getThreadRecords").mockImplementation((...args) =>
      Effect.gen(function* () {
        if ((yield* Ref.updateAndGet(noOpArrived, (count) => count + 1)) === 2) {
          yield* Deferred.succeed(bothNoOpsArrived, undefined);
        }
        yield* Deferred.await(bothNoOpsArrived);
        return yield* getThreadRecords(...args);
      }),
    );
    const closeShare = (threadId: ThreadId) =>
      orchestrator.dispatch({
        type: "thread.guest-share.close",
        commandId: CommandId.make("command:shared-noop"),
        threadId,
      });
    const noOpExits = yield* Effect.forEach(
      threadIds,
      (threadId) => Effect.exit(closeShare(threadId)),
      {
        concurrency: "unbounded",
      },
    );
    const noOpWinner = noOpExits.findIndex(Exit.isSuccess);
    const noOpLoser = noOpExits.findIndex(Exit.isFailure);
    assert.isAtLeast(noOpWinner, 0);
    assert.isAtLeast(noOpLoser, 0);
    const noOpFailure = noOpExits[noOpLoser]!;
    if (Exit.isFailure(noOpFailure)) {
      const error = Cause.findErrorOption(noOpFailure.cause);
      assert.isTrue(error._tag === "Some");
      if (error._tag === "Some") {
        assert.equal(error.value._tag, "OrchestratorCommandIdConflictError");
      }
    }
    const noOpReplay = yield* closeShare(threadIds[noOpWinner]!);
    const noOpSuccess = noOpExits[noOpWinner]!;
    if (Exit.isSuccess(noOpSuccess)) {
      assert.equal(noOpReplay.sequence, noOpSuccess.value.sequence);
      assert.deepEqual(noOpReplay.storedEvents, []);
    }

    // The winner's own thread still replays its receipt.
    const replay = yield* setModel(threadIds[winner]!);
    if (Exit.isSuccess(winnerExit)) {
      assert.equal(replay.sequence, winnerExit.value.sequence);
      assert.isAbove(replay.storedEvents.length, 0);
      assert.deepEqual(
        replay.storedEvents.map((stored) => stored.sequence),
        winnerExit.value.storedEvents.map((stored) => stored.sequence),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "decline",
  "cancel",
  "accept",
  "disable",
  "reenable",
  "subagent.updated",
  "turn-item.updated",
  "thread.metadata-updated",
  "thread.runtime-mode-updated",
  "thread.model-selection-updated",
  "missing generation",
  "missing review",
  "previous reminder",
  "unchanged",
] as const)("checks Keep working authorization at commit with %s", (decision) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:late-decision");
    const now = yield* DateTime.now;
    const rootNodeId = NodeId.make("node:finished");
    const original = makeRun(threadId, RunId.make("run:finished"), now, { rootNodeId });
    const run =
      decision === "previous reminder"
        ? makeRun(threadId, RunId.make("run:reminder"), DateTime.add(now, { seconds: 1 }), {
            ordinal: 2,
            workStartedAt: now,
            rootNodeId: NodeId.make("node:reminder"),
          })
        : original;
    yield* sink.write({
      events: [
        threadCreatedEvent("thread", makeThread(threadId, now)),
        runEvent("run", "run.created", original),
        messageUpdatedEvent(
          "message",
          makeMessage(threadId, original.userMessageId, now, {
            role: "user",
            runId: original.id,
            text: "Check the export.",
          }),
        ),
      ],
    });
    if (decision === "previous reminder") {
      yield* sink.write({
        events: [
          runEvent("reminder", "run.created", run),
          messageUpdatedEvent(
            "reminder-input",
            makeMessage(threadId, run.userMessageId, run.requestedAt, {
              role: "user",
              runId: run.id,
              createdBy: "agent",
              creationSource: "server",
              text: "Check again.",
            }),
          ),
        ],
      });
    }
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO ultra_keep_working VALUES (${threadId}, 'old', ${run.id}, 'working', '', NULL, 0, '', 0, NULL)`;
    const dispatch = orchestrator.dispatch({
      type: "message.dispatch",
      ...(decision === "missing generation" ? {} : { keepWorkingGeneration: "old" }),
      commandId: CommandId.make("keep-working:test:finished"),
      messageId: MessageId.make("keep-working:test:finished"),
      threadId,
      keepWorkingAfterRunId: run.id,
      ...(decision === "missing review"
        ? {}
        : { keepWorkingReviewSequence: yield* sink.latestSequence({ threadId }) }),
      createdBy: "agent",
      creationSource: "server",
      dispatchMode: { type: "start_immediately" },
      text: "Verify the export.",
      attachments: [],
    });
    if (decision === "missing generation" || decision === "missing review") {
      assert.equal((yield* Effect.flip(dispatch))._tag, "OrchestratorDispatchError");
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).runs.length, 1);
      return;
    }
    if (decision === "unchanged" || decision === "previous reminder") {
      assert.isUndefined((yield* dispatch).replayed);
      assert.isTrue((yield* dispatch).replayed);
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(runs.length, run.ordinal + 1);
      const wake = runs.find((r) => r.ordinal > run.ordinal)!;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const context = yield* store.getTurnStartContext(threadId, wake.id);
      const forRun = yield* makeCompletionTask.pipe(
        Effect.provideService(HostProcess.Environment, {}),
      );
      const task = forRun(wake, context.runs);
      assert.equal(yield* task.loadCompletionTask(), "Check the export.");
      assert.deepEqual(task.completionStartedAt, original.startedAt);
      return;
    }
    const commit = sink.commitCommand;
    const update = Effect.gen(function* () {
      if (decision === "disable") {
        yield* sql`DELETE FROM ultra_keep_working WHERE thread_id=${threadId}`;
        return;
      }
      if (decision === "reenable") {
        yield* sql`UPDATE ultra_keep_working SET generation='new' WHERE thread_id=${threadId}`;
        return;
      }
      const event = { id: EventId.make("decision"), threadId, occurredAt: now };
      if (decision === "accept" || decision === "decline" || decision === "cancel") {
        yield* sink.write({
          events: [
            {
              ...event,
              runId: run.id,
              type: "runtime-request.updated",
              payload: {
                id: RuntimeRequestId.make("request:late"),
                nodeId: NodeId.make("node:late"),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: decision === "cancel" ? "user_input" : "command",
                status: "resolved",
                createdAt: now,
                resolvedAt: now,
                responseCapability: { type: "message" },
                decision,
              },
            },
          ],
        });
        return;
      }
      if (decision === "turn-item.updated") {
        // A command can finish after the review but before the dispatch commits.
        yield* sink.write({
          events: [
            turnItemUpdatedEvent("late-check", {
              type: "command_execution",
              id: TurnItemId.make("item:late-check"),
              threadId,
              runId: run.id,
              nodeId: rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              input: "npm test",
              exitCode: 1,
              output: "1 failed",
            }),
          ],
        });
        return;
      }
      // A user can start a follow-up in a finished child after the parent was reviewed.
      if (decision === "subagent.updated") {
        const nodeId = NodeId.make("node:follow-up");
        yield* sink.write({
          events: [
            {
              ...event,
              type: decision,
              runId: run.id,
              nodeId,
              payload: {
                id: nodeId,
                threadId,
                runId: run.id,
                parentNodeId: rootNodeId,
                origin: "app_owned",
                createdBy: "user",
                driver: adapter.driver,
                providerInstanceId: instanceId,
                providerThreadId: null,
                childThreadId: ThreadId.make("thread:child"),
                nativeTaskRef: null,
                prompt: "Check the export again.",
                title: null,
                model: null,
                completionWake: "always",
                completionDelivery: { state: "pending", observedByRunId: null },
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });
        return;
      }
      // Persisted in the same millisecond as the review. Timestamps cannot
      // distinguish the old and new settings.
      yield* sink.write({
        events: [
          {
            ...event,
            type: decision,
            payload: makeThread(threadId, now, {
              title: "Changed",
              runtimeMode: "approval-required",
              modelSelection,
            }),
          },
        ],
      });
    }).pipe(Effect.orDie);
    using spy = vi
      .spyOn(sink, "commitCommand")
      .mockImplementationOnce((input) => Effect.andThen(update, commit(input)));
    for (const attempt of [dispatch, dispatch]) {
      const error = yield* Effect.flip(attempt);
      assert.equal(error._tag, "OrchestratorCommandPreviouslyRejectedError");
    }
    assert.equal(spy.mock.calls.length, 1);
    const [row] = yield* sql<{ generation: string; status: string; due_ms: number | null }>`
        SELECT generation, status, due_ms FROM ultra_keep_working WHERE thread_id=${threadId}`;
    if (decision === "disable") assert.isUndefined(row);
    else if (decision === "reenable") {
      assert.equal(row?.generation, "new");
      assert.equal(row?.status, "working");
      assert.isNull(row?.due_ms);
    } else {
      assert.notEqual(row?.generation, "old");
      assert.equal(row?.status, "queued");
      assert.isNumber(row?.due_ms);
    }
    const thread = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(thread.runs.length, 1);
    assert.equal(thread.messages.length, 1);
  }).pipe(Effect.provide(layerTest)),
);
