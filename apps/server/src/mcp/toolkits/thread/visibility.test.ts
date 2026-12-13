import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { threadLinkRefs } from "@t3tools/shared/threadLinks";
import { McpSchema, McpServer } from "effect/ai";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../../config.ts";
import * as GitWorkflow from "../../../git/GitWorkflowService.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../../McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectWorker from "../../../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import { layerNoTaskFolders } from "../../../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../../../orchestration-v2/runtimeLayer.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunchService from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as HandoffTestkit from "../../../peer/handoff/ThreadHandoff.testkit.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../../project/ProjectSetupScriptRunner.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ModelManifest from "../../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as TextGeneration from "../../../textGeneration/TextGeneration.ts";
import * as TerminalManager from "../../../terminal/Manager.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as WorktreeSetupTracker from "../../../project/WorktreeSetupTracker.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");

const advertisedProvider: ServerProvider = {
  instanceId: modelSelection.instanceId,
  provider: driver,
  displayName: "Codex",
  enabled: true,
  status: "ready",
  available: true,
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [{ slug: modelSelection.model, name: "GPT-5.4", isCustom: false }],
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
} as unknown as ServerProvider;

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "thread-visibility-test", version: "1.0.0" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "thread-visibility-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const externalScope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("env:visibility-test"),
  requestNamespace: "visibility-test-client",
  thread: undefined,
  client: {
    sessionId: "client:visibility-test",
    label: "External MCP Driver",
    access: "full-access",
    linked: false,
  },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

interface ActiveTurn {
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
}

function makeHarnessLayer(turns: Array<ActiveTurn>, workspaceRoot: string) {
  const orchestrationAdapter = {
    instanceId: modelSelection.instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        return {
          instanceId: modelSelection.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          providerSession: {
            id: input.providerSessionId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            status: "ready" as const,
            cwd: input.runtimePolicy.cwd ?? workspaceRoot,
            model: input.modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            extensionStatuses: [],
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }: { readonly threadId: ThreadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle" as const,
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }: { readonly providerThread: unknown }) =>
            Effect.succeed(providerThread),
          startTurn: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) =>
            Effect.gen(function* () {
              const turnNow = yield* DateTime.now;
              turns.push({ turn, events });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: turnNow,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: () => Effect.void,
          respondToRequest: () => Effect.void,
          rollbackThread: () => Effect.die("unused"),
          close: Effect.void,
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }),
  } as ProviderAdapter.ProviderAdapterV2["Service"];

  const providerInstance = {
    instanceId: modelSelection.instanceId,
    driverKind: driver,
    continuationIdentity: { driverKind: driver, continuationKey: "codex:visibility-test" },
    displayName: "Codex test",
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter,
    textGeneration: {} as ProviderInstance["textGeneration"],
  } satisfies ProviderInstance;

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
  const layerServerConfig = ServerConfig.layerTest(workspaceRoot, {
    prefix: "t3-thread-visibility-test-",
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
  const layerProviderRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([advertisedProvider]),
  });
  const layerSettings = ServerSettings.layerTest({
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: "local",
  });
  const layerGitWorkflow = Layer.mock(GitWorkflow.GitWorkflowService)({
    pruneWorktrees: () => Effect.void,
    createWorktree: () => Effect.succeed({} as never),
    currentBranch: () => Effect.succeed(null),
    repositoryRoot: () => Effect.succeed(null),
  });
  const layerProjectEnrichment = Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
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
  });
  const layerWorkspacePaths = Layer.mock(WorkspacePaths.WorkspacePaths)({
    normalizeWorkspaceRoot: (root) => Effect.succeed(root),
  });
  const layerBase = Layer.mergeAll(
    layerServerConfig,
    layerSettings,
    layerProviders,
    ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(Layer.provide(layerProviders)),
    layerProviderRegistry,
    layerGitWorkflow,
    layerNoTaskFolders,
    layerProjectEnrichment,
    layerWorkspacePaths,
    SqlitePersistence.layerMemory,
    McpSessionRegistryTestkit.layer,
    McpProviderSessions.layer,
    CheckpointStore.layer.pipe(Layer.provide(layerVcs)),
    GitVcsDriver.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(layerServerConfig),
      Layer.provide(layerPlatform),
    ),
    Layer.mock(DocumentText.DocumentText)({}),
    Layer.mock(TextGeneration.TextGeneration)({}),
    Layer.mock(TerminalManager.TerminalManager)({}),
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
      get: () => Effect.succeed(null),
      discard: () => Effect.void,
    }),
    Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({
      moveThreadTasks: () => Effect.void,
      announceThreadMoves: Effect.void,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
    Layer.mock(PeerLinks.PeerLinks)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(ThreadImportService.ThreadImportService)({}),
    HandoffTestkit.layerUnused,
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  ).pipe(Layer.provideMerge(layerPlatform));

  const layerRuntime = Layer.mergeAll(
    RuntimeLayer.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
    RuntimeLayer.layerProjectService,
    RuntimeLayer.layerEventInfrastructure,
    CommandReceiptStore.layerFromApplicationReceipts.pipe(
      Layer.provide(RuntimeLayer.layerEventInfrastructure),
    ),
    RuntimeLayer.layerEventSink,
    IdAllocator.layer,
    ProjectStore.layer,
    ProjectionStore.layer,
  ).pipe(Layer.provideMerge(layerBase));

  const layerManagedFolders = ManagedProjectFolders.layer.pipe(Layer.provide(layerRuntime));
  const layerLaunch = ThreadLaunchService.layer.pipe(
    Layer.provide(layerManagedFolders),
    Layer.provide(layerRuntime),
  );
  const layerSearch = ThreadSearch.layer.pipe(Layer.provide(layerRuntime));
  const layerMetadata = ThreadMetadataMcpService.layer.pipe(Layer.provide(layerRuntime));

  const layerMcpDeps = Layer.mergeAll(
    layerRuntime,
    layerManagedFolders,
    layerLaunch,
    layerSearch,
    layerMetadata,
  );

  return Layer.mergeAll(
    layerMcpDeps,
    McpHttpServer.layerProjectRegistration.pipe(
      Layer.provideMerge(McpHttpServer.layerOrchestratorToolkit),
      Layer.provideMerge(McpHttpServer.layerThreadToolkit),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(layerMcpDeps),
    ),
  );
}

it.live(
  "hidden t3_thread_launch threads replay cleanly, stay out of default lists, search, and awareness, preserve direct access, and enforce project delete guard and cascade",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-visibility-proj-" });
        const projADir = `${root}/proj-a`;
        const projBDir = `${root}/proj-b`;
        yield* fs.makeDirectory(projADir, { recursive: true });
        yield* fs.makeDirectory(projBDir, { recursive: true });

        const turns: Array<ActiveTurn> = [];
        return yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const search = yield* ThreadSearch.ThreadSearch;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const mcp = yield* McpServer.McpServer;

          const call = (name: string, args: Record<string, unknown>) =>
            mcp
              .callTool({ name, arguments: args })
              .pipe(
                Effect.provideService(McpInvocationContext.McpInvocationContext, externalScope),
                Effect.provideService(McpSchema.McpServerClient, client),
              );

          const projA = ProjectId.make("proj-a");
          const projB = ProjectId.make("proj-b");
          yield* projects.create({
            commandId: CommandId.make("seed:proj-a"),
            projectId: projA,
            title: "Project A",
            workspaceRoot: projADir,
          });
          yield* projects.create({
            commandId: CommandId.make("seed:proj-b"),
            projectId: projB,
            title: "Project B",
            workspaceRoot: projBDir,
          });

          const normalDefault = yield* call("t3_thread_launch", {
            projectId: projA,
            title: "Normal default",
          });
          const normalExplicit = yield* call("t3_thread_launch", {
            projectId: projA,
            title: "Normal explicit false",
            hidden: false,
          });
          const automationTitle = yield* call("t3_thread_launch", {
            projectId: projA,
            title: "fullsend-key_writer_literal",
          });
          const hiddenFirst = yield* call("t3_thread_launch", {
            projectId: projA,
            title: "fullsend-build-1",
            hidden: true,
            message: "Build hidden patch",
            clientRequestId: "req-hidden-1",
          });
          const hiddenReplay = yield* call("t3_thread_launch", {
            projectId: projA,
            title: "fullsend-build-1",
            hidden: true,
            message: "Build hidden patch",
            clientRequestId: "req-hidden-1",
          });
          const hiddenScratch = yield* call("t3_thread_launch", {
            scratch: true,
            title: "fullsend-scratch-1",
            hidden: true,
          });
          const hiddenProjB = yield* call("t3_thread_launch", {
            projectId: projB,
            title: "fullsend-only-b",
            hidden: true,
          });

          const content = (res: {
            readonly isError?: boolean | undefined;
            readonly structuredContent?: unknown;
            readonly content?: unknown;
          }) => {
            expect(res.isError, JSON.stringify(res)).toBe(false);
            return res.structuredContent as Record<string, unknown>;
          };

          const normalId = ThreadId.make(String(content(normalDefault).threadId));
          const explicitId = ThreadId.make(String(content(normalExplicit).threadId));
          const autoTitleId = ThreadId.make(String(content(automationTitle).threadId));
          const hiddenId = ThreadId.make(String(content(hiddenFirst).threadId));
          const hiddenReplayId = ThreadId.make(String(content(hiddenReplay).threadId));
          const scratchId = ThreadId.make(String(content(hiddenScratch).threadId));
          const hiddenProjBId = ThreadId.make(String(content(hiddenProjB).threadId));

          expect(hiddenReplayId).toBe(hiddenId);
          expect(
            threadLinkRefs(String(content(hiddenFirst).link), externalScope.environmentId),
          ).toEqual([
            {
              environmentId: externalScope.environmentId,
              threadId: hiddenId,
            },
          ]);

          const hiddenShell = yield* projections.getThreadShell(hiddenId);
          const normalShell = yield* projections.getThreadShell(normalId);
          const explicitShell = yield* projections.getThreadShell(explicitId);
          const autoTitleShell = yield* projections.getThreadShell(autoTitleId);
          const scratchShell = yield* projections.getThreadShell(scratchId);
          expect({
            normal: normalShell?.lineage.hidden ?? false,
            explicit: explicitShell?.lineage.hidden ?? false,
            autoTitle: autoTitleShell?.lineage.hidden ?? false,
            hidden: hiddenShell?.lineage.hidden ?? false,
            scratch: scratchShell?.lineage.hidden ?? false,
          }).toEqual({
            normal: false,
            explicit: false,
            autoTitle: false,
            hidden: true,
            scratch: true,
          });

          // Complete first turn on hidden thread, send follow-up, and complete follow-up.
          yield* worker.drain();
          const completeTurn = (targetThreadId: ThreadId, replyText: string) =>
            Effect.gen(function* () {
              const active = turns.findLast((entry) => entry.turn.threadId === targetThreadId);
              expect(active).toBeDefined();
              const settled = yield* orchestrator.streamDomainEvents.pipe(
                Stream.filter(
                  (event) =>
                    event.type === "run.updated" &&
                    event.payload.id === active!.turn.runId &&
                    event.payload.status === "completed",
                ),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              );
              const now = yield* DateTime.now;
              const providerTurnId = ProviderTurnId.make(`provider-turn:${active!.turn.attemptId}`);
              yield* Queue.offer(active!.events, {
                type: "message.updated",
                driver,
                message: {
                  id: MessageId.make(`assistant:${active!.turn.attemptId}`),
                  threadId: targetThreadId,
                  runId: active!.turn.runId,
                  nodeId: active!.turn.rootNodeId,
                  role: "assistant",
                  text: replyText,
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                  createdBy: "agent",
                  creationSource: "provider",
                },
              });
              yield* Queue.offer(active!.events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: providerTurnId,
                  providerThreadId: active!.turn.providerThread.id,
                  nodeId: active!.turn.rootNodeId,
                  runAttemptId: active!.turn.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native:${active!.turn.attemptId}`,
                    strength: "strong",
                  },
                  ordinal: active!.turn.providerTurnOrdinal,
                  status: "completed",
                  startedAt: now,
                  completedAt: now,
                },
              });
              yield* Queue.offer(active!.events, {
                type: "turn.terminal",
                driver,
                providerThreadId: active!.turn.providerThread.id,
                providerTurnId,
                runOrdinal: active!.turn.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              });
              yield* Fiber.join(settled);
              yield* worker.drain();
            });

          yield* completeTurn(hiddenId, "First hidden reply");
          const sentFollowUp = yield* call("t3_thread_send", {
            threadId: hiddenId,
            message: "Follow-up hidden prompt",
          });
          const followUpRunId = RunId.make(String(content(sentFollowUp).runId));
          yield* worker.drain();
          yield* completeTurn(hiddenId, "Second hidden reply");

          const waited = content(
            yield* call("t3_thread_wait", { threadId: hiddenId, runId: followUpRunId }),
          );
          expect(waited.status).toBe("completed");

          const readHidden = content(yield* call("t3_thread_read", { threadId: hiddenId }));
          const readItems = (
            readHidden.items as ReadonlyArray<{ readonly text: string | null }>
          ).map((item) => item.text);
          expect((readHidden.thread as { readonly hidden?: boolean }).hidden).toBe(true);
          expect(readItems).toEqual(["Build hidden patch", "Follow-up hidden prompt"]);

          // List filtering: hidden excluded by default, included with includeHidden: true.
          const listIds = (res: { readonly structuredContent?: unknown }) =>
            (
              res.structuredContent as {
                readonly threads: ReadonlyArray<{ readonly threadId: string }>;
              }
            ).threads
              .map((t) => t.threadId)
              .toSorted();

          expect(listIds(yield* call("t3_thread_list", { projectId: projA }))).toEqual(
            [autoTitleId, explicitId, normalId].toSorted(),
          );
          expect(
            listIds(yield* call("t3_thread_list", { projectId: projA, includeHidden: false })),
          ).toEqual([autoTitleId, explicitId, normalId].toSorted());
          expect(
            listIds(yield* call("t3_thread_list", { projectId: projA, includeHidden: true })),
          ).toEqual([autoTitleId, explicitId, hiddenId, normalId].toSorted());
          expect(listIds(yield* call("t3_thread_list", { allProjects: true }))).toEqual(
            [autoTitleId, explicitId, normalId].toSorted(),
          );
          expect(
            listIds(yield* call("t3_thread_list", { allProjects: true, includeHidden: true })),
          ).toEqual(
            [autoTitleId, explicitId, hiddenId, hiddenProjBId, normalId, scratchId].toSorted(),
          );

          // Awareness & search & active shell index exclude hidden threads.
          const awarenessSnapshot = yield* projections.getAgentAwarenessSnapshot();
          expect(awarenessSnapshot.threads.map((t) => t.id).toSorted()).toEqual(
            [autoTitleId, explicitId, normalId].toSorted(),
          );
          const refreshedHiddenShell = yield* projections.getThreadShell(hiddenId);
          expect(
            projectThreadAwarenessV2({
              environmentId: externalScope.environmentId,
              project: { title: "Project A" },
              thread: refreshedHiddenShell!,
            }),
          ).toBeNull();
          const activeIndex = yield* projections.listActiveShellIndex();
          expect(
            activeIndex
              .filter((entry) => entry.lineage.hidden === true)
              .map((entry) => entry.id)
              .toSorted(),
          ).toEqual([hiddenId, hiddenProjBId, scratchId].toSorted());
          const searchResult = yield* search.searchThreads({ query: "fullsend" });
          expect(searchResult.matches.map((m) => m.threadId)).toEqual([autoTitleId]);

          // Project delete guard & cascade for hidden-only project B.
          const deleteNoForce = yield* call("t3_project_delete", { projectId: projB });
          expect(deleteNoForce.isError).toBe(true);
          expect(Option.isSome(yield* projects.getById(projB))).toBe(true);
          expect((yield* call("t3_thread_read", { threadId: hiddenProjBId })).isError).toBe(false);

          const deleteForce = yield* call("t3_project_delete", { projectId: projB, force: true });
          expect(deleteForce.isError).toBe(false);
          expect(Option.isNone(yield* projects.getById(projB))).toBe(true);
          expect((yield* call("t3_thread_read", { threadId: hiddenProjBId })).isError).toBe(true);
        }).pipe(Effect.provide(makeHarnessLayer(turns, root)));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
