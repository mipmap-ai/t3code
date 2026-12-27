import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecoveryService from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { Autopilot } from "../resourceTelemetry/Autopilot.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as KeepWorking from "./KeepWorking.ts";
import { isRestoredKeepWorkingLaunchAllowed } from "./recovery.ts";

const threadId = ThreadId.make("thread:keep-working-recovery");
const initialRunId = RunId.make("run:initial");
const at = "2026-10-15T12:00:00.000Z";

interface HarnessOptions {
  readonly continueThreadsAfterServerUpdate?: boolean;
  readonly settings?: ProviderReplayHarness.ProviderReplayLayerOptions["settings"];
  readonly serverSettingsLayer?: Layer.Layer<ServerSettings.ServerSettingsService>;
  readonly managedPolicy?: ManagedPolicyDocument;
  readonly reviewAnswer?: string;
  readonly databaseLayer?: Layer.Layer<SqlClient.SqlClient>;
  readonly onOpenSession?: () => Effect.Effect<void>;
}

function makeHarness(
  turns: Array<McpToolkitSupport.ScriptedStartedTurn>,
  options: HarnessOptions = {},
) {
  const databaseLayer = options.databaseLayer ?? SqlitePersistence.layerMemory;
  const answer = options.reviewAnswer ?? "CONTINUE Finish the parser tests and verify output.";
  const baseAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
    ...TEST_MODEL_SELECTION,
    driver: TEST_PROVIDER_DRIVER,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns,
  });
  const adapter =
    options.onOpenSession === undefined
      ? baseAdapter
      : {
          ...baseAdapter,
          openSession: (input: Parameters<typeof baseAdapter.openSession>[0]) =>
            options.onOpenSession!().pipe(Effect.andThen(baseAdapter.openSession(input))),
        };
  return Layer.mergeAll(
    databaseLayer,
    ProviderReplayHarness.layerWithRegistry(
      { name: "keep-working-recovery" },
      ProviderAdapterRegistry.layerSingle(adapter),
      {
        databaseLayer,
        runEffectWorker: false,
        continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate ?? true,
        ...(options.settings === undefined ? {} : { settings: options.settings }),
        ...(options.serverSettingsLayer === undefined
          ? {}
          : { serverSettingsLayer: options.serverSettingsLayer }),
        ...(options.managedPolicy === undefined ? {} : { managedPolicy: options.managedPolicy }),
        textGeneration: {
          generateBotReply: () => Effect.succeed({ answer }),
        },
      },
    ),
    ProviderTurnStartFixtures.layer,
  );
}

const workerLayer = KeepWorking.layer.pipe(Layer.provide(Scheduler.layer));

interface SeedOptions {
  readonly withReadySession?: boolean;
}

const seedAcceptedKeepWorkingStart = Effect.fn("KeepWorkingRecoveryTest.seed")(function* (
  options: SeedOptions = {},
) {
  yield* TestClock.setTime(Date.parse(at));
  const now = yield* DateTime.now;
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const thread = makeThread(threadId, now);
  yield* (yield* ProjectService.ProjectService).bootstrap({
    commandId: CommandId.make("command:bootstrap"),
    projectId: thread.projectId,
    title: "Replay",
    workspaceRoot: process.cwd(),
  });
  const providerSessionId = ProviderSessionId.make("session:initial");
  const providerThreadId = ProviderThreadId.make("provider-thread:initial");
  const run = makeRun(threadId, initialRunId, now, {
    providerThreadId: options.withReadySession ? providerThreadId : null,
  });
  const initialEvents = [
    threadCreatedEvent("event:thread", thread, now),
    runEvent("event:run", "run.created", run, now),
    messageUpdatedEvent(
      "event:request",
      makeMessage(threadId, run.userMessageId, now, {
        runId: initialRunId,
        role: "user",
        text: "Build the parser and verify all edge cases.",
      }),
    ),
    messageUpdatedEvent(
      "event:answer",
      makeMessage(threadId, MessageId.make("message:reply"), now, {
        runId: initialRunId,
        text: "I built the parser, tests still pending.",
      }),
    ),
    ...(options.withReadySession
      ? [
          {
            id: EventId.make("event:session"),
            type: "provider-session.attached" as const,
            threadId,
            driver: TEST_PROVIDER_DRIVER,
            providerInstanceId: TEST_MODEL_SELECTION.instanceId,
            occurredAt: now,
            payload: {
              id: providerSessionId,
              driver: TEST_PROVIDER_DRIVER,
              providerInstanceId: TEST_MODEL_SELECTION.instanceId,
              status: "ready" as const,
              cwd: process.cwd(),
              model: TEST_MODEL_SELECTION.model,
              capabilities: CodexProviderCapabilities,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
          {
            id: EventId.make("event:provider-thread"),
            type: "provider-thread.updated" as const,
            threadId,
            driver: TEST_PROVIDER_DRIVER,
            providerInstanceId: TEST_MODEL_SELECTION.instanceId,
            occurredAt: now,
            payload: {
              id: providerThreadId,
              appThreadId: threadId,
              ownerNodeId: null,
              driver: TEST_PROVIDER_DRIVER,
              providerInstanceId: TEST_MODEL_SELECTION.instanceId,
              providerSessionId,
              nativeThreadRef: {
                driver: TEST_PROVIDER_DRIVER,
                nativeId: "native-initial",
                strength: "strong" as const,
              },
              nativeConversationHeadRef: null,
              status: "idle" as const,
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
        ]
      : []),
  ];
  yield* sink.write({ events: initialEvents });

  const control = Context.get(yield* Layer.build(workerLayer), KeepWorking.KeepWorking);
  yield* control.set({ threadId, enabled: true });
  // Advance one scheduler tick so KeepWorking reviews and dispatches an automatic message,
  // while EffectWorker is not running (simulating restart before worker claim).
  yield* TestClock.adjust("10 seconds");

  const records = yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
  const acceptedRun = records.runs.find((candidate) => candidate.ordinal === 2)!;
  assert.isDefined(acceptedRun, "expected KeepWorking to commit a second run");
  assert.equal(acceptedRun.status, "starting");
  assert.isNull(acceptedRun.startedAt);
  const acceptedMessage = records.messages.find(
    (candidate) => candidate.id === acceptedRun.userMessageId,
  )!;
  assert.isDefined(acceptedMessage);

  const [kwRow] = yield* sql<{ readonly generation: string; readonly status: string }>`
    SELECT generation, status FROM ultra_keep_working WHERE thread_id = ${threadId}
  `;
  assert.isDefined(kwRow);
  const dispatchReceipts = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM orchestration_command_receipts
    WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId}
      AND command_type = 'message.dispatch'
  `;
  const [originalEffect] = yield* sql<{
    readonly effect_id: string;
    readonly status: string;
    readonly attempt_count: number;
  }>`
    SELECT effect_id, status, attempt_count FROM orchestration_v2_effect_outbox
    WHERE thread_id = ${threadId} AND effect_type = 'provider-turn.start'
  `;
  assert.isDefined(originalEffect);
  assert.equal(originalEffect.status, "pending");
  assert.equal(originalEffect.attempt_count, 0);

  return {
    control,
    projectId: thread.projectId,
    acceptedRun,
    acceptedMessage,
    generation: kwRow.generation,
    originalEffectId: originalEffect.effect_id,
    initialDispatchReceiptCount: dispatchReceipts[0]!.count,
    initialRunCount: records.runs.length,
    initialMessageCount: records.messages.length,
  };
});

it.effect(
  "recovers an unclaimed Keep working start across crash restart with one scripted start on the same message and run",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart();
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;

      yield* recovery.reconcile("startup");
      yield* worker.drain();
      yield* TestClock.adjust("180 seconds");

      assert.equal(turns.length, 1);
      assert.equal(turns[0]!.turn.runId, seeded.acceptedRun.id);
      assert.equal(turns[0]!.turn.message.messageId, seeded.acceptedMessage.id);

      const after = yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
      assert.equal(after.runs.length, seeded.initialRunCount);
      assert.equal(after.messages.length, seeded.initialMessageCount);

      const [receipts] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM orchestration_command_receipts
        WHERE aggregate_kind = 'thread' AND aggregate_id = ${threadId}
          AND command_type = 'message.dispatch'
      `;
      assert.equal(receipts!.count, seeded.initialDispatchReceiptCount);

      const [kwAfter] = yield* sql<{ readonly generation: string; readonly status: string }>`
        SELECT generation, status FROM ultra_keep_working WHERE thread_id = ${threadId}
      `;
      assert.equal(kwAfter?.generation, seeded.generation);
      assert.isTrue((yield* seeded.control.get({ threadId })).enabled);
    }).pipe(Effect.provide(makeHarness(turns)));
  },
);

it.effect(
  "survives graceful shutdown into startup recovery with a previously live session and starts once",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart({ withReadySession: true });
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;

      yield* recovery.prepareForShutdown;
      yield* recovery.reconcile("shutdown");
      yield* TestClock.adjust("1 second");
      yield* recovery.reconcile("startup");
      yield* worker.drain();
      yield* TestClock.adjust("180 seconds");

      assert.equal(turns.length, 1);
      assert.equal(turns[0]!.turn.runId, seeded.acceptedRun.id);
      assert.equal(turns[0]!.turn.message.messageId, seeded.acceptedMessage.id);

      const after = yield* projections.getThreadRecords(threadId, ["runs", "messages"]);
      assert.equal(after.runs.length, seeded.initialRunCount);
      assert.equal(after.messages.length, seeded.initialMessageCount);

      const [kwAfter] = yield* sql<{ readonly generation: string }>`
        SELECT generation FROM ultra_keep_working WHERE thread_id = ${threadId}
      `;
      assert.equal(kwAfter?.generation, seeded.generation);
    }).pipe(Effect.provide(makeHarness(turns)));
  },
);

it.effect(
  "survives repeated zero-claim restarts without duplicating and bounds resends after MAX_RESENDS",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart();
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

      yield* recovery.reconcile("shutdown");
      yield* TestClock.adjust("1 second");
      yield* recovery.reconcile("startup");
      yield* TestClock.adjust("1 second");
      yield* recovery.reconcile("startup");
      yield* worker.drain();

      assert.equal(turns.length, 1);
      assert.equal(turns[0]!.turn.runId, seeded.acceptedRun.id);
      assert.equal(turns[0]!.turn.message.messageId, seeded.acceptedMessage.id);
    }).pipe(Effect.provide(makeHarness(turns)));
  },
);

it.effect("stops resending after repeated zero-claim restarts exceed MAX_RESENDS", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    yield* recovery.reconcile("shutdown");
    yield* TestClock.adjust("1 second");
    yield* recovery.reconcile("startup");
    yield* TestClock.adjust("1 second");
    yield* recovery.reconcile("startup");
    yield* TestClock.adjust("1 second");
    // 4th recovery sees 3 prior resends and fails closed.
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id)?.status,
      "cancelled",
    );
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect(
  "recovers even after a subsequent Keep working scheduler tick advanced ultra_keep_working.run_id to the accepted run",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart();
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sql = yield* SqlClient.SqlClient;

      // Advance time so a later scheduler tick processes the working thread and updates run_id to acceptedRun.id.
      yield* TestClock.adjust("65 seconds");
      const [kwBefore] = yield* sql<{ readonly run_id: string | null; readonly status: string }>`
        SELECT run_id, status FROM ultra_keep_working WHERE thread_id = ${threadId}
      `;
      assert.equal(kwBefore?.run_id, seeded.acceptedRun.id);
      assert.equal(kwBefore?.status, "working");

      yield* recovery.reconcile("startup");
      yield* worker.drain();

      assert.equal(turns.length, 1);
      assert.equal(turns[0]!.turn.runId, seeded.acceptedRun.id);
      assert.equal(turns[0]!.turn.message.messageId, seeded.acceptedMessage.id);
    }).pipe(Effect.provide(makeHarness(turns)));
  },
);

it.effect("honors project override enabling continueThreadsAfterServerUpdate", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  const projectId = makeThread(threadId, DateTime.makeUnsafe(Date.parse(at))).projectId;
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.turn.runId, seeded.acceptedRun.id);
  }).pipe(
    Effect.provide(
      makeHarness(turns, {
        continueThreadsAfterServerUpdate: false,
        settings: {
          projectSettingsOverrides: {
            [projectId]: { continueThreadsAfterServerUpdate: true },
          },
        },
      }),
    ),
  );
});

it.effect("does not recover when continueThreadsAfterServerUpdate is disabled globally", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(
      projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id)?.status,
      "cancelled",
    );
  }).pipe(Effect.provide(makeHarness(turns, { continueThreadsAfterServerUpdate: false })));
});

it.effect(
  "does not recover when project override disables continueThreadsAfterServerUpdate",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const projectId = makeThread(threadId, DateTime.makeUnsafe(Date.parse(at))).projectId;
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart();
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      yield* recovery.reconcile("startup");
      yield* worker.drain();

      assert.equal(turns.length, 0);
      const projection = yield* projections.getThreadProjection(threadId);
      assert.equal(
        projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id)?.status,
        "cancelled",
      );
    }).pipe(
      Effect.provide(
        makeHarness(turns, {
          continueThreadsAfterServerUpdate: true,
          settings: {
            projectSettingsOverrides: {
              [projectId]: { continueThreadsAfterServerUpdate: false },
            },
          },
        }),
      ),
    );
  },
);

it.effect("does not recover when Keep working was disabled before restart", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;

    yield* seeded.control.set({ threadId, enabled: false });
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
    assert.equal(
      (yield* projections.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.id === seeded.acceptedRun.id,
      )?.status,
      "cancelled",
    );
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect("does not recover when Keep working generation changed", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sql = yield* SqlClient.SqlClient;

    yield* sql`UPDATE ultra_keep_working SET generation = 'different-generation' WHERE thread_id = ${threadId}`;
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect("does not recover after user stop or Force Stop", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const threads = yield* ThreadManagement.ThreadManagementService;

    yield* threads.forceStopThread({ threadId, runId: seeded.acceptedRun.id });
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect("does not recover when a run_interrupt_request exists on the accepted run", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;

    yield* sink.write({
      events: [
        {
          id: EventId.make("event:interrupt-req"),
          type: "turn-item.updated",
          threadId,
          runId: seeded.acceptedRun.id,
          nodeId: seeded.acceptedRun.rootNodeId!,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:interrupt-req"),
            threadId,
            runId: seeded.acceptedRun.id,
            nodeId: seeded.acceptedRun.rootNodeId!,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 99,
            status: "completed",
            title: "Stop requested",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "run_interrupt_request",
            message: "User requested stop",
          },
        },
      ],
    });
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect.each([
  [
    "already claimed running row (attempt_count = 1)",
    (sql: SqlClient.SqlClient, effectId: string) =>
      sql`UPDATE orchestration_v2_effect_outbox SET status = 'running', attempt_count = 1, lease_owner = 'worker-1' WHERE effect_id = ${effectId}`,
  ],
  [
    "claimed then cancelled row (attempt_count = 1)",
    (sql: SqlClient.SqlClient, effectId: string) =>
      sql`UPDATE orchestration_v2_effect_outbox SET status = 'cancelled', attempt_count = 1, last_error = 'Cancelled because the server restarted before the provider work completed.' WHERE effect_id = ${effectId}`,
  ],
  [
    "active lease with reset attempt_count (setResendWaiting-like status running)",
    (sql: SqlClient.SqlClient, effectId: string) =>
      sql`UPDATE orchestration_v2_effect_outbox SET status = 'running', attempt_count = 0, lease_owner = 'worker-1' WHERE effect_id = ${effectId}`,
  ],
  [
    "cancelled original row with no pending resend",
    (sql: SqlClient.SqlClient, effectId: string) =>
      sql`UPDATE orchestration_v2_effect_outbox SET status = 'cancelled', attempt_count = 0, last_error = 'Cancelled because the server process ended before the effect completed.' WHERE effect_id = ${effectId}`,
  ],
  [
    "missing original outbox row",
    (sql: SqlClient.SqlClient, effectId: string) =>
      sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id = ${effectId}`,
  ],
] as const)("does not recover for %s", ([, mutate]) => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sql = yield* SqlClient.SqlClient;

    yield* mutate(sql, seeded.originalEffectId);
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect("does not recover when a prior resend was already claimed", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sql = yield* SqlClient.SqlClient;

    yield* recovery.reconcile("shutdown");
    yield* sql`UPDATE orchestration_v2_effect_outbox
      SET attempt_count = 1
      WHERE command_id = ${`command:keep-working-resend:${seeded.acceptedRun.id}`}`;
    yield* TestClock.adjust("1 second");
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect(
  "does not recover when pre-rewind stored run was already running (rewindUnacceptedRuns trap)",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart();
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;

      yield* sink.write({
        events: [
          runEvent(
            "event:run-started",
            "run.updated",
            { ...seeded.acceptedRun, status: "running", startedAt: now },
            now,
          ),
        ],
      });
      yield* recovery.reconcile("startup");
      yield* worker.drain();

      assert.equal(turns.length, 0);
    }).pipe(Effect.provide(makeHarness(turns)));
  },
);

it.effect("does not recover when a provider turn already exists for the attempt", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;

    yield* sink.write({
      events: [
        {
          id: EventId.make("event:provider-turn"),
          type: "provider-turn.updated",
          threadId,
          runId: seeded.acceptedRun.id,
          nodeId: seeded.acceptedRun.rootNodeId!,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make("provider-turn:prior"),
            providerThreadId: ProviderThreadId.make("provider-thread:prior"),
            nodeId: seeded.acceptedRun.rootNodeId!,
            runAttemptId: seeded.acceptedRun.activeAttemptId!,
            nativeTurnRef: null,
            ordinal: 1,
            status: "cancelled",
            startedAt: now,
            completedAt: now,
          },
        },
      ],
    });
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect("does not reactivate an already cancelled Keep working run", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;

    yield* sink.write({
      events: [
        runEvent(
          "event:run-cancelled",
          "run.updated",
          { ...seeded.acceptedRun, status: "cancelled", completedAt: now },
          now,
        ),
      ],
    });
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect("does not trust a spoofed keep-working message prefix without dispatch receipt", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(at));
    const now = yield* DateTime.now;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

    const thread = makeThread(threadId, now);
    yield* (yield* ProjectService.ProjectService).bootstrap({
      commandId: CommandId.make("command:bootstrap"),
      projectId: thread.projectId,
      title: "Replay",
      workspaceRoot: process.cwd(),
    });
    const generation = "spoofgen123";
    const spoofMessageId = MessageId.make(`keep-working:${generation}:${initialRunId}`);
    const spoofRunId = RunId.make("run:spoofed");
    const spoofAttemptId = RunAttemptId.make("attempt:spoofed");
    const spoofNodeId = NodeId.make("node:spoofed");
    const baseRun = makeRun(threadId, initialRunId, now);
    const spoofRun = makeRun(threadId, spoofRunId, now, {
      ordinal: 2,
      status: "starting",
      startedAt: null,
      completedAt: null,
      userMessageId: spoofMessageId,
      activeAttemptId: spoofAttemptId,
      rootNodeId: spoofNodeId,
    });
    yield* sink.write({
      events: [
        threadCreatedEvent("event:thread", thread, now),
        runEvent("event:run1", "run.created", baseRun, now),
        runEvent("event:run2", "run.created", spoofRun, now),
        messageUpdatedEvent(
          "event:spoof-msg",
          makeMessage(threadId, spoofMessageId, now, {
            runId: spoofRunId,
            role: "user",
            createdBy: "agent",
            creationSource: "server",
            text: "Ultra · Keep working\nSpoofed",
          }),
        ),
      ],
    });
    yield* sql`INSERT INTO ultra_keep_working VALUES (${threadId}, ${generation}, ${initialRunId}, 'working', '', NULL, 0, '', 0, NULL)`;
    yield* outbox.enqueue([
      {
        id: `effect:${spoofMessageId}:provider-turn.start:${spoofRunId}`,
        commandId: CommandId.make(spoofMessageId),
        threadId,
        request: { type: "provider-turn.start", runId: spoofRunId },
      },
    ]);

    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect.each([
  [
    "runtime mode changed after dispatch",
    (thread: ReturnType<typeof makeThread>, now: DateTime.Utc) => ({
      id: EventId.make("event:post-runtime-mode"),
      type: "thread.runtime-mode-updated" as const,
      threadId,
      occurredAt: now,
      payload: { ...thread, runtimeMode: "approval-required" as const, updatedAt: now },
    }),
  ],
  [
    "interaction mode changed to plan after dispatch",
    (thread: ReturnType<typeof makeThread>, now: DateTime.Utc) => ({
      id: EventId.make("event:post-interaction-mode"),
      type: "thread.interaction-mode-updated" as const,
      threadId,
      occurredAt: now,
      payload: { ...thread, interactionMode: "plan" as const, updatedAt: now },
    }),
  ],
  [
    "model selection changed after dispatch",
    (thread: ReturnType<typeof makeThread>, now: DateTime.Utc) => ({
      id: EventId.make("event:post-model"),
      type: "thread.model-selection-updated" as const,
      threadId,
      occurredAt: now,
      payload: {
        ...thread,
        modelSelection: { ...TEST_MODEL_SELECTION, model: "gpt-5.5" },
        updatedAt: now,
      },
    }),
  ],
  [
    "tool overrides changed after dispatch",
    (thread: ReturnType<typeof makeThread>, now: DateTime.Utc) => ({
      id: EventId.make("event:post-tools"),
      type: "thread.tool-overrides-updated" as const,
      threadId,
      occurredAt: now,
      payload: {
        ...thread,
        toolOverrides: { skills: { bash: false } },
        updatedAt: now,
      },
    }),
  ],
  [
    "worktree path changed after dispatch",
    (thread: ReturnType<typeof makeThread>, now: DateTime.Utc) => ({
      id: EventId.make("event:post-worktree"),
      type: "thread.metadata-updated" as const,
      threadId,
      occurredAt: now,
      payload: { ...thread, worktreePath: "/tmp/other-worktree", updatedAt: now },
    }),
  ],
  [
    "thread archived after dispatch",
    (thread: ReturnType<typeof makeThread>, now: DateTime.Utc) => ({
      id: EventId.make("event:post-archive"),
      type: "thread.archived" as const,
      threadId,
      occurredAt: now,
      payload: { ...thread, archivedAt: now, updatedAt: now },
    }),
  ],
  [
    "thread settled after dispatch",
    (thread: ReturnType<typeof makeThread>, now: DateTime.Utc) => ({
      id: EventId.make("event:post-settle"),
      type: "thread.settled" as const,
      threadId,
      occurredAt: now,
      payload: { ...thread, settledOverride: "settled" as const, settledAt: now, updatedAt: now },
    }),
  ],
  [
    "thread snoozed after dispatch",
    (thread: ReturnType<typeof makeThread>, now: DateTime.Utc) => ({
      id: EventId.make("event:post-snooze"),
      type: "thread.metadata-updated" as const,
      threadId,
      occurredAt: now,
      payload: {
        ...thread,
        snoozedUntil: DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 3_600_000),
        updatedAt: now,
      },
    }),
  ],
] as const)("does not recover when %s", ([, makeEvent]) => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;

    const currentThread = (yield* projections.getThreadProjection(threadId)).thread;
    yield* sink.write({ events: [makeEvent(currentThread, now)] });
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect("fails closed for Bot threads even with matching generation", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sql = yield* SqlClient.SqlClient;

    // Mark the thread as owned by a Bot conversation/run while keeping ultra_keep_working generation unchanged.
    yield* sql`INSERT INTO ultra_bots (id, definition, thread_id) VALUES ('bot:test-owner', '{}', ${threadId})`;
    yield* sql`INSERT INTO ultra_bot_chats (thread_id, bot_id, source) VALUES (${threadId}, 'bot:test-owner', 'manual')`;
    yield* sql`INSERT INTO ultra_bot_runs (message_id, bot_id, thread_id, run_id, assignment, trigger_name, task_id, requested_at, mode, limit_minutes, timed_out)
      VALUES (${seeded.acceptedMessage.id}, 'bot:test-owner', ${threadId}, ${seeded.acceptedRun.id}, 'test', NULL, NULL, ${at}, 'chat', NULL, 0)`;

    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect("does not recover when the provider instance is disabled for the project", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);

    const seeded = yield* seedAcceptedKeepWorkingStart().pipe(
      Effect.provide(makeHarness(turns, { databaseLayer })),
    );

    yield* Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* recovery.reconcile("startup");
      yield* worker.drain();
    }).pipe(
      Effect.provide(
        makeHarness(turns, {
          databaseLayer,
          settings: {
            projectSettingsOverrides: {
              [seeded.projectId]: {
                providerInstances: { [TEST_MODEL_SELECTION.instanceId]: { enabled: false } },
              },
            },
          },
        }),
      ),
    );

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});

it.effect("does not recover when the provider instance is disabled globally", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);

    yield* seedAcceptedKeepWorkingStart().pipe(
      Effect.provide(makeHarness(turns, { databaseLayer })),
    );

    yield* Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* recovery.reconcile("startup");
      yield* worker.drain();
    }).pipe(
      Effect.provide(
        makeHarness(turns, {
          databaseLayer,
          settings: {
            providerInstances: {
              [TEST_MODEL_SELECTION.instanceId]: {
                driver: TEST_PROVIDER_DRIVER,
                enabled: false,
              },
            },
          },
        }),
      ),
    );

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});

it.effect(
  "does not launch a recovered Keep working resend when the provider is disabled globally after recovery",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);

      const seeded = yield* Effect.gen(function* () {
        const result = yield* seedAcceptedKeepWorkingStart();
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        return result;
      }).pipe(Effect.provide(makeHarness(turns, { databaseLayer })));

      const pendingResends = yield* sql<{ readonly status: string }>`
        SELECT status FROM orchestration_v2_effect_outbox
        WHERE command_id = ${`command:keep-working-resend:${seeded.acceptedRun.id}`}
          AND status = 'pending'
      `;
      assert.equal(pendingResends.length, 1);

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* worker.drain();
        const projection = yield* projections.getThreadProjection(threadId);
        assert.equal(
          projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id)?.status,
          "failed",
        );
      }).pipe(
        Effect.provide(
          makeHarness(turns, {
            databaseLayer,
            settings: {
              providerInstances: {
                [TEST_MODEL_SELECTION.instanceId]: {
                  driver: TEST_PROVIDER_DRIVER,
                  enabled: false,
                },
              },
            },
          }),
        ),
      );

      assert.equal(turns.length, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect(
  "does not launch a recovered Keep working resend when the provider is disabled for the project after recovery",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);

      const seeded = yield* Effect.gen(function* () {
        const result = yield* seedAcceptedKeepWorkingStart();
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        return result;
      }).pipe(Effect.provide(makeHarness(turns, { databaseLayer })));

      const pendingResends = yield* sql<{ readonly status: string }>`
        SELECT status FROM orchestration_v2_effect_outbox
        WHERE command_id = ${`command:keep-working-resend:${seeded.acceptedRun.id}`}
          AND status = 'pending'
      `;
      assert.equal(pendingResends.length, 1);

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* worker.drain();
        const projection = yield* projections.getThreadProjection(threadId);
        assert.equal(
          projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id)?.status,
          "failed",
        );
      }).pipe(
        Effect.provide(
          makeHarness(turns, {
            databaseLayer,
            settings: {
              projectSettingsOverrides: {
                [seeded.projectId]: {
                  providerInstances: { [TEST_MODEL_SELECTION.instanceId]: { enabled: false } },
                },
              },
            },
          }),
        ),
      );

      assert.equal(turns.length, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect("does not recover when managed policy maxRuntimeMode is below thread runtimeMode", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);

    yield* seedAcceptedKeepWorkingStart().pipe(
      Effect.provide(makeHarness(turns, { databaseLayer })),
    );

    yield* Effect.gen(function* () {
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      yield* recovery.reconcile("startup");
      yield* worker.drain();
    }).pipe(
      Effect.provide(
        makeHarness(turns, {
          databaseLayer,
          managedPolicy: {
            schemaVersion: 1,
            organization: "Acme",
            limits: { maxRuntimeMode: "approval-required" },
          },
        }),
      ),
    );

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory));
});

it.effect("fails closed when server settings are unavailable at launch", () =>
  Effect.sync(() => {
    const projectId = makeThread(threadId, DateTime.makeUnsafe(Date.parse(at))).projectId;
    assert.isFalse(
      isRestoredKeepWorkingLaunchAllowed({
        currentSettings: null,
        managedPolicy: undefined,
        projectId,
        providerInstanceId: TEST_MODEL_SELECTION.instanceId,
        runtimeMode: "full-access",
      }),
    );
  }),
);

it.effect("does not recover when the project is archived or deleted", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sql = yield* SqlClient.SqlClient;

    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at, archived_at
      ) VALUES (
        ${seeded.projectId}, 'Replay', ${process.cwd()}, '[]', ${at}, ${at}, NULL, ${at}
      )
    `;
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect(
  "does not recover when superseding work was dispatched after the Keep working run",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart();
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:superseding-user-msg"),
        threadId,
        messageId: MessageId.make("message:superseding-user-msg"),
        createdBy: "user",
        creationSource: "web",
        text: "Wait, stop and do something else instead.",
        attachments: [],
        modelSelection: TEST_MODEL_SELECTION,
        dispatchMode: { type: "queue_after_active" },
      });
      yield* recovery.reconcile("startup");
      yield* worker.drain();

      assert.equal(turns.length, 0);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id)?.status,
        "cancelled",
      );
    }).pipe(Effect.provide(makeHarness(turns)));
  },
);

it.effect("does not recover when a pending runtime request exists on the thread", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    const seeded = yield* seedAcceptedKeepWorkingStart();
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;

    yield* sink.write({
      events: [
        {
          id: EventId.make("event:pending-req"),
          type: "runtime-request.updated",
          threadId,
          runId: seeded.acceptedRun.id,
          nodeId: seeded.acceptedRun.rootNodeId!,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make("req:pending"),
            nodeId: seeded.acceptedRun.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "command",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make("session:req"),
            },
            createdAt: now,
            resolvedAt: null,
          },
        },
      ],
    });
    yield* recovery.reconcile("startup");
    yield* worker.drain();

    assert.equal(turns.length, 0);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect("preserves human held-queue and scheduled-task unattended recovery", () => {
  const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(at));
    const now = yield* DateTime.now;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const humanThreadId = ThreadId.make("thread:human-unstarted");
    const scheduledThreadId = ThreadId.make("thread:scheduled-unstarted");
    const projectId = makeThread(humanThreadId, now).projectId;

    yield* (yield* ProjectService.ProjectService).bootstrap({
      commandId: CommandId.make("command:bootstrap-preserve"),
      projectId,
      title: "Preserve",
      workspaceRoot: process.cwd(),
    });
    for (const id of [humanThreadId, scheduledThreadId]) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`cmd:create:${id}`),
        threadId: id,
        projectId,
        title: id,
        modelSelection: TEST_MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
        createdBy: "user",
        creationSource: "web",
      });
    }
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("cmd:human-msg"),
      threadId: humanThreadId,
      messageId: MessageId.make("msg:human"),
      createdBy: "user",
      creationSource: "web",
      text: "Human prompt",
      attachments: [],
      modelSelection: TEST_MODEL_SELECTION,
      dispatchMode: { type: "start_immediately" },
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("cmd:scheduled-msg"),
      threadId: scheduledThreadId,
      messageId: MessageId.make("msg:scheduled"),
      createdBy: "agent",
      creationSource: "server",
      scheduledTaskId: ScheduledTaskId.make("sched:1"),
      text: "Scheduled prompt",
      attachments: [],
      modelSelection: TEST_MODEL_SELECTION,
      dispatchMode: { type: "start_immediately" },
    });

    yield* recovery.reconcile("startup");
    yield* worker.drain();

    const humanProjection = yield* orchestrator.getThreadProjection(humanThreadId);
    assert.equal(humanProjection.runs[0]?.status, "queued");
    assert.isTrue(humanProjection.runs[0]?.queueHeld);

    assert.equal(turns.length, 1);
    assert.equal(turns[0]!.turn.threadId, scheduledThreadId);
  }).pipe(Effect.provide(makeHarness(turns)));
});

it.effect(
  "fails and terminalizes a restored Keep working run and releases its Autopilot slot if the provider is disabled during openSession",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);
      const settingsService = yield* ServerSettings.ServerSettingsService;
      const serverSettingsLayer = Layer.succeed(
        ServerSettings.ServerSettingsService,
        settingsService,
      );
      const pilot = new Autopilot();
      let observedRunningInOpenSession = 0;
      const hostResourcesLayer = Layer.succeed(
        HostResources,
        HostResources.of({
          autopilot: pilot,
          pressure: Stream.never,
          readPressure: Effect.succeed(CALM_HOST_PRESSURE),
          read: Effect.succeed({
            sampledAt: Date.parse(at),
            cpuCount: 8,
            cpuUtilization: 0.2,
            totalMemoryBytes: 16 * 2 ** 30,
            availableMemoryBytes: 8 * 2 ** 30,
            diskFreeBytes: null,
            diskTotalBytes: null,
          }),
        }),
      );

      const seeded = yield* Effect.gen(function* () {
        const result = yield* seedAcceptedKeepWorkingStart();
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        return result;
      }).pipe(Effect.provide(makeHarness(turns, { databaseLayer, serverSettingsLayer })));

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* worker.drain();
        const projection = yield* projections.getThreadProjection(threadId);
        const run = projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id);
        const attempt = projection.attempts.find(
          (candidate) => candidate.id === seeded.acceptedRun.activeAttemptId,
        );
        const rootNode = projection.nodes.find(
          (candidate) => candidate.id === seeded.acceptedRun.rootNodeId,
        );
        assert.equal(observedRunningInOpenSession, 1);
        assert.equal(run?.status, "failed");
        assert.equal(attempt?.status, "failed");
        assert.equal(rootNode?.status, "failed");
        assert.equal(pilot.snapshot.running, 0);
        assert.equal(pilot.snapshot.parked, 0);
      }).pipe(
        Effect.provide(
          makeHarness(turns, {
            databaseLayer,
            serverSettingsLayer,
            onOpenSession: () =>
              Effect.sync(() => {
                observedRunningInOpenSession = pilot.snapshot.running;
              }).pipe(
                Effect.andThen(
                  settingsService
                    .updateSettings({
                      providerInstances: {
                        [TEST_MODEL_SELECTION.instanceId]: {
                          driver: TEST_PROVIDER_DRIVER,
                          enabled: false,
                        },
                      },
                    })
                    .pipe(Effect.orDie, Effect.asVoid),
                ),
              ),
          }).pipe(Layer.provide(hostResourcesLayer)),
        ),
      );

      assert.equal(turns.length, 0);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        ),
      ),
    );
  },
);

it.effect(
  "fails and terminalizes a restored Keep working run if Keep working is disabled during openSession",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);

      const seeded = yield* Effect.gen(function* () {
        const result = yield* seedAcceptedKeepWorkingStart();
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        return result;
      }).pipe(Effect.provide(makeHarness(turns, { databaseLayer })));

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* worker.drain();
        const projection = yield* projections.getThreadProjection(threadId);
        const run = projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id);
        const attempt = projection.attempts.find(
          (candidate) => candidate.id === seeded.acceptedRun.activeAttemptId,
        );
        const rootNode = projection.nodes.find(
          (candidate) => candidate.id === seeded.acceptedRun.rootNodeId,
        );
        assert.equal(run?.status, "failed");
        assert.equal(attempt?.status, "failed");
        assert.equal(rootNode?.status, "failed");
      }).pipe(
        Effect.provide(
          makeHarness(turns, {
            databaseLayer,
            onOpenSession: () =>
              sql`DELETE FROM ultra_keep_working WHERE thread_id = ${threadId}`.pipe(
                Effect.orDie,
                Effect.asVoid,
              ),
          }),
        ),
      );

      assert.equal(turns.length, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect(
  "does not launch a recovered Keep working resend when Keep working is disabled after recovery",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart();
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      yield* recovery.reconcile("startup");
      yield* seeded.control.set({ threadId, enabled: false });
      yield* worker.drain();

      assert.equal(turns.length, 0);
      assert.equal(
        (yield* projections.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === seeded.acceptedRun.id,
        )?.status,
        "failed",
      );
    }).pipe(Effect.provide(makeHarness(turns)));
  },
);

it.effect(
  "does not launch a recovered Keep working resend when Keep working generation changes after recovery",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart();
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;

      yield* recovery.reconcile("startup");
      yield* sql`UPDATE ultra_keep_working SET generation = 'rotated-after-recovery' WHERE thread_id = ${threadId}`;
      yield* worker.drain();

      assert.equal(turns.length, 0);
      assert.equal(
        (yield* projections.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === seeded.acceptedRun.id,
        )?.status,
        "failed",
      );
    }).pipe(Effect.provide(makeHarness(turns)));
  },
);

it.effect(
  "does not launch a recovered Keep working resend when the thread is snoozed after recovery",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart();
      const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;

      yield* recovery.reconcile("startup");
      const currentThread = (yield* projections.getThreadProjection(threadId)).thread;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:snooze-after-recovery"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: {
              ...currentThread,
              snoozedUntil: DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 3_600_000),
              updatedAt: now,
            },
          },
        ],
      });
      yield* worker.drain();

      assert.equal(turns.length, 0);
      assert.equal(
        (yield* projections.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.id === seeded.acceptedRun.id,
        )?.status,
        "failed",
      );
    }).pipe(Effect.provide(makeHarness(turns)));
  },
);

it.effect(
  "does not launch a recovered Keep working resend when continueThreadsAfterServerUpdate is disabled globally after recovery",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);

      const seeded = yield* Effect.gen(function* () {
        const result = yield* seedAcceptedKeepWorkingStart();
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        return result;
      }).pipe(Effect.provide(makeHarness(turns, { databaseLayer })));

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* worker.drain();
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.id === seeded.acceptedRun.id,
          )?.status,
          "failed",
        );
      }).pipe(
        Effect.provide(
          makeHarness(turns, {
            databaseLayer,
            continueThreadsAfterServerUpdate: false,
          }),
        ),
      );

      assert.equal(turns.length, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect(
  "does not launch a recovered Keep working resend when continueThreadsAfterServerUpdate is disabled for the project after recovery",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);

      const seeded = yield* Effect.gen(function* () {
        const result = yield* seedAcceptedKeepWorkingStart();
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        return result;
      }).pipe(Effect.provide(makeHarness(turns, { databaseLayer })));

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* worker.drain();
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).runs.find(
            (candidate) => candidate.id === seeded.acceptedRun.id,
          )?.status,
          "failed",
        );
      }).pipe(
        Effect.provide(
          makeHarness(turns, {
            databaseLayer,
            continueThreadsAfterServerUpdate: true,
            settings: {
              projectSettingsOverrides: {
                [seeded.projectId]: { continueThreadsAfterServerUpdate: false },
              },
            },
          }),
        ),
      );

      assert.equal(turns.length, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect(
  "preserves ordinary non-recovered Keep working starts without extra launch refusal",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const seeded = yield* seedAcceptedKeepWorkingStart();
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;

      // Without restart recovery, the original Keep working effect runs as an ordinary start.
      yield* worker.drain();

      assert.equal(turns.length, 1);
      assert.equal(turns[0]!.turn.runId, seeded.acceptedRun.id);
      assert.equal(turns[0]!.turn.message.messageId, seeded.acceptedMessage.id);
    }).pipe(Effect.provide(makeHarness(turns, { continueThreadsAfterServerUpdate: false })));
  },
);

it.effect(
  "fails and terminalizes a restored Keep working run and releases its Autopilot slot if runtimeMode is downgraded during openSession",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);
      const pilot = new Autopilot();
      let observedRunningInOpenSession = 0;
      let onOpenSessionHook: (() => Effect.Effect<void>) | undefined;
      const hostResourcesLayer = Layer.succeed(
        HostResources,
        HostResources.of({
          autopilot: pilot,
          pressure: Stream.never,
          readPressure: Effect.succeed(CALM_HOST_PRESSURE),
          read: Effect.succeed({
            sampledAt: Date.parse(at),
            cpuCount: 8,
            cpuUtilization: 0.2,
            totalMemoryBytes: 16 * 2 ** 30,
            availableMemoryBytes: 8 * 2 ** 30,
            diskFreeBytes: null,
            diskTotalBytes: null,
          }),
        }),
      );

      const seeded = yield* Effect.gen(function* () {
        const result = yield* seedAcceptedKeepWorkingStart();
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        return result;
      }).pipe(Effect.provide(makeHarness(turns, { databaseLayer })));

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        onOpenSessionHook = () =>
          Effect.sync(() => {
            observedRunningInOpenSession = pilot.snapshot.running;
          }).pipe(
            Effect.andThen(
              orchestrator
                .dispatch({
                  type: "thread.runtime-mode.set",
                  commandId: CommandId.make("command:downgrade-runtime-mode-during-open"),
                  threadId,
                  runtimeMode: "approval-required",
                })
                .pipe(Effect.orDie, Effect.asVoid),
            ),
          );
        yield* worker.drain();
        const projection = yield* projections.getThreadProjection(threadId);
        const run = projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id);
        const attempt = projection.attempts.find(
          (candidate) => candidate.id === seeded.acceptedRun.activeAttemptId,
        );
        const rootNode = projection.nodes.find(
          (candidate) => candidate.id === seeded.acceptedRun.rootNodeId,
        );
        assert.equal(observedRunningInOpenSession, 1);
        assert.equal(projection.thread.runtimeMode, "approval-required");
        assert.equal(run?.status, "failed");
        assert.equal(attempt?.status, "failed");
        assert.equal(rootNode?.status, "failed");
        assert.equal(pilot.snapshot.running, 0);
        assert.equal(pilot.snapshot.parked, 0);
      }).pipe(
        Effect.provide(
          makeHarness(turns, {
            databaseLayer,
            onOpenSession: () => onOpenSessionHook?.() ?? Effect.void,
          }).pipe(Layer.provide(hostResourcesLayer)),
        ),
      );

      assert.equal(turns.length, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect(
  "fails and terminalizes a restored Keep working run if worktreePath changes during openSession",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);
      let onOpenSessionHook: (() => Effect.Effect<void>) | undefined;

      const seeded = yield* Effect.gen(function* () {
        const result = yield* seedAcceptedKeepWorkingStart();
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        return result;
      }).pipe(Effect.provide(makeHarness(turns, { databaseLayer })));

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        onOpenSessionHook = () =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const currentThread = (yield* projections.getThreadProjection(threadId)).thread;
            yield* sink.write({
              events: [
                {
                  id: EventId.make("event:worktree-change-during-open"),
                  type: "thread.metadata-updated",
                  threadId,
                  occurredAt: now,
                  payload: {
                    ...currentThread,
                    worktreePath: `${process.cwd()}/other-worktree`,
                    updatedAt: now,
                  },
                },
              ],
            });
          }).pipe(Effect.orDie);
        yield* worker.drain();
        const projection = yield* projections.getThreadProjection(threadId);
        const run = projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id);
        const attempt = projection.attempts.find(
          (candidate) => candidate.id === seeded.acceptedRun.activeAttemptId,
        );
        const rootNode = projection.nodes.find(
          (candidate) => candidate.id === seeded.acceptedRun.rootNodeId,
        );
        assert.equal(run?.status, "failed");
        assert.equal(attempt?.status, "failed");
        assert.equal(rootNode?.status, "failed");
      }).pipe(
        Effect.provide(
          makeHarness(turns, {
            databaseLayer,
            onOpenSession: () => onOpenSessionHook?.() ?? Effect.void,
          }),
        ),
      );

      assert.equal(turns.length, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect(
  "fails and terminalizes a restored Keep working run if interactionMode changes during openSession",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);
      let onOpenSessionHook: (() => Effect.Effect<void>) | undefined;

      const seeded = yield* Effect.gen(function* () {
        const result = yield* seedAcceptedKeepWorkingStart();
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        return result;
      }).pipe(Effect.provide(makeHarness(turns, { databaseLayer })));

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        onOpenSessionHook = () =>
          orchestrator
            .dispatch({
              type: "thread.interaction-mode.set",
              commandId: CommandId.make("command:change-interaction-mode-during-open"),
              threadId,
              interactionMode: "plan",
            })
            .pipe(Effect.orDie, Effect.asVoid);
        yield* worker.drain();
        const projection = yield* projections.getThreadProjection(threadId);
        const run = projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id);
        const attempt = projection.attempts.find(
          (candidate) => candidate.id === seeded.acceptedRun.activeAttemptId,
        );
        const rootNode = projection.nodes.find(
          (candidate) => candidate.id === seeded.acceptedRun.rootNodeId,
        );
        assert.equal(projection.thread.interactionMode, "plan");
        assert.equal(run?.status, "failed");
        assert.equal(attempt?.status, "failed");
        assert.equal(rootNode?.status, "failed");
      }).pipe(
        Effect.provide(
          makeHarness(turns, {
            databaseLayer,
            onOpenSession: () => onOpenSessionHook?.() ?? Effect.void,
          }),
        ),
      );

      assert.equal(turns.length, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);

it.effect(
  "interrupts a restored Keep working run and releases its Autopilot slot on ordinary Stop during openSession",
  () => {
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const databaseLayer = Layer.succeed(SqlClient.SqlClient, sql);
      const pilot = new Autopilot();
      let observedRunningInOpenSession = 0;
      let onOpenSessionHook: (() => Effect.Effect<void>) | undefined;
      const hostResourcesLayer = Layer.succeed(
        HostResources,
        HostResources.of({
          autopilot: pilot,
          pressure: Stream.never,
          readPressure: Effect.succeed(CALM_HOST_PRESSURE),
          read: Effect.succeed({
            sampledAt: Date.parse(at),
            cpuCount: 8,
            cpuUtilization: 0.2,
            totalMemoryBytes: 16 * 2 ** 30,
            availableMemoryBytes: 8 * 2 ** 30,
            diskFreeBytes: null,
            diskTotalBytes: null,
          }),
        }),
      );

      const seeded = yield* Effect.gen(function* () {
        const result = yield* seedAcceptedKeepWorkingStart();
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        yield* recovery.reconcile("startup");
        return result;
      }).pipe(Effect.provide(makeHarness(turns, { databaseLayer })));

      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        onOpenSessionHook = () =>
          Effect.sync(() => {
            observedRunningInOpenSession = pilot.snapshot.running;
          }).pipe(
            Effect.andThen(
              orchestrator
                .dispatch({
                  type: "run.interrupt",
                  commandId: CommandId.make("command:stop-during-open"),
                  threadId,
                  runId: seeded.acceptedRun.id,
                  reason: "Stopped by user during openSession",
                })
                .pipe(Effect.orDie, Effect.asVoid),
            ),
          );
        yield* worker.drain();
        const projection = yield* projections.getThreadProjection(threadId);
        const run = projection.runs.find((candidate) => candidate.id === seeded.acceptedRun.id);
        const attempt = projection.attempts.find(
          (candidate) => candidate.id === seeded.acceptedRun.activeAttemptId,
        );
        const rootNode = projection.nodes.find(
          (candidate) => candidate.id === seeded.acceptedRun.rootNodeId,
        );
        assert.equal(observedRunningInOpenSession, 1);
        assert.equal(run?.status, "interrupted");
        assert.equal(attempt?.status, "interrupted");
        assert.equal(rootNode?.status, "interrupted");
        assert.equal(pilot.snapshot.running, 0);
        assert.equal(pilot.snapshot.parked, 0);
      }).pipe(
        Effect.provide(
          makeHarness(turns, {
            databaseLayer,
            onOpenSession: () => onOpenSessionHook?.() ?? Effect.void,
          }).pipe(Layer.provide(hostResourcesLayer)),
        ),
      );

      assert.equal(turns.length, 0);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  },
);
