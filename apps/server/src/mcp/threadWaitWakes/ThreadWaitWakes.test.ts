import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpThreadWaitResult } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import { descriptorOf, layerLinkingEnvironment } from "../../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type * as McpInvocationContext from "../McpInvocationContext.ts";
import * as ThreadWaitWakes from "./ThreadWaitWakes.ts";
import * as ThreadWaitWakeStore from "./ThreadWaitWakeStore.ts";

// A linked environment is covered end to end in peer/RemoteDelegation.test.ts.

const here = descriptorOf("environment-here", "Here");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const caller = ThreadId.make("thread:caller");
const target = ThreadId.make("thread:target");
const later = ThreadId.make("thread:later");
const providerThreadOf = (threadId: ThreadId) => ProviderThreadId.make(`provider:${threadId}`);
const runOf = (threadId: ThreadId) => RunId.make(`run:${threadId}`);

const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: here.environmentId,
  requestNamespace: "provider-session:caller",
  thread: {
    threadId: caller,
    providerSessionId: "provider-session:caller",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
};

const timedOutOn = (threadId: ThreadId): OrchestratorMcpThreadWaitResult => ({
  threadId,
  runId: runOf(threadId),
  status: "running",
  timedOut: true,
});
const timedOut = timedOutOn(target);
const timedOutWithWake = {
  ...timedOut,
  next: "This thread is woken once when the run ends or needs an answer. Do not wait on it again or poll it. Continue other work, and end your turn when none is left.",
};

const endedText = (threadId: ThreadId, status: string) =>
  `Thread "Title of ${threadId}" ${threadId}, which you waited for, ended: run ${runOf(threadId)} is ${status}. Read it with t3_thread_read, threadId ${threadId}.`;

const makeServer = (database: Context.Context<SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
      { name: "thread-wait-wakes" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: layerDatabase,
        runEffectWorker: false,
        continuationRequests: Layer.succeed(
          ProviderContinuationRequests.ProviderContinuationRequests,
          { offer: () => Effect.void, take: Effect.never },
        ),
      },
    );
    const context = yield* ThreadWaitWakes.layer.pipe(
      Layer.provideMerge(ThreadWaitWakeStore.layer),
      Layer.provide(PeerForwarding.layer),
      Layer.provideMerge(
        ThreadManagement.layer.pipe(
          Layer.provideMerge(CommandReceiptStore.layer),
          Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
        ),
      ),
      Layer.provide(layerLinkingEnvironment(here, undefined, layerDatabase)),
      Layer.provide(layerDatabase),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.fresh,
      Layer.build,
    );
    const orchestrator = Context.get(context, Orchestrator.OrchestratorV2);
    const sink = Context.get(context, EventSink.EventSinkV2);

    const runUpdated = Effect.fnUntraced(function* (
      threadId: ThreadId,
      status: OrchestrationV2Run["status"],
    ) {
      const now = yield* DateTime.now;
      const run: OrchestrationV2Run = {
        id: runOf(threadId),
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        providerThreadId: providerThreadOf(threadId),
        userMessageId: MessageId.make(`message:seed:${threadId}`),
        rootNodeId: NodeId.make(`node:${threadId}`),
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: status === "running" ? null : now,
        checkpointId: null,
        contextHandoffId: null,
      };
      yield* sink.write({
        events: [
          {
            id: EventId.make(`event:provider-thread:${threadId}:${status}`),
            type: "provider-thread.updated",
            threadId,
            driver,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: {
              id: providerThreadOf(threadId),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: null,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`event:${threadId}:${status}`),
            type: "run.updated",
            threadId,
            runId: run.id,
            providerInstanceId: instanceId,
            occurredAt: now,
            payload: run,
          },
        ],
      });
    });

    return {
      sql: Context.get(database, SqlClient.SqlClient),
      orchestrator,
      sink,
      runUpdated,
      threads: Context.get(context, ThreadManagement.ThreadManagementService),
      store: Context.get(context, ThreadWaitWakeStore.ThreadWaitWakeStore),
      wakes: Context.get(context, ThreadWaitWakes.ThreadWaitWakes),
      seed: Effect.forEach([caller, target, later], (threadId) =>
        orchestrator
          .dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:create:${threadId}`),
            threadId,
            projectId: ProjectId.make("project:here"),
            title: `Title of ${threadId}`,
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          })
          .pipe(Effect.andThen(runUpdated(threadId, "running"))),
      ),
      /** The next message the caller gets after the ones already seen. */
      wakeMessage: (skip = 0) =>
        orchestrator
          .streamStoredEventsFrom({
            threadId: caller,
            afterSequence: 0,
            eventType: "message.updated",
          })
          .pipe(
            Stream.drop(skip),
            Stream.runHead,
            Effect.map((stored) => {
              const event = Option.getOrThrow(stored).event;
              if (event.type !== "message.updated") throw new Error("Not a message");
              return event.payload;
            }),
          ),
      messages: orchestrator
        .getThreadProjection(caller)
        .pipe(Effect.map((projection) => projection.messages)),
      /** The caller's turns after its seeded one. */
      newTurns: orchestrator
        .getThreadProjection(caller)
        .pipe(
          Effect.map(({ runs }) =>
            runs
              .filter((run) => run.id !== runOf(caller))
              .map(({ status, userMessageId }) => ({ status, userMessageId })),
          ),
        ),
    };
  });

type Server = Effect.Success<ReturnType<typeof makeServer>>;

const withServer = <A, E, R>(body: (server: Server) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const server = yield* makeServer(database);
      yield* server.seed;
      return yield* body(server);
    }),
  ).pipe(Effect.provide(NodeServices.layer));

const wait = (server: Server, threadId = target) =>
  server.wakes.afterWait(scope, { threadId }, null, timedOutOn(threadId));

const askQuestion = (server: Server, id: string) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* server.sink.write({
      events: [
        {
          id: EventId.make(`event:${id}`),
          type: "runtime-request.updated",
          threadId: target,
          runId: runOf(target),
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make(id),
            nodeId: NodeId.make("node:target"),
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: ProviderSessionId.make("session:target"),
            },
            createdAt: now,
            resolvedAt: null,
          },
        },
      ],
    });
  });

it.effect.each(["completed", "failed", "interrupted"] as const)(
  "waits that timed out wake the caller once when the run is %s",
  (status) =>
    withServer((server) =>
      Effect.gen(function* () {
        expect(yield* wait(server)).toEqual(timedOutWithWake);
        expect(yield* wait(server)).toEqual(timedOutWithWake);
        expect(yield* server.store.list).toHaveLength(1);

        yield* server.runUpdated(caller, "completed");
        yield* server.runUpdated(target, status);
        const message = yield* server.wakeMessage();
        expect(message.text).toBe(endedText(target, status));
        expect(yield* server.newTurns).toEqual([{ status: "starting", userMessageId: message.id }]);
        expect(message.notification?.outcome).toBe(status === "interrupted" ? "cancelled" : status);
      }),
    ),
);

it.effect("a run that ended before its wake was recorded wakes the caller at once", () =>
  withServer((server) =>
    Effect.gen(function* () {
      yield* server.runUpdated(target, "completed");
      expect(yield* wait(server)).toEqual(timedOutWithWake);
      const message = yield* server.wakeMessage();
      expect(message.text).toBe(endedText(target, "completed"));
      // It waits behind the turn that asked, and starts the next one once that ends.
      expect(yield* server.newTurns).toEqual([{ status: "queued", userMessageId: message.id }]);
      yield* server.runUpdated(caller, "completed");
      yield* server.orchestrator.resumeQueuedRuns;
      expect(yield* server.newTurns).toEqual([{ status: "starting", userMessageId: message.id }]);
    }),
  ),
);

it.effect("a question wakes the caller, and waiting again wakes it only for what comes next", () =>
  withServer((server) =>
    Effect.gen(function* () {
      yield* wait(server);
      yield* askQuestion(server, "request:one");
      expect((yield* server.wakeMessage()).text).toBe(
        `Thread "Title of ${target}" ${target}, which you waited for, cannot continue until a question or approval is answered. Read it with t3_thread_read, and its questions with t3_pending_request action list, threadId ${target}. Only the user can answer an approval. If nothing is pending, it was answered. To be woken when run ${runOf(target)} ends, call t3_thread_wait again.`,
      );

      yield* wait(server);
      yield* server.runUpdated(target, "completed");
      expect((yield* server.wakeMessage(1)).text).toBe(endedText(target, "completed"));
    }),
  ),
);

it.effect("a finished wait takes back the wake that would repeat it", () =>
  withServer((server) =>
    Effect.gen(function* () {
      const read = server.wakes.afterWait(scope, { threadId: target }, null, {
        ...timedOut,
        status: "completed",
        timedOut: false,
      });
      yield* wait(server);
      yield* read;
      expect(yield* server.store.list).toEqual([]);

      // One already queued behind the caller's turn goes too.
      yield* wait(server);
      yield* server.runUpdated(target, "completed");
      const message = yield* server.wakeMessage();
      yield* read;
      const { runs } = yield* server.orchestrator.getThreadProjection(caller);
      expect(runs.find((run) => run.userMessageId === message.id)?.status).toBe("cancelled");
    }),
  ),
);

it.effect("stopping the caller drops its wake but not one it asks for afterwards", () =>
  withServer((server) =>
    Effect.gen(function* () {
      yield* wait(server);
      yield* server.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop"),
        threadId: caller,
      });
      yield* TestClock.adjust("1 second");
      yield* wait(server, later);
      yield* server.runUpdated(target, "completed");
      yield* server.runUpdated(later, "completed");
      expect((yield* server.wakeMessage()).text).toBe(endedText(later, "completed"));
      expect(yield* server.messages).toHaveLength(1);
    }),
  ),
);

it.effect("a wake left open by a restart is followed by the next server", () =>
  Effect.gen(function* () {
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeServer(database);
        yield* before.seed;
        yield* wait(before);
      }),
    );
    const after = yield* makeServer(database);
    yield* after.runUpdated(caller, "completed");
    yield* after.runUpdated(target, "completed");
    yield* after.wakes.start();
    const message = yield* after.wakeMessage();
    expect(message.text).toBe(endedText(target, "completed"));
    expect(yield* after.newTurns).toEqual([{ status: "starting", userMessageId: message.id }]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("only a thread here whose turn may end without its answer gets a wake", () =>
  withServer((server) =>
    Effect.gen(function* () {
      const delegated = ThreadId.make("thread:delegated");
      const link = { sessionId: "session:linked", label: "Linked", access: "full-access" as const };
      yield* server.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:delegated"),
        threadId: delegated,
        projectId: ProjectId.make("project:here"),
        title: "Delegated from there",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        linkOrigin: link,
        delegatedFrom: {
          environmentId: EnvironmentId.make("environment-there"),
          threadId: ThreadId.make("thread:parent"),
          title: "Parent",
        },
      });
      yield* server.runUpdated(delegated, "running");
      yield* server.sql`
        INSERT INTO ultra_bot_runs (
          message_id, bot_id, thread_id, run_id, assignment, requested_at, mode, invoker_status
        ) VALUES (
          'message:bot', 'bot', ${later}, ${runOf(later)}, '', '2026-12-25', 'chat', 'pending'
        )
      `;
      const asThread = (threadId: ThreadId) => ({
        ...scope,
        thread: { ...scope.thread!, threadId },
      });
      for (const other of [
        { ...scope, thread: undefined },
        { ...scope, client: link },
        asThread(delegated),
        asThread(later),
      ]) {
        const result = yield* server.wakes.afterWait(other, { threadId: target }, null, timedOut);
        expect(result).toEqual(timedOut);
      }
      expect(yield* server.store.list).toEqual([]);
    }),
  ),
);
