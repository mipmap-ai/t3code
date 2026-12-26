import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ScheduledTaskError, UltraBot } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BotConversation from "./BotConversation.ts";

// Regression guard for Bot jobs that resume after background work. The wake below is produced by
// the real ProviderContinuationService, so a change to its sender fields fails here, not in prod.

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:bot-continuation");
const jobThreadId = ThreadId.make("thread:bot-job");
const chatThreadId = ThreadId.make("thread:bot-chat:watcher");

const bot = {
  id: "watcher",
  name: "Watcher",
  description: "",
  instructions: "Watch the build and report.",
  enabled: true,
  projectId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
} as const;

const idleAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("Bot continuation tests do not run provider sessions."),
};

const encodeBot = Schema.encodeEffect(Schema.fromJsonString(UltraBot));
const isTaskError = Schema.is(ScheduledTaskError);

// Sharing one database layer value lets the test seed the same in-memory SQLite the harness uses.
const database = SqlitePersistence.layerMemory;
const testLayer = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "bot-continuation" },
    ProviderAdapterRegistry.layerSingle(idleAdapter),
    { runEffectWorker: false, databaseLayer: database },
  ),
  database,
  NodeServices.layer,
);

const seedBot = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  for (const threadId of [jobThreadId, chatThreadId]) {
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId,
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
  const definition = yield* encodeBot(bot);
  yield* sql`INSERT INTO ultra_bots(id, definition) VALUES (${bot.id}, ${definition})`;
  yield* sql`INSERT INTO ultra_bot_chats(thread_id, bot_id, source)
    VALUES (${jobThreadId}, ${bot.id}, NULL), (${chatThreadId}, ${bot.id}, NULL)`;
  // Only the job thread has executed a job; the chat thread has only answered questions.
  yield* sql`INSERT INTO ultra_bot_runs(message_id, bot_id, thread_id, run_id, assignment, requested_at, mode, private_context)
    VALUES ('bot-message:job', ${bot.id}, ${jobThreadId}, 'run:job', 'Check the build',
            '2026-12-19T00:00:00.000Z', 'new_thread', 'Watch the build and report.')`;
});

/** Records the Bot job's run as running, so later messages may steer into it. */
const startRunningJob = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const runId = RunId.make("run:job");
  const rootNodeId = NodeId.make("node:job-root");
  const providerThreadId = ProviderThreadId.make("provider-thread:bot-job");
  yield* sink.write({
    events: [
      {
        id: EventId.make("evt:job-provider-thread"),
        type: "provider-thread.updated",
        threadId: jobThreadId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId: instanceId,
          providerSessionId: null,
          appThreadId: jobThreadId,
          ownerNodeId: rootNodeId,
          nativeThreadRef: null,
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
        id: EventId.make("evt:job-run"),
        type: "run.created",
        threadId: jobThreadId,
        runId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId: jobThreadId,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("bot-message:job"),
          rootNodeId,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ],
  });
  return runId;
});

const awaitMessage = (threadId: ThreadId, messageId?: MessageId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event: OrchestrationV2DomainEvent) =>
          event.type === "message.updated" &&
          event.threadId === threadId &&
          (messageId === undefined || event.payload.id === messageId),
      ),
      Stream.take(1),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
  });

/** Offers a background-task wake exactly as a provider adapter does and returns its turn inputs. */
const wakeFromBackgroundTask = (threadId: ThreadId, delivery?: "message_text") =>
  Effect.gen(function* () {
    const committed = yield* awaitMessage(threadId);
    const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    yield* requests.offer({
      threadId,
      providerThreadId: ProviderThreadId.make(`provider-thread:${threadId}`),
      driver,
      detail: null,
      ...(delivery && { delivery }),
    });
    yield* Fiber.join(committed);
    return yield* turnInputs(threadId);
  });

const turnInputs = (threadId: ThreadId, messageId?: MessageId) =>
  Effect.gen(function* () {
    const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId);
    const message =
      messageId === undefined
        ? projection.messages.at(-1)
        : projection.messages.find((candidate) => candidate.id === messageId);
    assert.isDefined(message);
    const run = projection.runs.find((candidate) => candidate.id === message.runId);
    assert.isDefined(run);
    return { thread: projection.thread, run, message };
  });

/** A steer either joins the live run or is parked to join it once its provider turn starts. */
const steersInto = (run: OrchestrationV2Run, target: RunId) =>
  run.id === target || run.steerWhenReadyRunId === target;

const rejection = (exit: Exit.Exit<unknown, unknown>) =>
  Exit.isFailure(exit)
    ? exit.cause.reasons.flatMap((reason) =>
        reason._tag === "Fail" && isTaskError(reason.error) ? [reason.error.message] : [],
      )
    : [];

describe("BotConversation background continuations", () => {
  it.effect("lets ProviderContinuationService wakes resume a Bot job", () =>
    Effect.gen(function* () {
      yield* seedBot;
      const conversation = yield* BotConversation.make;

      for (const delivery of [undefined, "message_text"] as const) {
        const { thread, run, message } = yield* wakeFromBackgroundTask(jobThreadId, delivery);
        assert.equal(message.notification?.summary, "Background activity updated");
        assert.isTrue(BotConversation.isBotJobContinuation(message), String(delivery));
        const exit = yield* Effect.exit(conversation.resolveBotTurn(thread, run, message));
        assert.deepEqual(rejection(exit), [], String(delivery));
        // undefined means "run the turn normally": the job's agent gets the wake, not Bot chat.
        assert.deepEqual(exit, Exit.succeed(undefined), String(delivery));
      }
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("keeps background wakes out of a Bot chat that never ran a job", () =>
    Effect.gen(function* () {
      yield* seedBot;
      const conversation = yield* BotConversation.make;
      const { thread, run, message } = yield* wakeFromBackgroundTask(chatThreadId);
      const exit = yield* Effect.exit(conversation.resolveBotTurn(thread, run, message));
      assert.deepEqual(rejection(exit), ["Bot chat accepts direct text messages only."]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("steers only the job's own wake into a running Bot job", () =>
    Effect.gen(function* () {
      yield* seedBot;
      const conversation = yield* BotConversation.make;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const jobRunId = yield* startRunningJob;

      const send = (
        id: string,
        sender: Pick<
          OrchestrationV2ConversationMessage,
          "createdBy" | "creationSource" | "senderThreadId"
        >,
      ) =>
        Effect.gen(function* () {
          const messageId = MessageId.make(`message:${id}`);
          const committed = yield* awaitMessage(jobThreadId, messageId);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`dispatch:${id}`),
            threadId: jobThreadId,
            messageId,
            text: "Background task finished.",
            attachments: [],
            dispatchMode: { type: "steer_active", targetRunId: jobRunId },
            ...sender,
          });
          yield* Fiber.join(committed);
          return yield* turnInputs(jobThreadId, messageId);
        });

      // Authorized MCP follow-ups on active Bot jobs queue as their own turn instead of steering.
      const outside = yield* send("outside-agent", {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:outside-agent"),
      });
      assert.isFalse(BotConversation.isBotJobContinuation(outside.message));
      assert.isFalse(
        steersInto(outside.run, jobRunId),
        "an outside steer must queue as its own turn",
      );
      const mcpExit = yield* Effect.exit(
        conversation.resolveBotTurn(outside.thread, outside.run, outside.message),
      );
      assert.deepEqual(mcpExit, Exit.succeed(undefined));

      // Non-MCP outside agent messages neither steer into the job nor pass Bot turn resolution.
      const unpermitted = yield* send("outside-server-agent", {
        createdBy: "agent",
        creationSource: "server",
        senderThreadId: ThreadId.make("thread:outside-agent"),
      });
      assert.isFalse(BotConversation.isBotJobContinuation(unpermitted.message));
      assert.isFalse(steersInto(unpermitted.run, jobRunId));
      const exit = yield* Effect.exit(
        conversation.resolveBotTurn(unpermitted.thread, unpermitted.run, unpermitted.message),
      );
      assert.deepEqual(rejection(exit), ["Bot chat accepts direct text messages only."]);

      // The job's own background wake still reaches its live agent.
      const own = yield* send("own-continuation", {
        createdBy: "agent",
        creationSource: "provider",
      });
      assert.isTrue(steersInto(own.run, jobRunId));
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});
