import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ScheduledTaskError,
  ThreadId,
  TurnItemId,
  UltraBot,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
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
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { makeRun, runEvent, turnItemUpdatedEvent } from "../../testkit/PersistenceFixtures.ts";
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

const fallback = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5-5" };
const fallbackAdapter = {
  ...idleAdapter,
  instanceId: fallback.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
};
const onlyFallbackAvailable = Layer.effect(
  ProviderRegistry.ProviderRegistry,
  Effect.map(ProviderRegistry.ProviderRegistry, (registry) =>
    ProviderRegistry.ProviderRegistry.of({
      ...registry,
      getProviders: Effect.succeed([
        {
          instanceId: fallback.instanceId,
          driver: fallbackAdapter.driver,
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-06-20T00:00:00.000Z",
          models: [{ slug: fallback.model, name: "Model", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
        },
      ]),
    }),
  ),
).pipe(Layer.provide(ProviderRegistry.layerEmpty));

const encodeBot = Schema.encodeEffect(Schema.fromJsonString(UltraBot));
const isTaskError = Schema.is(ScheduledTaskError);

// Sharing one database layer value lets the test seed the same in-memory SQLite the harness uses.
const database = SqlitePersistence.layerMemory;
const testLayer = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "bot-continuation" },
    ProviderAdapterRegistry.layerFromAdapters([idleAdapter, fallbackAdapter]),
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

/** A running job may receive steers. A completed one can be continued by Keep working. */
const seedJobRun = Effect.fn(function* (status: "running" | "completed") {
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
          status,
          requestedAt: now,
          startedAt: now,
          completedAt: status === "completed" ? now : null,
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
  it.effect.each(["accepted", "stopped", "settled", "changed"] as const)(
    "guards a Bot finish dispatch through the Orchestrator (%s)",
    (scenario) =>
      Effect.gen(function* () {
        yield* seedBot;
        const sql = yield* SqlClient.SqlClient;
        const saved = { ...bot, mcpTool: { enabled: true } };
        yield* sql`UPDATE ultra_bots SET definition=${yield* encodeBot(saved)}`;
        yield* sql`UPDATE ultra_bot_runs SET invoker_status='pending',invoker_thread_id='thread:caller',config_revision=2`;
        const after = yield* seedJobRun("completed");
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        if (scenario === "settled")
          yield* orchestrator.dispatch({
            type: "thread.settle",
            threadId: jobThreadId,
            commandId: CommandId.make("settle"),
          });
        if (scenario === "stopped") {
          const now = yield* DateTime.now;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              turnItemUpdatedEvent("stop-job", {
                id: TurnItemId.make("stop-job"),
                threadId: jobThreadId,
                runId: after,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: "Interrupt",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "run_interrupt_request",
                message: "Stopped",
              }),
            ],
          });
        }
        const sequence = yield* EventSink.keepWorkingReviewSequence(sql, jobThreadId);
        if (scenario === "changed")
          yield* sql`UPDATE ultra_bots SET definition=${yield* encodeBot({ ...saved, instructions: "Edited" })}`;
        const key = "bot-finish:bot-message:job";
        const messageId = MessageId.make(key);
        const attempt = orchestrator.dispatch({
          type: "message.dispatch",
          threadId: jobThreadId,
          commandId: CommandId.make(key),
          messageId,
          modelSelection,
          botFinish: { after, sequence, botId: bot.id },
          createdBy: "agent",
          creationSource: "server",
          text: "Finish the build check.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        if (scenario !== "accepted") {
          const refused = yield* Effect.flip(attempt);
          assert.equal(
            refused._tag,
            scenario === "changed"
              ? "OrchestratorCommandPreviouslyRejectedError"
              : "OrchestratorDispatchError",
          );
          assert.lengthOf((yield* orchestrator.getThreadProjection(jobThreadId)).runs, 1);
          return;
        }
        yield* attempt;
        const { thread, run, message } = yield* turnInputs(jobThreadId, messageId);
        assert.equal(run.ordinal, 2);
        assert.deepEqual(run.modelSelection, modelSelection);
        const conversation = yield* BotConversation.make;
        assert.deepEqual(yield* conversation.resolveBotTurn(thread, run, message), {
          kind: "job",
          instructions: BotConversation.formatBotWakeText(saved, ""),
        });
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect.each(["fresh", "revoked", "steered queue"] as const)(
    "checks the saved Bot identity on a Keep working fallback session (%s)",
    (scenario) =>
      Effect.gen(function* () {
        yield* seedBot;
        const source = yield* seedJobRun("completed");
        if (scenario === "steered queue") {
          // The queued message was steered into the earlier run before it finished.
          const now = yield* DateTime.now;
          const cancelled = makeRun(jobThreadId, RunId.make("run:steered"), now, {
            ordinal: 2,
            startedAt: null,
            completedAt: now,
            status: "cancelled",
          });
          yield* (yield* EventSink.EventSinkV2).write({
            events: [runEvent("event:steered", "run.created", cancelled, now)],
          });
        }
        const sql = yield* SqlClient.SqlClient;
        const saved = { ...bot, skills: ["build-check"], fallbackModelSelection: fallback };
        const definition = yield* encodeBot(saved);
        yield* sql`UPDATE ultra_bots SET definition=${definition} WHERE id=${bot.id}`;
        yield* sql`UPDATE ultra_bot_runs SET private_context='private job context' WHERE thread_id=${jobThreadId}`;
        yield* sql`UPDATE ultra_bot_chats SET source='private source' WHERE thread_id=${jobThreadId}`;
        yield* sql`INSERT INTO ultra_keep_working (thread_id, generation, run_id, status, detail, attempts, last_action, repeats)
          VALUES (${jobThreadId}, 'test', ${source}, 'queued', '', 0, '', 0)`;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const key = "keep-working:test:" + source;
        const messageId = MessageId.make(key);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(key),
          messageId,
          threadId: jobThreadId,
          keepWorkingAfterRunId: source,
          keepWorkingGeneration: "test",
          keepWorkingReviewSequence: yield* EventSink.keepWorkingReviewSequence(sql, jobThreadId),
          createdBy: "agent",
          creationSource: "server",
          text: "Continue checking the build.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const { thread, run, message } = yield* turnInputs(jobThreadId, messageId);
        assert.equal(run.ordinal, scenario === "steered queue" ? 3 : 2);
        assert.deepEqual(run.modelSelection, fallback);
        assert.equal(run.providerInstanceId, fallback.instanceId);
        assert.isNotNull(run.providerThreadId);
        assert.notEqual(run.providerThreadId, "provider-thread:bot-job");
        const conversation = yield* BotConversation.make;
        const resolve = () => conversation.resolveBotTurn(thread, run, message);
        if (scenario === "revoked") {
          // A saved fallback is no longer an authorized recipient if it was removed after dispatch.
          yield* sql`UPDATE ultra_bots SET definition=${yield* encodeBot(bot)} WHERE id=${bot.id}`;
          assert.isTrue(isTaskError(yield* Effect.flip(resolve())));
          return;
        }
        assert.isUndefined(
          yield* conversation.resolveBotTurn(thread, run, {
            ...message,
            creationSource: "provider",
          }),
        );
        assert.isUndefined(
          yield* conversation.resolveBotTurn(thread, run, { ...message, creationSource: "mcp" }),
        );
        const turn = yield* resolve();
        assert.deepEqual(turn, {
          kind: "job",
          instructions: BotConversation.formatBotWakeText(saved, ""),
        });
        assert.lengthOf(yield* sql`SELECT 1 FROM ultra_bot_runs`, 1);
        if (scenario === "steered queue") {
          // A visible intervening completion invalidates that same source key.
          yield* sql`UPDATE orchestration_v2_projection_runs SET status='completed'
            WHERE thread_id=${jobThreadId} AND ordinal=2`;
          assert.isTrue(isTaskError(yield* Effect.flip(resolve())));
          return;
        }
        yield* sql`UPDATE ultra_keep_working SET generation='replacement' WHERE thread_id=${jobThreadId}`;
        assert.isTrue(isTaskError(yield* Effect.flip(resolve())));
        yield* sql`UPDATE ultra_keep_working SET generation='test' WHERE thread_id=${jobThreadId}`;
        yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
          VALUES('turn-1', ${jobThreadId}, ${run.providerThreadId}, 'node-earlier', 1, 'completed', '{}')`;
        assert.isUndefined(yield* resolve());
      }).pipe(Effect.provide(testLayer.pipe(Layer.provide(onlyFallbackAvailable))), Effect.scoped),
  );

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

  it.effect("delivers the answer to a Bot's question in a thread that has run it", () =>
    Effect.gen(function* () {
      yield* seedBot;
      const conversation = yield* BotConversation.make;
      const orchestrator = yield* Orchestrator.OrchestratorV2;

      // The shape the server dispatches when a question outlived its turn.
      const answer = (threadId: ThreadId) =>
        Effect.gen(function* () {
          const messageId = MessageId.make(`async-answer:${threadId}`);
          const committed = yield* awaitMessage(threadId, messageId);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`answer:${threadId}`),
            threadId,
            messageId,
            text: "May I continue?\nYes",
            attachments: [],
            createdBy: "user",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
          });
          yield* Fiber.join(committed);
          return yield* turnInputs(threadId, messageId);
        });

      const job = yield* answer(jobThreadId);
      const turn = yield* conversation.resolveBotTurn(job.thread, job.run, job.message);
      assert.equal(turn?.kind, "job");

      // A Bot chat that never ran the Bot cannot have been asked anything by it.
      const chat = yield* answer(chatThreadId);
      const exit = yield* Effect.exit(
        conversation.resolveBotTurn(chat.thread, chat.run, chat.message),
      );
      assert.deepEqual(rejection(exit), ["Bot chat accepts direct text messages only."]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("steers only the job's own wake into a running Bot job", () =>
    Effect.gen(function* () {
      yield* seedBot;
      const conversation = yield* BotConversation.make;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const jobRunId = yield* seedJobRun("running");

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
