import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { McpSchema, McpServer } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as GitWorkflow from "../../../git/GitWorkflowService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../../McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderSessionManager from "../../../orchestration-v2/ProviderSessionManager.ts";
import { layerNoTaskFolders } from "../../../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../../../orchestration-v2/runtimeLayer.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "../../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const providerSession = {
        id: input.providerSessionId,
        driver,
        providerInstanceId: modelSelection.instanceId,
        status: "running" as const,
        cwd: input.runtimePolicy.cwd ?? "/workspaces/alpha",
        model: input.modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        extensionStatuses: [],
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      return {
        instanceId: modelSelection.instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession,
        events: Stream.never,
        startTurn: () => Effect.die("unused"),
        steerTurn: () => Effect.die("unused"),
        interruptTurn: () => Effect.die("unused"),
        respondToRequest: () => Effect.die("unused"),
        rollbackThread: () => Effect.die("unused"),
        close: Effect.void,
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
    }),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: "codex:move-test" },
  displayName: "Codex test",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "thread-move-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "thread-move-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const clientScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env:move-test"),
  requestNamespace: "move-test-session",
  thread: undefined,
  client: {
    sessionId: "client:move-test",
    label: "Move Test Client",
    access: "full-access",
    linked: false,
  },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

function makeHarnessLayer(taskAnnouncements: { count: number }) {
  const layerPlatform = Layer.mergeAll(
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: () => Effect.succeed({ status: "no-script" }),
    }),
    NodeServices.layer,
    NodeCrypto.layer,
    FetchHttpClient.layer,
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.die("unused"),
    }),
  );
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-thread-move-test-",
  });
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerServerConfig),
    Layer.provide(layerPlatform),
  );
  const layerProviders = Layer.merge(
    ModelManifest.layerTest,
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  );
  const layerScheduledTasks = Layer.mock(ScheduledTaskService.ScheduledTaskService)({
    announceThreadMoves: Effect.sync(() => {
      taskAnnouncements.count += 1;
    }),
  });
  const layerRuntime = Layer.mergeAll(
    RuntimeLayer.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
    RuntimeLayer.layerProjectService,
    RuntimeLayer.layerEventSink,
    ProjectStore.layer,
    ProjectionStore.layer,
  ).pipe(
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(CheckpointStore.layer.pipe(Layer.provide(layerVcs))),
    Layer.provide(layerServerConfig),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(layerProviders),
    Layer.provide(
      Layer.merge(
        Layer.mock(GitWorkflow.GitWorkflowService)({
          pruneWorktrees: () => Effect.void,
          createWorktree: () => Effect.succeed({} as never),
        }),
        layerNoTaskFolders,
      ),
    ),
    Layer.provide(
      Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
        peek: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        invalidate: () => Effect.void,
      }),
    ),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(layerPlatform),
  );

  return Layer.mergeAll(
    layerRuntime,
    McpHttpServer.layerThreadToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(layerRuntime),
      Layer.provide(layerScheduledTasks),
      Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
      Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  );
}

const seedThread = Effect.fn("seedThread")(function* (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly messages: ReadonlyArray<string>;
  readonly branch?: string | null;
  readonly worktreePath?: string | null;
}) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`seed:create:${input.threadId}`),
    threadId: input.threadId,
    projectId: input.projectId,
    title: input.title,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: input.branch ?? null,
    worktreePath: input.worktreePath ?? null,
  });
  for (const [index, text] of input.messages.entries()) {
    const at = DateTime.makeUnsafe(1_760_000_000_000 + index * 1_000);
    const commandId = CommandId.make(`seed:msg:${input.threadId}:${index}`);
    yield* eventSink.commitCommand({
      commandId,
      threadId: input.threadId,
      commandType: "seed.message",
      acceptedAt: at,
      effects: [],
      events: [
        {
          id: EventId.make(`seed:msg:${input.threadId}:${index}`),
          type: "message.updated",
          threadId: input.threadId,
          occurredAt: at,
          payload: {
            id: MessageId.make(`msg:${input.threadId}:${index}`),
            threadId: input.threadId,
            runId: null,
            nodeId: null,
            role: index % 2 === 0 ? "user" : "assistant",
            text,
            attachments: [],
            streaming: false,
            createdAt: at,
            updatedAt: at,
            createdBy: index % 2 === 0 ? "user" : "agent",
            creationSource: "web",
          },
        },
      ],
    });
  }
});

const seedScheduledTask = Effect.fn("seedScheduledTask")(function* (input: {
  readonly taskId: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO scheduled_tasks (
      task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
      workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
      created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
      last_run_status, last_run_error, run_count
    )
    VALUES (
      ${input.taskId}, 'Nightly check', 'Check the build', 1,
      '{"type":"interval","everyMinutes":60}', ${input.projectId}, ${input.threadId},
      '{"type":"root"}', '{}', 'full-access', 'default', 'user', 'web',
      '2025-10-09T08:00:00.000Z', '2025-10-09T08:00:00.000Z', NULL, NULL, 'never', NULL, 0
    )
  `;
});

const readTaskProjects = Effect.fn("readTaskProjects")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly task_id: string; readonly project_id: string }>`
    SELECT task_id, project_id FROM scheduled_tasks ORDER BY task_id
  `;
});

const readThreadState = Effect.fn("readThreadState")(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const records = yield* threads.getThreadRecords(threadId, ["messages"]);
  const project = yield* projects.getById(records.thread.projectId);
  const workspaceRoot =
    records.thread.worktreePath ?? Option.getOrUndefined(project)?.workspaceRoot ?? "";
  return {
    threadId: records.thread.id,
    projectId: records.thread.projectId,
    title: records.thread.title,
    messages: records.messages.map((message) => message.text),
    workspaceRoot,
  };
});

it.effect("t3_thread_move enforces move, preservation, workspace, noop, and error rules", () => {
  const taskAnnouncements = { count: 0 };
  return Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const mcp = yield* McpServer.McpServer;

    const projAlpha = ProjectId.make("proj-alpha");
    const projBeta = ProjectId.make("proj-beta");
    yield* projects.create({
      commandId: CommandId.make("seed:proj-alpha"),
      projectId: projAlpha,
      title: "Alpha",
      workspaceRoot: "/workspaces/alpha",
    });
    yield* projects.create({
      commandId: CommandId.make("seed:proj-beta"),
      projectId: projBeta,
      title: "Beta",
      workspaceRoot: "/workspaces/beta",
    });

    const thread1 = ThreadId.make("thread-1");
    const thread2 = ThreadId.make("thread-2");
    yield* seedThread({
      threadId: thread1,
      projectId: projAlpha,
      title: "Investigate bug",
      messages: ["Initial prompt", "Agent reply"],
      branch: "feat/old-branch",
      worktreePath: "/workspaces/alpha/.worktrees/old",
    });
    yield* seedThread({
      threadId: thread2,
      projectId: projAlpha,
      title: "Stays behind",
      messages: ["Hello"],
    });
    yield* seedScheduledTask({ taskId: "task-1", threadId: thread1, projectId: projAlpha });
    yield* seedScheduledTask({ taskId: "task-2", threadId: thread2, projectId: projAlpha });

    const callMove = (args: Record<string, unknown>) =>
      mcp
        .callTool({ name: "t3_thread_move", arguments: args })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    const moved = yield* callMove({ threadId: thread1, projectId: projBeta });
    expect(moved.isError).toBe(false);
    expect(moved.structuredContent).toEqual({
      threadId: thread1,
      projectId: projBeta,
      previousProjectId: projAlpha,
      workspaceRoot: "/workspaces/beta",
      sequence: expect.any(Number),
      link: expect.any(String),
    });
    expect(yield* readThreadState(thread1)).toEqual({
      threadId: thread1,
      projectId: projBeta,
      title: "Investigate bug",
      messages: ["Initial prompt", "Agent reply"],
      workspaceRoot: "/workspaces/beta",
    });
    expect(yield* readThreadState(thread2)).toEqual({
      threadId: thread2,
      projectId: projAlpha,
      title: "Stays behind",
      messages: ["Hello"],
      workspaceRoot: "/workspaces/alpha",
    });
    expect(yield* readTaskProjects()).toEqual([
      { task_id: "task-1", project_id: projBeta },
      { task_id: "task-2", project_id: projAlpha },
    ]);
    expect(taskAnnouncements.count).toEqual(1);

    const noop = yield* callMove({ threadId: thread1, projectId: projBeta });
    expect(noop.isError).toBe(false);
    expect(yield* readTaskProjects()).toEqual([
      { task_id: "task-1", project_id: projBeta },
      { task_id: "task-2", project_id: projAlpha },
    ]);
    expect(taskAnnouncements.count).toEqual(1);
    expect(yield* readThreadState(thread1)).toEqual({
      threadId: thread1,
      projectId: projBeta,
      title: "Investigate bug",
      messages: ["Initial prompt", "Agent reply"],
      workspaceRoot: "/workspaces/beta",
    });

    const missingThread = yield* callMove({ threadId: "thread-missing", projectId: projBeta });
    expect(missingThread.isError).toBe(true);
    const missingProject = yield* callMove({ threadId: thread1, projectId: "proj-missing" });
    expect(missingProject.isError).toBe(true);

    // Non-terminal startup/queued/sessionless runs stay in Alpha until started or finished.
    const eventSink = yield* EventSink.EventSinkV2;
    const preparingThread = ThreadId.make("thread-preparing");
    yield* seedThread({
      threadId: preparingThread,
      projectId: projAlpha,
      title: "Preparing launch",
      messages: ["Set up a worktree"],
    });
    const preparingRunId = RunId.make("run:preparing");
    const preparingProviderThreadId = ProviderThreadId.make("provider-thread:preparing");
    const preparingRootNodeId = NodeId.make("node:preparing");
    const preparingUserMsgId = MessageId.make("msg:thread-preparing:0");
    const preparingAt = DateTime.makeUnsafe(1_760_000_005_000);
    const seedRunStatus = (
      status: "preparing" | "starting" | "queued" | "running" | "completed",
      step: number,
    ) => {
      const occurredAt = DateTime.makeUnsafe(1_760_000_005_000 + step * 1_000);
      return eventSink.commitCommand({
        commandId: CommandId.make(`seed:non-movable-run:${status}:${step}`),
        threadId: preparingThread,
        commandType: `seed.non-movable-run.${status}`,
        acceptedAt: occurredAt,
        effects: [],
        events: [
          {
            id: EventId.make(`seed:non-movable-run:${status}:${step}`),
            type: step === 0 ? "run.created" : "run.updated",
            threadId: preparingThread,
            runId: preparingRunId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt,
            payload: {
              id: preparingRunId,
              threadId: preparingThread,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: preparingProviderThreadId,
              rootNodeId: preparingRootNodeId,
              activeAttemptId: null,
              userMessageId: preparingUserMsgId,
              status,
              requestedAt: preparingAt,
              startedAt: status === "running" || status === "completed" ? preparingAt : null,
              completedAt: status === "completed" ? occurredAt : null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });
    };
    const blockedStatuses: ReadonlyArray<"preparing" | "starting" | "queued" | "running"> = [
      "preparing",
      "starting",
      "queued",
      "running",
    ];
    for (const [step, status] of blockedStatuses.entries()) {
      yield* seedRunStatus(status, step);
      const blockedMove = yield* callMove({
        threadId: preparingThread,
        projectId: projBeta,
        clientRequestId: "req-retry-after-run",
      });
      expect(blockedMove.isError).toBe(true);
      expect(yield* readThreadState(preparingThread)).toEqual({
        threadId: preparingThread,
        projectId: projAlpha,
        title: "Preparing launch",
        messages: ["Set up a worktree"],
        workspaceRoot: "/workspaces/alpha",
      });
    }
    // Retryable run-state rejections do not burn clientRequestId; retrying once finished moves the thread.
    yield* seedRunStatus("completed", blockedStatuses.length);
    const retriedMove = yield* callMove({
      threadId: preparingThread,
      projectId: projBeta,
      clientRequestId: "req-retry-after-run",
    });
    expect(retriedMove.isError).toBe(false);
    expect(yield* readThreadState(preparingThread)).toEqual({
      threadId: preparingThread,
      projectId: projBeta,
      title: "Preparing launch",
      messages: ["Set up a worktree"],
      workspaceRoot: "/workspaces/beta",
    });

    // Preparation that finishes after a move cannot bind the old project's worktree.
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const lateWorkspace = yield* orchestrator
      .dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("launch:late:workspace"),
        threadId: thread1,
        branch: "t3code/late-setup",
        worktreePath: "/workspaces/alpha/.worktrees/late-setup",
        expectedProjectId: projAlpha,
      })
      .pipe(Effect.flip);
    expect(lateWorkspace).toEqual(
      new Orchestrator.OrchestratorDispatchError({
        commandId: CommandId.make("launch:late:workspace"),
        commandType: "thread.metadata.update",
        cause:
          "Thread thread-1 moved to another project before the metadata update could be applied.",
      }),
    );

    expect(yield* readThreadState(thread1)).toEqual({
      threadId: thread1,
      projectId: projBeta,
      title: "Investigate bug",
      messages: ["Initial prompt", "Agent reply"],
      workspaceRoot: "/workspaces/beta",
    });
    expect(yield* readThreadState(thread2)).toEqual({
      threadId: thread2,
      projectId: projAlpha,
      title: "Stays behind",
      messages: ["Hello"],
      workspaceRoot: "/workspaces/alpha",
    });
  }).pipe(Effect.provide(makeHarnessLayer(taskAnnouncements)));
});

it.effect("t3_thread_move restores the worktree a thread still has in its destination", () => {
  const taskAnnouncements = { count: 0 };
  return Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const mcp = yield* McpServer.McpServer;
    const fileSystem = yield* FileSystem.FileSystem;
    const scratch = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "thread-move-" }),
    );
    const worktreeOf = Effect.fn("worktreeOf")(function* (
      root: string,
      name: string,
      branch: string,
    ) {
      const gitDir = `${root}/.git/worktrees/${name}`;
      const worktree = `${scratch}/${name}`;
      yield* fileSystem.makeDirectory(gitDir, { recursive: true });
      yield* fileSystem.makeDirectory(worktree, { recursive: true });
      yield* fileSystem.writeFileString(`${gitDir}/commondir`, "../..\n");
      yield* fileSystem.writeFileString(`${gitDir}/gitdir`, `${worktree}/.git\n`);
      yield* fileSystem.writeFileString(`${gitDir}/HEAD`, `ref: refs/heads/${branch}\n`);
      yield* fileSystem.writeFileString(`${worktree}/.git`, `gitdir: ${gitDir}\n`);
      return worktree;
    });
    const alphaRoot = `${scratch}/alpha`;
    const ownWorktree = yield* worktreeOf(alphaRoot, "own", "feat/round-trip");
    const foreignWorktree = yield* worktreeOf(`${scratch}/elsewhere`, "foreign", "feat/foreign");
    const prunedWorktree = yield* worktreeOf(alphaRoot, "pruned", "feat/pruned");
    const linkedRoot = yield* worktreeOf(alphaRoot, "linked-root", "linked-root");
    const linkedWorktree = yield* worktreeOf(alphaRoot, "linked", "feat/linked");
    const nestedWorktree = `${yield* worktreeOf(alphaRoot, "nested", "feat/nested")}/apps/server`;
    yield* fileSystem.makeDirectory(nestedWorktree, { recursive: true });
    yield* fileSystem.makeDirectory(`${alphaRoot}/apps/server`, { recursive: true });

    const projAlpha = ProjectId.make("proj-alpha");
    const projBeta = ProjectId.make("proj-beta");
    const projLinked = ProjectId.make("proj-linked");
    const projNested = ProjectId.make("proj-nested");
    yield* projects.create({
      commandId: CommandId.make("seed:proj-nested-restore"),
      projectId: projNested,
      title: "Nested",
      workspaceRoot: `${alphaRoot}/apps/server`,
    });
    yield* projects.create({
      commandId: CommandId.make("seed:proj-linked-restore"),
      projectId: projLinked,
      title: "Linked",
      workspaceRoot: linkedRoot,
    });
    yield* projects.create({
      commandId: CommandId.make("seed:proj-alpha-restore"),
      projectId: projAlpha,
      title: "Alpha",
      workspaceRoot: alphaRoot,
    });
    yield* projects.create({
      commandId: CommandId.make("seed:proj-beta-restore"),
      projectId: projBeta,
      title: "Beta",
      workspaceRoot: "/workspaces/beta",
    });
    const roundTrip = ThreadId.make("thread-round-trip");
    const foreign = ThreadId.make("thread-foreign");
    const pruned = ThreadId.make("thread-pruned");
    const linked = ThreadId.make("thread-linked");
    const mainCheckout = ThreadId.make("thread-main-checkout");
    const nested = ThreadId.make("thread-nested");
    yield* seedThread({
      threadId: nested,
      projectId: projNested,
      title: "Nested project",
      messages: ["Start in a subfolder"],
      branch: "feat/nested",
      worktreePath: nestedWorktree,
    });
    yield* seedThread({
      threadId: mainCheckout,
      projectId: projLinked,
      title: "Main checkout",
      messages: ["Start in the main checkout"],
      branch: "feat/stale",
      worktreePath: alphaRoot,
    });
    yield* seedThread({
      threadId: linked,
      projectId: projLinked,
      title: "Linked project",
      messages: ["Start in a linked checkout"],
      branch: "feat/linked",
      worktreePath: linkedWorktree,
    });
    yield* seedThread({
      threadId: roundTrip,
      projectId: projAlpha,
      title: "Round trip",
      messages: ["Start here"],
      branch: "feat/round-trip",
      worktreePath: ownWorktree,
    });
    yield* seedThread({
      threadId: foreign,
      projectId: projAlpha,
      title: "Foreign worktree",
      messages: ["Start there"],
      branch: "feat/foreign",
      worktreePath: foreignWorktree,
    });

    yield* seedThread({
      threadId: pruned,
      projectId: projAlpha,
      title: "Pruned worktree",
      messages: ["Start over"],
      branch: "feat/pruned",
      worktreePath: prunedWorktree,
    });

    const callMove = (threadId: ThreadId, projectId: ProjectId) =>
      mcp
        .callTool({ name: "t3_thread_move", arguments: { threadId, projectId } })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
    const workspaceOf = Effect.fn("workspaceOf")(function* (threadId: ThreadId) {
      const records = yield* threads.getThreadRecords(threadId, []);
      return {
        projectId: records.thread.projectId,
        worktreePath: records.thread.worktreePath,
        branch: records.thread.branch,
      };
    });

    expect((yield* callMove(roundTrip, projBeta)).isError).toBe(false);
    expect(yield* workspaceOf(roundTrip)).toEqual({
      projectId: projBeta,
      worktreePath: null,
      branch: null,
    });

    yield* fileSystem.writeFileString(
      `${alphaRoot}/.git/worktrees/own/HEAD`,
      "ref: refs/heads/feat/switched\n",
    );
    const back = yield* callMove(roundTrip, projAlpha);
    expect(back.isError).toBe(false);
    expect(back.structuredContent).toEqual({
      threadId: roundTrip,
      projectId: projAlpha,
      previousProjectId: projBeta,
      workspaceRoot: ownWorktree,
      sequence: expect.any(Number),
      link: expect.any(String),
    });
    expect(yield* workspaceOf(roundTrip)).toEqual({
      projectId: projAlpha,
      worktreePath: ownWorktree,
      branch: "feat/switched",
    });

    expect((yield* callMove(roundTrip, projBeta)).isError).toBe(false);
    yield* fileSystem.remove(ownWorktree, { recursive: true });
    expect((yield* callMove(roundTrip, projAlpha)).isError).toBe(false);
    expect(yield* workspaceOf(roundTrip)).toEqual({
      projectId: projAlpha,
      worktreePath: null,
      branch: null,
    });

    expect((yield* callMove(foreign, projBeta)).isError).toBe(false);
    const foreignBack = yield* callMove(foreign, projAlpha);
    expect(foreignBack.structuredContent).toEqual({
      threadId: foreign,
      projectId: projAlpha,
      previousProjectId: projBeta,
      workspaceRoot: alphaRoot,
      sequence: expect.any(Number),
      link: expect.any(String),
    });
    expect(yield* workspaceOf(foreign)).toEqual({
      projectId: projAlpha,
      worktreePath: null,
      branch: null,
    });

    expect((yield* callMove(linked, projBeta)).isError).toBe(false);
    expect((yield* callMove(linked, projLinked)).isError).toBe(false);
    expect(yield* workspaceOf(linked)).toEqual({
      projectId: projLinked,
      worktreePath: linkedWorktree,
      branch: "feat/linked",
    });

    expect((yield* callMove(nested, projBeta)).isError).toBe(false);
    expect((yield* callMove(nested, projNested)).isError).toBe(false);
    expect(yield* workspaceOf(nested)).toEqual({
      projectId: projNested,
      worktreePath: nestedWorktree,
      branch: "feat/nested",
    });
    expect((yield* callMove(nested, projBeta)).isError).toBe(false);
    yield* fileSystem.remove(nestedWorktree, { recursive: true });
    expect((yield* callMove(nested, projNested)).isError).toBe(false);
    expect(yield* workspaceOf(nested)).toEqual({
      projectId: projNested,
      worktreePath: null,
      branch: null,
    });

    expect((yield* callMove(mainCheckout, projBeta)).isError).toBe(false);
    expect((yield* callMove(mainCheckout, projLinked)).isError).toBe(false);
    expect(yield* workspaceOf(mainCheckout)).toEqual({
      projectId: projLinked,
      worktreePath: null,
      branch: null,
    });

    expect((yield* callMove(pruned, projBeta)).isError).toBe(false);
    yield* fileSystem.remove(`${alphaRoot}/.git/worktrees/pruned`, { recursive: true });
    expect((yield* callMove(pruned, projAlpha)).isError).toBe(false);
    expect(yield* workspaceOf(pruned)).toEqual({
      projectId: projAlpha,
      worktreePath: null,
      branch: null,
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(makeHarnessLayer(taskAnnouncements), NodeServices.layer)),
  );
});

it.effect(
  "t3_thread_move coordinates active turns, detaches idle sessions, and rejects stale replays",
  () => {
    const taskAnnouncements = { count: 0 };
    return Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const mcp = yield* McpServer.McpServer;

      const projAlpha = ProjectId.make("proj-alpha");
      const projBeta = ProjectId.make("proj-beta");
      const projGamma = ProjectId.make("proj-gamma");
      yield* projects.create({
        commandId: CommandId.make("seed:proj-alpha-2"),
        projectId: projAlpha,
        title: "Alpha",
        workspaceRoot: "/workspaces/alpha",
      });
      yield* projects.create({
        commandId: CommandId.make("seed:proj-beta-2"),
        projectId: projBeta,
        title: "Beta",
        workspaceRoot: "/workspaces/beta",
      });
      yield* projects.create({
        commandId: CommandId.make("seed:proj-gamma-2"),
        projectId: projGamma,
        title: "Gamma",
        workspaceRoot: "/workspaces/gamma",
      });

      const threadId = ThreadId.make("thread-session");
      yield* seedThread({
        threadId,
        projectId: projAlpha,
        title: "Idle session thread",
        messages: ["First"],
      });
      yield* seedScheduledTask({ taskId: "task-session", threadId, projectId: projAlpha });
      const sessionId = ProviderSessionId.make("session:live-1");
      const now = DateTime.makeUnsafe(1_760_000_010_000);
      const attachCommandId = CommandId.make("seed:session-attached");
      yield* eventSink.commitCommand({
        commandId: attachCommandId,
        threadId,
        commandType: "seed.session-attach",
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("seed:session-attached"),
            type: "provider-session.attached",
            threadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: sessionId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              status: "ready",
              cwd: "/workspaces/alpha",
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
        ],
      });

      const callMove = (args: Record<string, unknown>) =>
        mcp
          .callTool({
            name: "t3_thread_move",
            arguments: args,
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope),
            Effect.provideService(McpSchema.McpServerClient, client),
          );

      const beforeRecords = yield* threads.getThreadRecords(threadId, ["providerSessions"]);
      expect(beforeRecords.providerSessions.map((session) => session.id)).toEqual([sessionId]);

      const parseToolJson = (result: {
        readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
      }) => {
        const text = result.content.find((entry) => entry.type === "text")?.text;
        return typeof text === "string" ? (JSON.parse(text) as Record<string, unknown>) : null;
      };

      const first = yield* callMove({ threadId, projectId: projBeta, clientRequestId: "req-beta" });
      expect(first.isError).toBe(false);
      expect(parseToolJson(first)).toMatchObject({
        threadId,
        projectId: projBeta,
        previousProjectId: projAlpha,
      });
      const replaySame = yield* callMove({
        threadId,
        projectId: projBeta,
        clientRequestId: "req-beta",
      });
      expect(replaySame.isError).toBe(false);
      expect(parseToolJson(replaySame)).toMatchObject({
        threadId,
        projectId: projBeta,
        previousProjectId: projAlpha,
      });
      expect(yield* readTaskProjects()).toEqual([
        { task_id: "task-session", project_id: projBeta },
      ]);
      expect(taskAnnouncements.count).toEqual(2);

      const records = yield* threads.getThreadRecords(threadId, ["providerSessions"]);
      expect(records.thread.projectId).toEqual(projBeta);
      expect(records.thread.worktreePath).toEqual(null);
      expect(records.thread.branch).toEqual(null);
      expect(records.providerSessions).toEqual([]);

      // Move Beta -> Gamma, then replay the stale req-beta receipt: must reject and keep Gamma.
      const toGamma = yield* callMove({
        threadId,
        projectId: projGamma,
        clientRequestId: "req-gamma",
      });
      expect(toGamma.isError).toBe(false);
      const staleReplay = yield* callMove({
        threadId,
        projectId: projBeta,
        clientRequestId: "req-beta",
      });
      expect(staleReplay.isError).toBe(true);
      expect(yield* readTaskProjects()).toEqual([
        { task_id: "task-session", project_id: projGamma },
      ]);
      expect(taskAnnouncements.count).toEqual(3);
      expect((yield* threads.getThreadShell(threadId))?.projectId).toEqual(projGamma);

      // Active-turn move: keeps the live session attached until the run ends and does not break waitForThread.
      const busyThreadId = ThreadId.make("thread-active-turn");
      yield* seedThread({
        threadId: busyThreadId,
        projectId: projAlpha,
        title: "Self-moving thread",
        messages: ["Move yourself"],
      });
      const activeRunId = RunId.make("run:active-self-move");
      const activeSessionId = ProviderSessionId.make("session:active-self-move");
      const activeProviderThreadId = ProviderThreadId.make("provider-thread:active-self-move");
      const activeRootNodeId = NodeId.make("node:active-self-move");
      const activeUserMsgId = MessageId.make("msg:thread-active-turn:0");
      yield* eventSink.commitCommand({
        commandId: CommandId.make("seed:active-turn-start"),
        threadId: busyThreadId,
        commandType: "seed.active-turn",
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("seed:active-session"),
            type: "provider-session.attached",
            threadId: busyThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: activeSessionId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              status: "running",
              cwd: "/workspaces/alpha",
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
          },
          {
            id: EventId.make("seed:active-provider-thread"),
            type: "provider-thread.updated",
            threadId: busyThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: activeProviderThreadId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId: activeSessionId,
              appThreadId: busyThreadId,
              ownerNodeId: null,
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
            id: EventId.make("seed:active-run"),
            type: "run.created",
            threadId: busyThreadId,
            runId: activeRunId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: activeRunId,
              threadId: busyThreadId,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: activeProviderThreadId,
              rootNodeId: activeRootNodeId,
              activeAttemptId: null,
              userMessageId: activeUserMsgId,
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

      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const waitFiber = yield* Effect.forkChild(
        threads.waitForThread({
          projectId: projAlpha,
          threadId: busyThreadId,
          runId: activeRunId,
          timeoutMs: 5_000,
        }),
      );
      yield* Effect.yieldNow;

      // A running run whose bound session is not live in ProviderSessionManagerV2 rejects retryably.
      const nonLiveMove = yield* callMove({
        threadId: busyThreadId,
        projectId: projBeta,
        clientRequestId: "req-active-live",
      });
      expect(nonLiveMove.isError).toBe(true);
      expect((yield* threads.getThreadShell(busyThreadId))?.projectId).toEqual(projAlpha);

      yield* providerSessions.open({
        threadId: busyThreadId,
        providerSessionId: activeSessionId,
        modelSelection,
        runtimePolicy: {
          cwd: process.cwd(),
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });

      const beforeActiveMoveSeq = yield* orchestrator.getThreadEventSequence(busyThreadId);
      const activeMove = yield* callMove({
        threadId: busyThreadId,
        projectId: projBeta,
        clientRequestId: "req-active-live",
      });
      expect(activeMove.isError).toBe(false);
      expect(parseToolJson(activeMove)).toMatchObject({
        threadId: busyThreadId,
        projectId: projBeta,
        previousProjectId: projAlpha,
      });

      // Mid-turn, the thread belongs to Beta while its active session remains attached so the turn can finish.
      const duringRun = yield* threads.getThreadRecords(busyThreadId, ["providerSessions"]);
      expect(duringRun.thread.projectId).toEqual(projBeta);
      expect(duringRun.providerSessions.map((session) => session.id)).toEqual([activeSessionId]);

      const completedAt = DateTime.makeUnsafe(1_760_000_020_000);
      yield* eventSink.commitCommand({
        commandId: CommandId.make("seed:active-turn-complete"),
        threadId: busyThreadId,
        commandType: "seed.active-turn-complete",
        acceptedAt: completedAt,
        effects: [],
        events: [
          {
            id: EventId.make("seed:active-run-complete"),
            type: "run.updated",
            threadId: busyThreadId,
            runId: activeRunId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: completedAt,
            payload: {
              id: activeRunId,
              threadId: busyThreadId,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: activeProviderThreadId,
              rootNodeId: activeRootNodeId,
              activeAttemptId: null,
              userMessageId: activeUserMsgId,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });

      const waitOutcome = yield* Fiber.join(waitFiber);
      expect(waitOutcome.timedOut).toBe(false);
      expect(waitOutcome.run?.status).toEqual("completed");

      const detachedAfterRun = yield* orchestrator
        .streamStoredEventsFrom({
          threadId: busyThreadId,
          afterSequence: beforeActiveMoveSeq,
          eventType: "provider-session.detached",
        })
        .pipe(Stream.runHead);
      expect(Option.isSome(detachedAfterRun)).toBe(true);
      const afterRun = yield* threads.getThreadRecords(busyThreadId, ["providerSessions"]);
      expect(afterRun.providerSessions).toEqual([]);
    }).pipe(Effect.provide(makeHarnessLayer(taskAnnouncements)));
  },
);
