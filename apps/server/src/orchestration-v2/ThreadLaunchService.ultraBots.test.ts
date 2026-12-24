import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  OrchestrationV2ThreadProjectionJson,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { isBotJobContinuation } from "../bots/BotConversation.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

const projectId = ProjectId.make("project:launch-test");
const encodeThreadProjection = Schema.encodeEffect(OrchestrationV2ThreadProjectionJson);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};
const claudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  ...codexAdapter,
  instanceId: claudeModelSelection.instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
};

const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const overrideService = <Id, S extends object>(
  tag: Context.Service<Id, S>,
  overrides: Partial<S>,
) =>
  Layer.effect(
    tag,
    Effect.map(tag, (real) => tag.of({ ...real, ...overrides })),
  );

/** Real launch, orchestration and scheduling over one in-memory database. */
const makeBotLayer = (options: {
  readonly adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  /** Runs queued turns through the adapters instead of leaving them pending. */
  readonly runEffectWorker?: boolean;
}) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-bot-launch-test-",
    name: "bot-launch",
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters(options.adapters),
    runEffectWorker: options.runEffectWorker === true,
  });
  const layerProject = Layer.mergeAll(
    overrideService(ProjectService.ProjectService, {
      getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
    }),
    overrideService(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
      runForThread: () => Effect.succeed({ status: "no-script" }),
    }),
    overrideService(TextGeneration.TextGeneration, {
      generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
      generateBranchName: () => Effect.succeed({ branch: "generated-branch" }),
    }),
    overrideService(TaskFolders.TaskFolders, { plan: () => Effect.succeed(null) }),
    overrideService(ManagedProjectFolders.ManagedProjectFolders, {
      isScratchProject: () => Effect.succeed(false),
      folderForThread: () => Effect.succeedNone,
      namedProjectsRoot: "/projects",
    }),
  ).pipe(Layer.provideMerge(layerBase));
  return Layer.fresh(ScheduledTasks.layer).pipe(
    Layer.provideMerge(Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(layerProject))),
  );
};

it.effect("a shared Bot thread uses the edited provider and approval mode on its next wake", () => {
  const layer = makeBotLayer({ adapters: [codexAdapter, claudeAdapter] });
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const bot = {
      id: "fixture",
      name: "Fixture",
      description: "",
      instructions: "Review fixtures.",
      enabled: true,
      projectId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      threadMode: "continue",
      scheduling: "disabled",
      limitMinutes: null,
    } as const;
    yield* tasks.botCommand({ type: "save", create: true, bot });
    const first = yield* tasks.botCommand({ type: "run", id: bot.id, assignment: "One" });
    assert.isDefined(first.threadId);
    yield* tasks.botCommand({
      type: "save",
      create: false,
      bot: {
        ...bot,
        runtimeMode: "approval-required",
        modelSelection: claudeModelSelection,
        threadMode: "fresh_session",
      },
    });
    const second = yield* tasks.botCommand({ type: "run", id: bot.id, assignment: "Two" });
    assert.equal(first.threadId, second.threadId);
    const { runs } = yield* tasks.botCommand({ type: "history", id: bot.id, offset: 0 });
    assert.lengthOf(runs, 2);
    const actual = yield* threads.getThreadProjection(runs[0]!.threadId);
    assert.equal(actual.thread.runtimeMode, "approval-required");
    const latest = actual.runs.find((run) => run.id === runs[0]?.runId);
    assert.deepEqual(latest?.modelSelection, claudeModelSelection);
    assert.equal(latest?.status, runs[0]?.status);
    assert.equal(actual.messages.find((message) => message.id === runs[0]?.messageId)?.text, "Two");

    const sql = yield* SqlClient.SqlClient;
    const [snapshot] = yield* sql<{ private_context: string }>`
      SELECT private_context FROM ultra_bot_runs WHERE message_id=${runs[0]!.messageId}
    `;
    assert.equal(snapshot?.private_context, "Review fixtures.");
    const question = "Give me a report from your last run.\n\nWhat did you skip?";
    const { threadId: chat } = yield* tasks.botCommand({
      type: "message",
      id: bot.id,
      text: question,
      source: {
        title: "Source thread",
        id: "source",
        environmentId: EnvironmentId.make("source-host"),
      },
    });
    assert.isDefined(chat);
    assert.notEqual(chat, first.threadId);
    const chatProjection = yield* threads.getThreadProjection(chat);
    assert.deepEqual(
      chatProjection.messages.map((message) => message.text),
      [question],
    );
    assert.notInclude(JSON.stringify(chatProjection), bot.instructions);
    assert.notInclude(JSON.stringify(chatProjection), "source-host");
    const afterChat = yield* tasks.botCommand({ type: "history", id: bot.id, offset: 0 });
    assert.deepEqual(
      afterChat.runs.map((entry) => entry.assignment),
      [question, "Two", "One"],
    );
    const direct = yield* tasks.botCommand({
      type: "message",
      id: bot.id,
      text: "Run Fixture now",
    });
    assert.notInclude([first.threadId, chat], direct.threadId);
    // A direct message never takes over the thread that scheduled runs continue in.
    const [binding] = yield* sql<{ thread_id: string }>`
      SELECT thread_id FROM ultra_bots WHERE id=${bot.id}`;
    assert.equal(binding?.thread_id, first.threadId);
    yield* sql`CREATE TRIGGER reject_receipt BEFORE UPDATE OF run_id ON ultra_bot_runs
      BEGIN SELECT RAISE(ABORT,'receipt failed'); END`;
    yield* tasks.botCommand({
      type: "save",
      create: false,
      bot: { ...bot, threadMode: "new_thread" },
    });
    yield* Effect.flip(tasks.botCommand({ type: "run", id: bot.id, assignment: "Three" }));
    const history = yield* tasks.botCommand({ type: "history", id: bot.id, offset: 0 });
    const recovered = history.runs.find((run) => run.assignment === "Three");
    assert.isDefined(recovered);
    assert.notEqual(recovered.threadId, first.threadId);
    yield* Effect.flip(tasks.botAuthority(recovered.threadId));
    const projection = yield* threads.getThreadProjection(recovered.threadId);
    assert.equal(projection.runs[0]?.id, recovered.runId);
  }).pipe(Effect.provide(layer));
});

it.effect("a Bot message resent after a lost reply is delivered once", () => {
  const layer = makeBotLayer({ adapters: [codexAdapter] });
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sql = yield* SqlClient.SqlClient;
    const bot = {
      id: "fixture",
      name: "Fixture",
      description: "",
      instructions: "Review fixtures.",
      enabled: true,
      projectId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      threadMode: "new_thread",
      scheduling: "disabled",
      limitMinutes: null,
    } as const;
    yield* tasks.botCommand({ type: "save", create: true, bot });
    const send = (
      requestId: string,
      text: string,
      sender = "session-a",
      sourceId?: string,
      service = tasks,
    ) =>
      service.botCommand(
        {
          type: "message",
          id: bot.id,
          text,
          requestId,
          ...(sourceId
            ? { source: { id: sourceId, environmentId: EnvironmentId.make("host"), title: "T" } }
            : {}),
        },
        { sender },
      );
    const texts = (threadId: ThreadId | undefined) =>
      threads
        .getThreadProjection(threadId!)
        .pipe(Effect.map(({ messages }) => messages.map((message) => message.text)));

    const first = yield* send("request-1", "Hello");
    assert.isDefined(first.threadId);
    // The reply was lost, so the sender sends the same request again.
    const resent = yield* send("request-1", "Hello");
    assert.equal(resent.threadId, first.threadId);
    assert.deepEqual(yield* texts(first.threadId), ["Hello"]);

    const [left, right] = yield* Effect.all([send("request-2", "Hi"), send("request-2", "Hi")], {
      concurrency: "unbounded",
    });
    assert.equal(left.threadId, right.threadId);
    assert.deepEqual(yield* texts(left.threadId), ["Hi"]);

    // An intentional second send, or the same id from another session, is a new message.
    assert.notEqual((yield* send("request-3", "Hello")).threadId, first.threadId);
    assert.notEqual((yield* send("request-1", "Hello", "session-b")).threadId, first.threadId);
    const reused = yield* Effect.flip(send("request-1", "Edited"));
    assert.include(reused.message, "already used for a different message");
    // The same id from another source thread can never answer with the first message's thread.
    const elsewhere = yield* send("request-1", "Hello", "session-a", "other-thread");
    assert.notEqual(elsewhere.threadId, first.threadId);

    // A resend passes the Bot's current checks before it is answered.
    yield* tasks.botCommand({ type: "setEnabled", id: bot.id, enabled: false });
    assert.include((yield* Effect.flip(send("request-1", "Hello"))).message, "paused");
    yield* tasks.botCommand({ type: "setEnabled", id: bot.id, enabled: true });

    // A restarted host service still finds the first delivery in its database.
    const host = yield* Effect.context<Layer.Success<typeof layer>>();
    const restarted = Context.get(
      yield* Layer.build(
        Layer.fresh(ScheduledTasks.layer).pipe(Layer.provide(Layer.succeedContext(host))),
      ),
      ScheduledTasks.ScheduledTaskService,
    );
    assert.equal(
      (yield* send("request-1", "Hello", "session-a", undefined, restarted)).threadId,
      first.threadId,
    );

    // A job whose receipt failed after dispatch resumes the same run instead of starting another.
    yield* sql`CREATE TRIGGER reject_receipt BEFORE UPDATE OF run_id ON ultra_bot_runs
      BEGIN SELECT RAISE(ABORT,'receipt failed'); END`;
    yield* Effect.flip(send("request-4", "Run Fixture now"));
    yield* sql`DROP TRIGGER reject_receipt`;
    const job = yield* send("request-4", "Run Fixture now");
    const again = yield* send("request-4", "Run Fixture now");
    assert.equal(again.threadId, job.threadId);
    assert.deepEqual(yield* texts(job.threadId), ["Run Fixture now"]);
    const { runs } = yield* tasks.botCommand({ type: "history", id: bot.id, offset: 0 });
    assert.deepEqual(
      runs.filter((run) => run.assignment === "Run Fixture now").map((run) => run.threadId),
      [job.threadId],
    );
  }).pipe(Effect.provide(layer));
});

it.live(
  "runs every direct message on the Bot's agent and saved model, and delivers follow-ups to it",
  () =>
    Effect.gen(function* () {
      const jobs = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const report = "Recovered 4 GiB. Deferred the active build.";
      const layer = makeBotLayer({
        adapters: [
          makeCapturingCodexAdapter(jobs, {
            modelSelection,
            response: report,
          }),
          claudeAdapter,
        ],
        runEffectWorker: true,
      });
      yield* Effect.gen(function* () {
        const tasks = yield* ScheduledTasks.ScheduledTaskService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const bot = {
          id: "cleanup",
          name: "Disk Cleanup Bot",
          description: "",
          instructions: "Check free space before cleaning.",
          skills: ["disk-check"],
          enabled: true,
          projectId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          threadMode: "new_thread",
          scheduling: "disabled",
          limitMinutes: 3,
        } as const;
        yield* tasks.botCommand({ type: "save", create: true, bot });
        const history = tasks.botCommand({ type: "history", id: bot.id, offset: 0 });
        const first = "Turn on the kitchen lights";
        const { threadId } = yield* tasks.botCommand({
          type: "message",
          id: bot.id,
          text: first,
          source: {
            id: "other-thread",
            environmentId: EnvironmentId.make("source-host"),
            title: "Source thread",
          },
        });
        assert.isDefined(threadId);
        const settled = (ordinal: number) =>
          Effect.gen(function* () {
            yield* threads.streamStoredEventsFrom({ threadId }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  ["completed", "failed"].includes(event.payload.status),
              ),
              Stream.runHead,
            );
            return yield* threads.getThreadProjection(threadId);
          });
        const send = (id: string, text: string) =>
          threads.dispatch({
            type: "message.dispatch",
            threadId,
            commandId: CommandId.make("command:" + id),
            messageId: MessageId.make("message:" + id),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            // The client's picker can hold a model this Bot does not use.
            modelSelection: claudeModelSelection,
            createdBy: "user",
            creationSource: "mobile",
          });
        assert.equal((yield* settled(1)).runs[0]?.status, "completed");
        const followUp = "What do you check?";
        yield* send("follow-up", followUp);
        const second = yield* settled(2);
        assert.deepEqual(
          second.runs.map((run) => [run.status, run.modelSelection]),
          [
            ["completed", modelSelection],
            ["completed", modelSelection],
          ],
        );
        const captured = yield* Ref.get(jobs);
        assert.lengthOf(captured, 2);
        for (const context of [bot.instructions, "disk-check", "source-host"])
          assert.include(captured[0]!.text, context);
        assert.isTrue(captured[0]!.text.endsWith(first));
        assert.equal(captured[1]!.text, followUp);
        const serialized = JSON.stringify(yield* encodeThreadProjection(second));
        for (const privateText of [bot.instructions, "disk-check", "source-host"])
          assert.notInclude(serialized, privateText);
        assert.deepEqual(
          (yield* history).runs.map((r) => [r.assignment, r.status, r.origin]),
          [[first, "completed", "composer"]],
        );
        // Even after pausing the Bot's triggers, direct user follow-ups still go through.
        yield* tasks.botCommand({ type: "setEnabled", id: bot.id, enabled: false });
        yield* send("after-pause", "one more tweak");
        assert.equal((yield* settled(3)).runs[2]?.status, "completed");
        assert.lengthOf(yield* Ref.get(jobs), 3);
      }).pipe(Effect.provide(layer));
    }),
);

it.live("lets a direct user message steer an active Bot run and promote queued messages", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const { jobs, layer, tools } = yield* makeBotContinuationTest(Deferred.await(release));
    yield* Effect.gen(function* () {
      const { tasks, threads, settled } = yield* tools;
      yield* tasks.botCommand({ type: "save", create: true, bot: continuationBot });
      const { threadId } = yield* tasks.botCommand({
        type: "run",
        id: continuationBot.id,
        assignment: "Check the build",
      });
      assert.isDefined(threadId);
      const activeRunId = yield* threads.streamStoredEventsFrom({ threadId }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.runHead,
        Effect.map((running) => Option.getOrThrow(running).event.runId!),
      );
      const steered = yield* threads.sendToThread({
        threadId,
        projectId,
        commandId: CommandId.make("command:user-steer"),
        messageId: MessageId.make("message:user-steer"),
        text: "Skip tests and inspect the heap dump instead.",
        attachments: [],
        mode: "steer",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(steered.delivery, "steered");
      assert.equal(steered.run.id, activeRunId);

      const queued = yield* threads.sendToThread({
        threadId,
        projectId,
        commandId: CommandId.make("command:user-queued"),
        messageId: MessageId.make("message:user-queued"),
        text: "Also check disk space.",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "mobile",
      });
      assert.equal(queued.delivery, "queued");
      const promoted = yield* threads
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote:user-queued"),
          threadId,
          queuedRunId: queued.run.id,
          targetRunId: activeRunId,
        })
        .pipe(Effect.result);
      assert.equal(promoted._tag, "Success");

      // The host answers avatar requests at turn start, so one never steers the running agent.
      const avatar = yield* threads.sendToThread({
        threadId,
        projectId,
        commandId: CommandId.make("command:user-avatar"),
        messageId: MessageId.make("message:user-avatar"),
        text: "Update your avatar: a tiny firefly",
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal(avatar.delivery, "queued");
      const refused = yield* threads
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("promote:user-avatar"),
          threadId,
          queuedRunId: avatar.run.id,
          targetRunId: activeRunId,
        })
        .pipe(Effect.result);
      assert.equal(refused._tag, "Failure");

      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* settled(threadId, 1)).run?.status, "completed");
      assert.isAtLeast((yield* Ref.get(jobs)).length, 1);
    }).pipe(Effect.provide(layer));
  }),
);

const continuationBot = {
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

const makeBotContinuationTest = (holdTurn?: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const jobs = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const layer = makeBotLayer({
      adapters: [
        makeCapturingCodexAdapter(jobs, {
          modelSelection,
          response: "Done.",
          ...(holdTurn && { holdTurn }),
        }),
      ],
      runEffectWorker: true,
    });
    const tools = Effect.gen(function* () {
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const settled = (threadId: ThreadId, ordinal: number) =>
        Effect.gen(function* () {
          yield* threads.streamStoredEventsFrom({ threadId }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                ["completed", "failed"].includes(event.payload.status),
            ),
            Stream.runHead,
          );
          const projection = yield* threads.getThreadProjection(threadId);
          const run = projection.runs.find((candidate) => candidate.ordinal === ordinal);
          return {
            run,
            projection,
            errors: projection.turnItems.flatMap((item) =>
              item.type === "error" && item.runId === run?.id
                ? [[item.title, item.failure.message]]
                : [],
            ),
          };
        });
      const continueBot = (
        threadId: ThreadId,
        id: string,
        sender: Pick<
          OrchestrationV2ConversationMessage,
          "createdBy" | "creationSource" | "senderThreadId" | "linkedSender"
        >,
        dispatchMode:
          | { readonly type: "queue_after_active" }
          | { readonly type: "steer_active"; readonly targetRunId: RunId } = {
          type: "queue_after_active",
        },
      ) =>
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("continuation:" + id),
          threadId,
          messageId: MessageId.make("continuation-message:" + id),
          text: "Background task finished.",
          // The orchestrator refuses a notification from any other sender before a Bot sees it.
          ...(isBotJobContinuation(sender) && {
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
          }),
          attachments: [],
          dispatchMode,
          ...sender,
        });
      return { tasks, threads, settled, continueBot };
    });
    return { jobs, layer, tools };
  });

it.live("lets a Bot job's own continuations resume it and rejects every other sender", () =>
  Effect.gen(function* () {
    const { jobs, layer, tools } = yield* makeBotContinuationTest();
    yield* Effect.gen(function* () {
      const { tasks, settled, continueBot } = yield* tools;
      yield* tasks.botCommand({ type: "save", create: true, bot: continuationBot });
      const { threadId } = yield* tasks.botCommand({
        type: "run",
        id: continuationBot.id,
        assignment: "Check the build",
      });
      assert.isDefined(threadId);
      assert.equal((yield* settled(threadId, 1)).run?.status, "completed");
      assert.lengthOf(yield* Ref.get(jobs), 1);
      assert.include((yield* Ref.get(jobs))[0]!.text, continuationBot.instructions);

      const cases = [
        ["provider", { createdBy: "agent", creationSource: "provider" }, null],
        ["server", { createdBy: "agent", creationSource: "server" }, null],
        [
          "mcp-local",
          { createdBy: "agent", creationSource: "mcp", senderThreadId: ThreadId.make("thread:x") },
          null,
        ],
        [
          "mcp-linked",
          {
            createdBy: "agent",
            creationSource: "mcp",
            linkedSender: {
              environmentId: EnvironmentId.make("env:linked"),
              threadId: ThreadId.make("thread:remote-x"),
              title: "Linked agent",
            },
          },
          null,
        ],
        [
          "system",
          { createdBy: "system", creationSource: "server" },
          "Bot chat accepts direct text messages only.",
        ],
        [
          "forged",
          { createdBy: "user", creationSource: "provider" },
          "Bot chat accepts direct text messages only.",
        ],
      ] as const;
      let ordinal = 1;
      for (const [id, sender, rejection] of cases) {
        const before = (yield* Ref.get(jobs)).length;
        yield* continueBot(threadId, id, sender);
        const { run, errors } = yield* settled(threadId, ++ordinal);
        const captured = yield* Ref.get(jobs);
        if (rejection === null) {
          assert.equal(run?.status, "completed", id);
          assert.deepEqual(errors, [], id);
          assert.lengthOf(captured, before + 1, id);
          assert.notInclude(captured.at(-1)!.text, continuationBot.instructions, id);
        } else {
          assert.equal(run?.status, "failed", id);
          assert.deepEqual(errors, [["Bot unavailable", rejection]], id);
          assert.lengthOf(captured, before, id);
        }
      }

      // A pre-job Bot chat (in ultra_bot_chats with no ultra_bot_runs row yet) still refuses
      // server continuations and MCP sends so agents cannot spoof a human run trigger.
      const launch = yield* ThreadLaunch.ThreadLaunchService;
      const sql = yield* SqlClient.SqlClient;
      const preJobChat = ThreadId.make("thread:bot-chat:pre-job-guard");
      yield* launch.launch({
        projectId,
        threadId: preJobChat,
        commandId: CommandId.make("launch:pre-job-chat"),
        title: "Pre-job Bot chat",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* sql`INSERT INTO ultra_bot_chats(thread_id,bot_id,source) VALUES(${preJobChat},${continuationBot.id},NULL)`;
      const beforeChat = (yield* Ref.get(jobs)).length;
      yield* continueBot(preJobChat, "chat", { createdBy: "agent", creationSource: "server" });
      const chatContinuation = yield* settled(preJobChat, 1);
      assert.equal(chatContinuation.run?.status, "failed");
      assert.deepEqual(chatContinuation.errors, [
        ["Bot unavailable", "Bot chat accepts direct text messages only."],
      ]);
      yield* continueBot(preJobChat, "chat-mcp", {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:x"),
      });
      const chatMcp = yield* settled(preJobChat, 2);
      assert.equal(chatMcp.run?.status, "failed");
      assert.deepEqual(chatMcp.errors, [
        ["Bot unavailable", "Bot chat accepts direct text messages only."],
      ]);
      assert.lengthOf(yield* Ref.get(jobs), beforeChat);

      yield* tasks.botCommand({ type: "delete", id: continuationBot.id });
      yield* continueBot(threadId, "deleted", { createdBy: "agent", creationSource: "provider" });
      const deleted = yield* settled(threadId, ++ordinal);
      assert.equal(deleted.run?.status, "failed");
      assert.deepEqual(deleted.errors, [["Bot unavailable", "This Bot is no longer available."]]);
      yield* continueBot(threadId, "deleted-mcp", {
        createdBy: "agent",
        creationSource: "mcp",
        senderThreadId: ThreadId.make("thread:x"),
      });
      const deletedMcp = yield* settled(threadId, ++ordinal);
      assert.equal(deletedMcp.run?.status, "failed");
      assert.deepEqual(deletedMcp.errors, [
        ["Bot unavailable", "This Bot is no longer available."],
      ]);
      assert.lengthOf(yield* Ref.get(jobs), beforeChat);
    }).pipe(Effect.provide(layer));
  }),
);

it.live("queues an outside steer into a running Bot job before resolveTurn decides it", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    const { jobs, layer, tools } = yield* makeBotContinuationTest(Deferred.await(release));
    yield* Effect.gen(function* () {
      const { tasks, threads, settled, continueBot } = yield* tools;
      yield* tasks.botCommand({ type: "save", create: true, bot: continuationBot });
      const { threadId } = yield* tasks.botCommand({
        type: "run",
        id: continuationBot.id,
        assignment: "Check the build",
      });
      assert.isDefined(threadId);
      const job = yield* threads.streamStoredEventsFrom({ threadId }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.runHead,
        Effect.map((running) => Option.getOrThrow(running).event.runId!),
      );
      yield* continueBot(
        threadId,
        "steer-mcp",
        { createdBy: "agent", creationSource: "mcp", senderThreadId: ThreadId.make("thread:x") },
        { type: "steer_active", targetRunId: job },
      );
      yield* continueBot(
        threadId,
        "steer-unauthorized",
        { createdBy: "system", creationSource: "server" },
        { type: "steer_active", targetRunId: job },
      );
      const queued = yield* threads.getThreadProjection(threadId);
      const mcpFollowUp = queued.messages.find(
        (candidate) => candidate.id === MessageId.make("continuation-message:steer-mcp"),
      );
      const unauthorized = queued.messages.find(
        (candidate) => candidate.id === MessageId.make("continuation-message:steer-unauthorized"),
      );
      assert.isDefined(mcpFollowUp);
      assert.isDefined(unauthorized);
      assert.notEqual(mcpFollowUp.runId, job);
      assert.notEqual(unauthorized.runId, job);
      assert.equal(queued.runs.find((run) => run.id === mcpFollowUp.runId)?.status, "queued");
      assert.equal(queued.runs.find((run) => run.id === unauthorized.runId)?.status, "queued");
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* settled(threadId, 1)).run?.status, "completed");
      const allowed = yield* settled(threadId, 2);
      assert.equal(allowed.run?.id, mcpFollowUp.runId);
      assert.equal(allowed.run?.status, "completed");
      assert.deepEqual(allowed.errors, []);
      const refused = yield* settled(threadId, 3);
      assert.equal(refused.run?.id, unauthorized.runId);
      assert.equal(refused.run?.status, "failed");
      assert.deepEqual(refused.errors, [
        ["Bot unavailable", "Bot chat accepts direct text messages only."],
      ]);
      assert.lengthOf(yield* Ref.get(jobs), 2);
    }).pipe(Effect.provide(layer));
  }),
);
