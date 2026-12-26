import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  EnvironmentId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  BOT_SETTINGS_REQUESTS_CAPABILITY,
  CLIENT_CAPABILITIES_QUERY_PARAM,
  HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
  SETTINGS_SECRET_REFERENCES_CAPABILITY,
} from "@t3tools/contracts/environment";
import type { ManagedPolicyDocument, ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  OrchestrationV2SubscribeThreadInput,
  OrchestrationV2ThreadStreamItem,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  botMcpToolCatalog,
  type ScheduledTaskError,
  type BotCommand,
  type ScheduledTaskUpsertInput,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ModelRoutingInMemory from "../../testkit/ModelRoutingInMemory.ts";
import { ModelRoutingService } from "../modelRouting/service.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ToolFailures from "../mcp/ToolFailures.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { readWsClientCapabilities, subscribeOrchestrationV2Thread } from "../ws.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import { UltraBotCloud, type UltraBotCloudClient } from "../scheduledTasks/UltraBotCloud.ts";
import {
  type BotCommandOptions,
  type ScheduledTaskDeleteOptions,
  type ScheduledTaskUpsertOptions,
} from "../scheduledTasks/UltraBots.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotManagementService from "./BotManagementService.ts";
import { type BotFindResult, BotManageResult } from "./BotSchemas.ts";
import { computeBotJobFingerprint } from "./BotSearchProfiles.ts";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_REMOTE = EnvironmentId.make("env-remote");
const ENV_OFFLINE = EnvironmentId.make("env-offline");
const PROJECT_ID = ProjectId.make("proj-main");
const PROVIDER_ID = ProviderInstanceId.make("codex");
const DEFAULT_MODEL = { instanceId: PROVIDER_ID, model: "gpt-test" } as const;
const USER_THREAD_ID = ThreadId.make("thread-user-1");
const LOW_MODE_THREAD_ID = ThreadId.make("thread-low-1");
const SUBAGENT_THREAD_ID = ThreadId.make("thread-subagent-1");
const DELEGATED_THREAD_ID = ThreadId.make("thread-delegated-1");
const FENCED_THREAD_ID = ThreadId.make("thread-fenced-1");
const BOT_DISABLED_THREAD_ID = ThreadId.make("thread-bot-disabled");
const BOT_SELF_THREAD_ID = ThreadId.make("thread-bot-self");
const BOT_ALL_THREAD_ID = ThreadId.make("thread-bot-all");
const decodeSubscribeThreadInput = Schema.decodeEffect(OrchestrationV2SubscribeThreadInput);
const threadStreamItemJsonCodec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
const encodeThreadStreamItem = Schema.encodeEffect(threadStreamItemJsonCodec);
const decodeThreadStreamItem = Schema.decodeEffect(threadStreamItemJsonCodec);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "bot-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "bot-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

function makeThreadShell(
  id: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id,
    projectId: PROJECT_ID,
    title: `Thread ${id}`,
    modelSelection: DEFAULT_MODEL,
    providerInstanceId: PROVIDER_ID,
    runtimeMode: "full-access",
    interactionMode: "default",
    archivedAt: null,
    deletedAt: null,
    activeRunId: RunId.make(`run:${id}`),
    pendingBackgroundTasks: [],
    lineage: {
      rootThreadId: id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    ...overrides,
  } as OrchestrationV2ThreadShell;
}

function makeThreadScope(
  threadId: ThreadId,
  overrides: Partial<McpInvocationContext.McpInvocationScope> = {},
): McpInvocationContext.McpInvocationScope {
  return {
    environmentId: ENV_LOCAL,
    requestNamespace: `ns:${threadId}`,
    thread: {
      threadId,
      providerSessionId: `session:${threadId}`,
      providerInstanceId: PROVIDER_ID,
    },
    client: undefined,
    issuedAt: 1,
    capabilities: new Set(["orchestration"]),
    ...overrides,
  };
}

const READ_ONLY_CLIENT_SCOPE: McpInvocationContext.McpInvocationScope = {
  environmentId: ENV_LOCAL,
  requestNamespace: "ns:readonly-client",
  thread: undefined,
  client: { sessionId: "client-ro", label: "Read-only client", access: "read-only" },
  issuedAt: 1,
  capabilities: new Set(["orchestration"]),
};

function makeBot(id: string, name: string, overrides: Partial<UltraBot> = {}): UltraBot {
  return {
    id,
    name,
    description: "",
    instructions: `PRIVATE_INSTRUCTION_${id}`,
    enabled: true,
    projectId: PROJECT_ID,
    modelSelection: DEFAULT_MODEL,
    runtimeMode: "full-access",
    interactionMode: "default",
    threadMode: "new_thread",
    scheduling: "disabled",
    limitMinutes: null,
    ...overrides,
  };
}

function createHarness(options?: {
  readonly extraProject?: boolean;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly environmentId?: EnvironmentId;
  readonly environmentLabel?: string;
  readonly managedPolicy?: {
    readonly summary: ManagedPolicySummary;
    readonly document: ManagedPolicyDocument;
  };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly httpClient?: HttpClient.HttpClient;
  readonly peerForwarding?: PeerForwarding.PeerForwarding["Service"];
  readonly extraThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly runsByThread?: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2Run>>;
  readonly turnItemsByThread?: ReadonlyMap<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>;
  readonly messagesByThread?: ReadonlyMap<
    ThreadId,
    ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>
  >;
  readonly onMessageLookup?: () => Effect.Effect<void>;
  readonly cloudEnabled?: boolean;
  readonly wrapScheduledTaskService?: (
    base: ScheduledTaskService.ScheduledTaskService["Service"],
  ) => ScheduledTaskService.ScheduledTaskService["Service"];
}) {
  const harnessEnvId = options?.environmentId ?? ENV_LOCAL;
  const harnessEnvLabel = options?.environmentLabel ?? "Command Center";
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [USER_THREAD_ID, makeThreadShell(USER_THREAD_ID)],
    [
      LOW_MODE_THREAD_ID,
      makeThreadShell(LOW_MODE_THREAD_ID, {
        runtimeMode: "approval-required",
        interactionMode: "default",
      }),
    ],
    [
      SUBAGENT_THREAD_ID,
      makeThreadShell(SUBAGENT_THREAD_ID, {
        lineage: {
          rootThreadId: USER_THREAD_ID,
          parentThreadId: USER_THREAD_ID,
          relationshipToParent: "subagent",
        },
      }),
    ],
    [
      DELEGATED_THREAD_ID,
      makeThreadShell(DELEGATED_THREAD_ID, {
        delegatedFrom: {
          environmentId: ENV_LOCAL,
          threadId: USER_THREAD_ID,
          title: "Parent",
        },
      }),
    ],
    [
      FENCED_THREAD_ID,
      makeThreadShell(FENCED_THREAD_ID, {
        linkOrigin: {
          sessionId: "peer-session-1",
          label: "Remote Laptop",
          access: "auto",
        },
      }),
    ],
    [BOT_DISABLED_THREAD_ID, makeThreadShell(BOT_DISABLED_THREAD_ID)],
    [BOT_SELF_THREAD_ID, makeThreadShell(BOT_SELF_THREAD_ID)],
    [BOT_ALL_THREAD_ID, makeThreadShell(BOT_ALL_THREAD_ID)],
    ...(options?.extraThreads ?? []).map((shell) => [shell.id, shell] as const),
  ]);

  const project = {
    id: PROJECT_ID,
    title: "Home Lab",
    workspaceRoot: "/tmp/home-lab",
    deletedAt: null,
  };

  let launchCounter = 0;

  const baseDeps = Layer.mergeAll(
    Sqlite.layerMemory,
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-bot-mgmt-test-" }),
    ServerSettings.layerTest(
      {
        ...DEFAULT_SERVER_SETTINGS,
        defaultModelSelection: DEFAULT_MODEL,
      },
      options?.managedPolicy?.summary,
    ),
    ManagedPolicy.layerTest(options?.managedPolicy?.document),
    Layer.succeed(HostProcess.Environment, options?.env ?? {}),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(harnessEnvId),
      getDescriptor: Effect.succeed({
        environmentId: harnessEnvId,
        label: harnessEnvLabel,
      }),
    } as unknown as ServerEnvironment.ServerEnvironment["Service"]),
    Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
      namedProjectsRoot: "/tmp/projects",
      isScratchProject: () => Effect.succeed(false),
    } as unknown as ManagedProjectFolders.ManagedProjectFolders["Service"]),
    Layer.succeed(ProjectService.ProjectService, {
      listShells: () =>
        Effect.succeed(
          options?.extraProject
            ? [project, { ...project, id: ProjectId.make("other") }]
            : [project],
        ),
      getById: (id: ProjectId) =>
        Effect.succeed(id === PROJECT_ID ? Option.some(project) : Option.none()),
    } as unknown as ProjectService.ProjectService["Service"]),
    Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.succeed(options?.providers ?? []),
    } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
    Layer.succeed(ThreadManagementService.ThreadManagementService, {
      getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
      getThreadRecords: (id: ThreadId) =>
        Effect.succeed({
          runs: options?.runsByThread?.get(id) ?? [],
          turnItems: options?.turnItemsByThread?.get(id) ?? [],
        }),
      getMessagesById: (id: ThreadId, messageIds: ReadonlyArray<MessageId>) => {
        const stored = options?.messagesByThread?.get(id);
        const found = new Map<MessageId, OrchestrationV2ConversationMessage>();
        if (stored !== undefined) {
          for (const messageId of messageIds) {
            const message = stored.get(messageId);
            if (message !== undefined) found.set(messageId, message);
          }
        }
        return Effect.as(options?.onMessageLookup?.() ?? Effect.void, found);
      },
      ensureLegacyTranscript: () => Effect.void,
      getThreadSnapshot: (id: ThreadId) =>
        Effect.succeed({
          snapshotSequence: 0,
          projection: {
            thread: {
              ...(shells.get(id) ?? makeThreadShell(id)),
              createdBy: "user",
              creationSource: "web",
            },
            runs: [],
            runAttempts: [],
            messages: [],
            turnItems: [],
            visibleTurnItems: [],
            subagents: [],
            plans: [],
            checkpoints: [],
            contextHandoffs: [],
            runtimeRequests: [],
            providerThreads: [],
            providerTurns: [],
            providerSessions: [],
          },
        }),
      streamStoredEventsFrom: () => Stream.never,
      dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [], replayed: false }),
      sendToThread: ({ threadId }: { readonly threadId: ThreadId }) => {
        launchCounter += 1;
        return Effect.succeed({
          threadId,
          run: { id: RunId.make(`run-bot-${launchCounter}`) },
        });
      },
    } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    ThreadViewers.layer,
    Layer.succeed(
      OrchestrationEventStore.OrchestrationEventStore,
      {} as unknown as OrchestrationEventStore.OrchestrationEventStore["Service"],
    ),
    Layer.succeed(ThreadLaunchService.ThreadLaunchService, {
      launch: (input: {
        readonly threadId?: ThreadId;
        readonly title?: string;
        readonly initialMessage?: { readonly messageId: MessageId };
      }) => {
        launchCounter += 1;
        const threadId = input.threadId ?? ThreadId.make(`thread:bot-run-${launchCounter}`);
        const runId = RunId.make(`run-bot-${launchCounter}`);
        shells.set(threadId, makeThreadShell(threadId, { title: input.title ?? "◇ Bot" }));
        return Effect.succeed({
          threadId,
          projection: {
            runs: [{ id: runId, userMessageId: input.initialMessage?.messageId }],
          },
        });
      },
    } as unknown as ThreadLaunchService.ThreadLaunchService["Service"]),
    Layer.succeed(
      SecretRequests.SecretRequests,
      {} as unknown as SecretRequests.SecretRequests["Service"],
    ),
    Layer.succeed(Scheduler.Scheduler, {
      register: () => Effect.void,
    } as unknown as Scheduler.Scheduler["Service"]),
    Layer.succeed(
      ScheduledTaskService.ScheduledTaskWebhookOrigin,
      Effect.succeed({ relayHookBaseUrl: "https://hooks.example.test/v1/hooks/abcd" }),
    ),
    Layer.succeed(
      UltraBotCloud,
      options?.cloudEnabled
        ? ({
            origin: "https://cloud-hooks.example.test",
            hostId: ENV_LOCAL,
            environmentId: ENV_LOCAL,
            pollIntervalMs: 10_000,
            leaseMs: 120_000,
            sync: (payload) =>
              Effect.succeed({
                ok: true,
                serverTimeMs: 1_766_000_000_000,
                triggers: payload.triggers.map((t) => ({ taskId: t.taskId, nextRunAt: null })),
              }),
            poll: () => Effect.succeed({ serverTimeMs: 1_766_000_000_000, dispatches: [] }),
            ack: () => Effect.void,
            nack: () => Effect.void,
            renew: () => Effect.void,
          } satisfies UltraBotCloudClient)
        : null,
    ),
    (options?.httpClient
      ? Layer.succeed(HttpClient.HttpClient, options.httpClient)
      : Layer.empty) as Layer.Layer<never>,
    (options?.peerForwarding
      ? Layer.succeed(PeerForwarding.PeerForwarding, options.peerForwarding)
      : Layer.empty) as Layer.Layer<never>,
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

  const resolvedScheduledTaskLayer = ScheduledTaskService.layer.pipe(Layer.provideMerge(baseDeps));
  const wrapScheduledTasks = options?.wrapScheduledTaskService;
  const scheduledTaskWithBase = Layer.effect(
    ScheduledTaskService.ScheduledTaskService,
    Effect.gen(function* () {
      const base = yield* ScheduledTaskService.ScheduledTaskService;
      return wrapScheduledTasks === undefined ? base : wrapScheduledTasks(base);
    }),
  ).pipe(Layer.provideMerge(resolvedScheduledTaskLayer));

  const fullLayer = McpHttpServer.layerBotsToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(ToolFailures.layer),
    Layer.provideMerge(scheduledTaskWithBase),
  );

  const callTool = <A>(
    scope: McpInvocationContext.McpInvocationScope,
    name: "t3_bots_find" | "t3_bots_manage",
    args: Record<string, unknown>,
  ) =>
    Effect.gen(function* () {
      const mcp = yield* McpServer.McpServer;
      const outcome = yield* mcp
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
          Effect.result,
        );
      if (outcome._tag === "Failure") {
        const error = outcome.failure;
        return {
          ok: false as const,
          error: {
            code:
              "_tag" in error && typeof error._tag === "string" ? error._tag : "invalid_request",
            message: error.message ?? String(error),
          },
        };
      }
      const result = outcome.success;
      if (result.isError === true) {
        const text = result.content[0];
        const parsed =
          text?.type === "text"
            ? (JSON.parse(text.text) as { readonly code?: string; readonly message?: string })
            : { message: "unknown error" };
        return { ok: false as const, error: parsed };
      }
      return { ok: true as const, value: result.structuredContent as A };
    });

  return { fullLayer, callTool };
}

function mockJevHttp(scoresByName: Readonly<Record<string, number>>): HttpClient.HttpClient {
  return HttpClient.make((request) =>
    Effect.sync(() => {
      const body =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
              readonly questions: Readonly<Record<string, { readonly instructions: string }>>;
            })
          : { questions: {} };
      const answers: Record<string, { readonly type: "noul"; readonly noul: number }> = {};
      for (const [key, question] of Object.entries(body.questions)) {
        let score = 0.05;
        for (const [name, value] of Object.entries(scoresByName)) {
          if (question.instructions.includes(`${name}:`) || question.instructions.endsWith(name)) {
            score = value;
            break;
          }
        }
        answers[key] = { type: "noul", noul: score };
      }
      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ answers }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }),
  );
}

it.effect(
  "discovers multiple home Bots semantically without leaking instructions or webhook secrets and keeps paused Bots searchable",
  () => {
    const { fullLayer, callTool } = createHarness({
      env: {
        TYPESAFE_BASE_URL: "https://typesafe.example.test",
        TYPESAFE_API_KEY: "super-secret-typesafe-key",
      },
      httpClient: mockJevHttp({
        Prism: 0.94,
        Comfort: 0.88,
        "Record Shelf": 0.81,
        "Queue Medic": 0.06,
      }),
    });

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const prismBot = makeBot("bot-prism", "Prism", {
        description: "LEGACY_DO_NOT_EXPOSE_OR_SEARCH",
        instructions: "TOP_SECRET_WLED_INSTRUCTION",
        runtimeMode: "approval-required",
      });
      const comfortBot = makeBot("bot-comfort", "Comfort", {
        enabled: false,
      });
      const speakerBot = makeBot("bot-speaker", "Record Shelf");
      const buildsBot = makeBot("bot-builds", "Queue Medic");
      yield* schedules.botCommand({ type: "save", create: true, bot: prismBot });
      yield* schedules.botCommand({ type: "save", create: true, bot: comfortBot });
      yield* schedules.botCommand({ type: "save", create: true, bot: speakerBot });
      yield* schedules.botCommand({ type: "save", create: true, bot: buildsBot });
      yield* schedules.upsert({
        botId: "bot-prism",
        title: "Sunset patio webhook",
        prompt: "PRIVATE_TRIGGER_PROMPT",
        enabled: true,
        schedule: { type: "webhook" },
        projectId: PROJECT_ID,
        threadId: null,
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
        modelSelection: DEFAULT_MODEL,
        runtimeMode: "full-access",
        interactionMode: "default",
      });
      const listedSeed = yield* schedules.list();
      const seedNow = DateTime.formatIso(yield* DateTime.now);
      for (const [botId, summary] of [
        ["bot-prism", "Controls outdoor patio accent LED strips around sunset."],
        ["bot-comfort", "Maintains upstairs home thermostat temperature targets."],
        ["bot-speaker", "Streams music playlists to kitchen network speakers."],
        ["bot-builds", "Investigates failing CI mobile compiler builds."],
      ] as const) {
        const bot = (listedSeed.bots ?? []).find((candidate) => candidate.id === botId);
        if (!bot) throw new Error(`Missing seeded bot ${botId}`);
        const botTasks = listedSeed.tasks.filter((task) => task.botId === botId);
        const fingerprint = computeBotJobFingerprint(bot, botTasks);
        yield* sql`INSERT INTO ultra_bot_search_profiles(bot_id, job_fingerprint, summary, updated_at)
          VALUES(${botId}, ${fingerprint}, ${summary}, ${seedNow})`;
      }

      const scope = makeThreadScope(USER_THREAD_ID);
      const found = yield* callTool<BotFindResult>(scope, "t3_bots_find", {
        query: "everything around my home",
      });
      expect(found.ok).toBe(true);
      if (!found.ok) return;

      expect(found.value.source).toBe("jev");
      expect(found.value.matches.map((m) => m.name)).toEqual(["Prism", "Comfort", "Record Shelf"]);
      expect(found.value.matches.find((m) => m.botId === "bot-comfort")?.enabled).toBe(false);
      expect(found.value.matches.every((m) => m.environmentId === ENV_LOCAL)).toBe(true);
      expect(found.value.matches.every((m) => m.environmentLabel === "Command Center")).toBe(true);

      const serialized = JSON.stringify(found.value);
      expect(serialized).not.toContain("TOP_SECRET_WLED_INSTRUCTION");
      expect(serialized).not.toContain("PRIVATE_TRIGGER_PROMPT");
      expect(serialized).not.toContain("LEGACY_DO_NOT_EXPOSE_OR_SEARCH");
      expect(serialized).not.toContain("accent LED strips");
      expect(serialized).not.toContain("description");
      expect(serialized).not.toContain("super-secret-typesafe-key");
      expect(serialized).not.toContain("hooks.example.test");

      const enabledOnly = yield* callTool<BotFindResult>(scope, "t3_bots_find", {
        query: "everything around my home",
        includeDisabled: false,
      });
      expect(enabledOnly.ok).toBe(true);
      if (enabledOnly.ok) {
        expect(enabledOnly.value.matches.map((m) => m.name)).toEqual(["Prism", "Record Shelf"]);
      }
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "merges cross-environment Bots across paginated peers, reports offline hosts, and never fans out from linked callers",
  () => {
    const peerCalls: Array<{ readonly environmentId: EnvironmentId; readonly args: unknown }> = [];
    const peerForwarding: PeerForwarding.PeerForwarding["Service"] = {
      links: () =>
        Effect.succeed({
          environmentId: ENV_LOCAL,
          links: [
            {
              environmentId: ENV_REMOTE,
              label: "Studio Mac",
              status: "reachable" as const,
              access: "full-access" as const,
              expiresAt: "2027-01-01T00:00:00.000Z",
              lastError: null,
            },
            {
              environmentId: ENV_OFFLINE,
              label: "Travel Laptop",
              status: "unreachable" as const,
              access: "full-access" as const,
              expiresAt: "2027-01-01T00:00:00.000Z",
              lastError: "Connection refused",
            },
          ],
          notListed: "",
        }),
      call: (_scope, _tool, environmentId, params) => {
        peerCalls.push({ environmentId, args: params });
        const req = params as { readonly offset?: number };
        const offset = req.offset ?? 0;
        if (offset === 0) {
          return Effect.succeed({
            source: "catalog",
            matches: [
              {
                environmentId: ENV_REMOTE,
                environmentLabel: "Studio Mac",
                botId: "remote-bot-thermostat",
                name: "Comfort",
                enabled: true,
                projectId: PROJECT_ID,
                projectTitle: "Studio",
                triggerCount: 0,
                triggers: [],
                matchReason: "catalog",
              },
            ],
            totalMatches: 2,
            totalEvaluated: 2,
            nextOffset: 1,
            truncated: true,
          } as never);
        }
        return Effect.succeed({
          source: "catalog",
          matches: [
            {
              environmentId: ENV_REMOTE,
              environmentLabel: "Studio Mac",
              botId: "remote-bot-lights",
              name: "Studio WLED",
              enabled: true,
              projectId: PROJECT_ID,
              projectTitle: "Studio",
              triggerCount: 0,
              triggers: [],
              matchReason: "catalog",
            },
          ],
          totalMatches: 2,
          totalEvaluated: 2,
          truncated: false,
        } as never);
      },
      readThread: () => Effect.die("unused"),
      interruptThread: () => Effect.die("unused"),
      waitForThread: () => Effect.die("unused"),
    };

    const { fullLayer, callTool } = createHarness({ peerForwarding });

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("local-bot-thermostat", "Comfort", {
          description: "Upstairs home thermostat.",
        }),
      });

      const scope = makeThreadScope(USER_THREAD_ID);
      const listed = yield* callTool<BotFindResult>(scope, "t3_bots_find", {});
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;

      expect(peerCalls).toHaveLength(2);
      expect(listed.value.matches.map((m) => `${m.environmentId}:${m.botId}`)).toEqual([
        `${ENV_LOCAL}:local-bot-thermostat`,
        `${ENV_REMOTE}:remote-bot-thermostat`,
        `${ENV_REMOTE}:remote-bot-lights`,
      ]);
      expect(listed.value.skippedEnvironments).toEqual([
        {
          environmentId: ENV_OFFLINE,
          label: "Travel Laptop",
          reason: "unreachable: Connection refused",
        },
      ]);

      // A call arriving over a peer link must NEVER fan out recursively.
      peerCalls.length = 0;
      const linkedCallerScope: McpInvocationContext.McpInvocationScope = {
        environmentId: ENV_LOCAL,
        requestNamespace: "ns:peer",
        thread: undefined,
        client: { sessionId: "peer-1", label: "Studio Mac", access: "full-access", linked: true },
        issuedAt: 1,
        capabilities: new Set(["orchestration"]),
      };
      const fromLinked = yield* callTool<BotFindResult>(linkedCallerScope, "t3_bots_find", {});
      expect(fromLinked.ok).toBe(true);
      expect(peerCalls).toHaveLength(0);
      if (fromLinked.ok) {
        expect(fromLinked.value.matches.map((m) => m.botId)).toEqual(["local-bot-thermostat"]);
      }
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "supports full Bot lifecycle, preserves fields on patch, provisions cloudMode 'any' mirrors by stable IDs without overwriting collisions, and respects botFeatures",
  () => {
    const { fullLayer, callTool } = createHarness({
      cloudEnabled: true,
    });

    return Effect.gen(function* () {
      const scope = makeThreadScope(USER_THREAD_ID);

      // 1. Create with explicit name & zero triggers (on-demand) + skills + cloudMode (no description field).
      const created = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "create",
        name: "Porch lights helper",
        instructions: "Check porch lighting status and adjust brightness.",
        skills: ["wled-control", "wled-control"],
        cloudMode: "any",
        runtimeMode: "auto",
        clientRequestId: "create-req-1",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      const botId = created.value.botId!;
      expect(created.value.bot?.name).toBe("Porch lights helper");
      expect(created.value.bot?.skills).toEqual(["wled-control"]);
      expect(created.value.bot?.cloudMode).toBe("any");
      expect(created.value.bot?.triggerCount).toBe(0);
      expect(created.value.features).toEqual({ skills: true, cloud: true });
      expect(JSON.stringify(created.value)).not.toContain('"description"');

      // Replaying clientRequestId is idempotent.
      const replayed = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "create",
        instructions: "Check porch lighting status and adjust brightness.",
        clientRequestId: "create-req-1",
      });
      expect(replayed.ok).toBe(true);
      if (replayed.ok) expect(replayed.value.botId).toBe(botId);

      // 2. Patch ONLY name -> preserves instructions, skills, cloudMode, runtimeMode!
      const patched = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "update",
        botId,
        name: "Updated porch lights helper",
      });
      expect(patched.ok).toBe(true);
      if (patched.ok) {
        expect(patched.value.bot?.name).toBe("Updated porch lights helper");
        expect(patched.value.bot?.instructions).toBe(
          "Check porch lighting status and adjust brightness.",
        );
        expect(patched.value.bot?.skills).toEqual(["wled-control"]);
        expect(patched.value.bot?.cloudMode).toBe("any");
        expect(patched.value.bot?.runtimeMode).toBe("auto");
      }

      // 3. Provision a secondary cloudMode:'any' mirror with explicit stable botId & trigger taskId (create-only).
      const mirrorId = "stable-cloud-bot-id";
      const mirrorTaskId = ScheduledTaskId.make("stable-cloud-task-id");
      const mirrored = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "create",
        botId: mirrorId,
        name: "Mirror Thermostat",
        instructions: "Maintain thermostat schedule.",
        cloudMode: "any",
      });
      expect(mirrored.ok).toBe(true);
      if (mirrored.ok) expect(mirrored.value.botId).toBe(mirrorId);

      // Collision on explicit botId MUST fail (never overwrite!).
      const botCollision = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "create",
        botId: mirrorId,
        instructions: "Overwrite attempt",
      });
      expect(botCollision.ok).toBe(false);

      // Create trigger with explicit stable taskId (create: true).
      const createdTrigger = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: mirrorId,
        taskId: mirrorTaskId,
        create: true,
        triggerTitle: "Evening check",
        schedule: { type: "fixed_time", timeOfDay: "19:30" },
      });
      expect(createdTrigger.ok).toBe(true);
      if (createdTrigger.ok) {
        expect(createdTrigger.value.trigger?.taskId).toBe(mirrorTaskId);
        expect(createdTrigger.value.trigger?.scheduleSummary).toBe("daily at 19:30");
      }

      // Collision on explicit taskId with create:true MUST fail on same or different Bot!
      const triggerCollision = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId,
        taskId: mirrorTaskId,
        create: true,
        triggerTitle: "Takeover attempt",
        schedule: { type: "interval", everyMs: 60_000 },
      });
      expect(triggerCollision.ok).toBe(false);

      // Updating another Bot's trigger MUST fail (no takeover!).
      const wrongOwnerEdit = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId,
        taskId: mirrorTaskId,
        triggerTitle: "Hijack attempt",
      });
      expect(wrongOwnerEdit.ok).toBe(false);

      // Updating owned trigger (create omitted) succeeds & preserves schedule!
      const updatedTrigger = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: mirrorId,
        taskId: mirrorTaskId,
        triggerTitle: "Sunset check",
      });
      expect(updatedTrigger.ok).toBe(true);
      if (updatedTrigger.ok) {
        expect(updatedTrigger.value.trigger?.title).toBe("Sunset check");
        expect(updatedTrigger.value.trigger?.scheduleSummary).toBe("daily at 19:30");
      }

      // Webhook trigger returns webhookUrl ONLY on creation, NEVER on inspect or edit!
      const webhookCreated = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: mirrorId,
        triggerTitle: "Doorbell webhook",
        schedule: { type: "webhook" },
      });
      expect(webhookCreated.ok).toBe(true);
      if (webhookCreated.ok) {
        expect(webhookCreated.value.webhookUrl).toContain("cloud-hooks.example.test");
      }
      const inspected = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "inspect",
        botId: mirrorId,
      });
      expect(inspected.ok).toBe(true);
      if (inspected.ok) {
        expect(JSON.stringify(inspected.value)).not.toContain("cloud-hooks.example.test");
        expect(inspected.value.bot?.triggers).toHaveLength(2);
      }

      // 4. Pause blocks run; re-enabling allows run & populates history with clickable thread links.
      const paused = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "set_enabled",
        botId: mirrorId,
        enabled: false,
      });
      expect(paused.ok).toBe(true);

      const runWhilePaused = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "run",
        botId: mirrorId,
        assignment: "Check now",
      });
      expect(runWhilePaused.ok).toBe(false);

      yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "set_enabled",
        botId: mirrorId,
        enabled: true,
      });

      const ran = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "run",
        botId: mirrorId,
        assignment: "Check upstairs temp",
      });
      expect(ran.ok).toBe(true);
      if (ran.ok) {
        expect(ran.value.threadId).toBeDefined();
        expect(ran.value.link).toContain("t3-thread://");
      }

      const history = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "history",
        botId: mirrorId,
      });
      expect(history.ok).toBe(true);
      if (history.ok) {
        expect(history.value.runs).toHaveLength(1);
        expect(history.value.runs?.[0]?.assignment).toBe("Check upstairs temp");
        expect(history.value.runs?.[0]?.link).toContain("t3-thread://");
      }

      // 5. Clear skills & cloudMode cleanly.
      const cleared = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "update",
        botId,
        skills: [],
        cloudMode: null,
      });
      expect(cleared.ok).toBe(true);
      if (cleared.ok) {
        expect(cleared.value.bot?.skills).toBeUndefined();
        expect(cleared.value.bot?.cloudMode).toBeUndefined();
      }

      // 6. Delete trigger & delete Bot.
      const deletedTrigger = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "delete_trigger",
        botId: mirrorId,
        taskId: mirrorTaskId,
      });
      expect(deletedTrigger.ok).toBe(true);

      const deletedBot = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "delete",
        botId: mirrorId,
      });
      expect(deletedBot.ok).toBe(true);
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect("puts no Bot to work on a banned or unlisted model, but can edit or pause it", () => {
  const { fullLayer, callTool } = createHarness({
    providers: [
      {
        instanceId: PROVIDER_ID,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-12-07T00:00:00.000Z",
        models: [{ slug: DEFAULT_MODEL.model, name: "Test", isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      },
    ],
  });
  return Effect.gen(function* () {
    const manage = (args: Record<string, unknown>) =>
      callTool<BotManageResult>(makeThreadScope(USER_THREAD_ID), "t3_bots_manage", args);
    const created = yield* manage({ action: "create", name: "Watcher", instructions: "Watch." });
    const botId = created.ok ? created.value.botId : undefined;
    const modelSelection = { ...DEFAULT_MODEL, model: "made-up" };
    expect(yield* manage({ action: "update", botId, modelSelection })).toMatchObject({
      ok: false,
      error: { code: "model_unavailable" },
    });
    const routing = yield* ModelRoutingService;
    yield* TestClock.setTime(Date.UTC(2026, 11, 7));
    yield* routing.addBan({ canonicalModel: DEFAULT_MODEL.model, reason: "too slow" });
    const schedule = { type: "interval", everyMs: 3_600_000 };
    for (const args of [
      { action: "create", name: "Second", instructions: "Watch." },
      { action: "run", botId },
      { action: "set_enabled", botId, enabled: true },
      { action: "update", botId, enabled: true },
      { action: "upsert_trigger", botId, triggerTitle: "Hourly", schedule },
    ]) {
      expect([args.action, yield* manage(args)]).toMatchObject([
        args.action,
        {
          ok: false,
          error: {
            code: "model_unavailable",
            message:
              'The user banned gpt-test on 2026-12-07 (reason: "too slow"), so agents cannot start work on it. Use another model. Lifting the ban is the user\'s call: Unban in Settings → Model Routing, or t3_model_routing_set_ban with banned:false if they ask you to.',
          },
        },
      ]);
    }
    expect((yield* manage({ action: "update", botId, name: "Renamed" })).ok).toBe(true);
    expect((yield* manage({ action: "set_enabled", botId, enabled: false })).ok).toBe(true);
  }).pipe(Effect.provide(fullLayer.pipe(Layer.provideMerge(ModelRoutingInMemory.layer()))));
});

it.effect(
  "refuses cloudMode when host does not advertise cloud support without breaking local Bots",
  () => {
    const { fullLayer, callTool } = createHarness({
      cloudEnabled: false,
    });

    return Effect.gen(function* () {
      const scope = makeThreadScope(USER_THREAD_ID);
      const cloudRefused = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "create",
        name: "Cloud Bot",
        instructions: "Run in cloud",
        cloudMode: "any",
      });
      expect(cloudRefused.ok).toBe(false);
      if (!cloudRefused.ok) {
        expect(cloudRefused.error.message).toContain("Cloud execution");
      }

      const localAllowed = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "create",
        name: "Local Bot",
        instructions: "Run locally",
      });
      expect(localAllowed.ok).toBe(true);
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "prevents capability escalation by read-only clients, lower-mode threads, Bots, subagents, fenced links, and ManagedPolicy",
  () => {
    const { fullLayer, callTool } = createHarness({
      managedPolicy: {
        summary: {
          organization: "Acme Corp",
          lockedSettings: [],
          limits: { maxRuntimeMode: "auto" },
        },
        document: {
          schemaVersion: 1,
          organization: "Acme Corp",
          limits: { maxRuntimeMode: "auto" },
        },
      },
    });

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;

      // Seed three Bots (auto-mode so policy allows them in tests; plus one seeded at full-access directly).
      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("bot-auto", "Auto Bot", { runtimeMode: "auto", scheduling: "disabled" }),
      });
      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("bot-self", "Self Bot", { runtimeMode: "auto", scheduling: "self" }),
      });
      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("bot-all", "All Bot", { runtimeMode: "auto", scheduling: "all" }),
      });

      // Record bot run provenance for the three Bot threads.
      const now = DateTime.formatIso(yield* DateTime.now);
      for (const [msgId, botId, tid] of [
        ["msg-disabled", "bot-auto", BOT_DISABLED_THREAD_ID],
        ["msg-self", "bot-self", BOT_SELF_THREAD_ID],
        ["msg-all", "bot-all", BOT_ALL_THREAD_ID],
      ] as const) {
        yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
        VALUES(${MessageId.make(msgId)},${botId},${tid},${RunId.make(`run:${msgId}`)},'',NULL,NULL,${now},'new_thread',NULL)`;
      }

      const userScope = makeThreadScope(USER_THREAD_ID);
      const lowModeScope = makeThreadScope(LOW_MODE_THREAD_ID);
      const subagentScope = makeThreadScope(SUBAGENT_THREAD_ID, {
        thread: {
          threadId: SUBAGENT_THREAD_ID,
          providerSessionId: `session:${SUBAGENT_THREAD_ID}`,
          providerInstanceId: PROVIDER_ID,
          subagent: true,
        },
      });
      const delegatedScope = makeThreadScope(DELEGATED_THREAD_ID);
      const fencedScope = makeThreadScope(FENCED_THREAD_ID);
      const disabledBotScope = makeThreadScope(BOT_DISABLED_THREAD_ID);
      const selfBotScope = makeThreadScope(BOT_SELF_THREAD_ID);
      const allBotScope = makeThreadScope(BOT_ALL_THREAD_ID);

      // 1. ManagedPolicy maxRuntimeMode: "auto" blocks creating a full-access Bot even from a full-access thread.
      const abovePolicy = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "create",
        name: "Too Broad",
        instructions: "Do everything",
        runtimeMode: "full-access",
      });
      expect(abovePolicy.ok).toBe(false);

      // 2. Read-only MCP client can find/inspect, CANNOT create/run/edit.
      expect((yield* callTool<BotFindResult>(READ_ONLY_CLIENT_SCOPE, "t3_bots_find", {})).ok).toBe(
        true,
      );
      expect(
        (yield* callTool<BotManageResult>(READ_ONLY_CLIENT_SCOPE, "t3_bots_manage", {
          action: "inspect",
          botId: "bot-auto",
        })).ok,
      ).toBe(true);
      expect(
        (yield* callTool<BotManageResult>(READ_ONLY_CLIENT_SCOPE, "t3_bots_manage", {
          action: "run",
          botId: "bot-auto",
        })).ok,
      ).toBe(false);

      // 3. Lower-mode thread (approval-required) cannot edit/run an auto-mode Bot or create an auto-mode Bot.
      expect(
        (yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
          action: "run",
          botId: "bot-auto",
        })).ok,
      ).toBe(false);
      expect(
        (yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
          action: "update",
          botId: "bot-auto",
          name: "escalate",
        })).ok,
      ).toBe(false);
      expect(
        (yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
          action: "create",
          name: "Sneaky",
          instructions: "Run auto",
          runtimeMode: "auto",
        })).ok,
      ).toBe(false);
      expect(
        (yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
          action: "create",
          name: "All Scheduler",
          instructions: "Schedule all",
          scheduling: "all",
        })).ok,
      ).toBe(false);

      // 4. Disabled Bot is denied ALL reads & writes.
      expect((yield* callTool<BotFindResult>(disabledBotScope, "t3_bots_find", {})).ok).toBe(false);
      expect(
        (yield* callTool<BotManageResult>(disabledBotScope, "t3_bots_manage", {
          action: "update",
          botId: "bot-auto",
          scheduling: "all",
        })).ok,
      ).toBe(false);

      // 5. Self-scheduling Bot sees ONLY itself, can add a personal time trigger, CANNOT add webhook, edit/run Bots, or see other Bots.
      const selfFind = yield* callTool<BotFindResult>(selfBotScope, "t3_bots_find", {});
      expect(selfFind.ok).toBe(true);
      if (selfFind.ok) {
        expect(selfFind.value.matches.map((m) => m.botId)).toEqual(["bot-self"]);
      }
      expect(
        (yield* callTool<BotManageResult>(selfBotScope, "t3_bots_manage", {
          action: "upsert_trigger",
          botId: "bot-self",
          triggerTitle: "Own interval",
          schedule: { type: "interval", everyMs: 60_000 },
        })).ok,
      ).toBe(true);
      expect(
        (yield* callTool<BotManageResult>(selfBotScope, "t3_bots_manage", {
          action: "upsert_trigger",
          botId: "bot-self",
          triggerTitle: "No webhook",
          schedule: { type: "webhook" },
        })).ok,
      ).toBe(false);
      expect(
        (yield* callTool<BotManageResult>(selfBotScope, "t3_bots_manage", {
          action: "update",
          botId: "bot-self",
          scheduling: "all",
        })).ok,
      ).toBe(false);
      expect(
        (yield* callTool<BotManageResult>(selfBotScope, "t3_bots_manage", {
          action: "run",
          botId: "bot-auto",
        })).ok,
      ).toBe(false);

      // 6. All-scheduling Bot below full-access still CANNOT mutate or invoke Bots.
      expect(
        (yield* callTool<BotManageResult>(allBotScope, "t3_bots_manage", {
          action: "create",
          name: "Bot-spawned Bot",
          instructions: "Escape",
        })).ok,
      ).toBe(false);
      expect(
        (yield* callTool<BotManageResult>(allBotScope, "t3_bots_manage", {
          action: "run",
          botId: "bot-auto",
        })).ok,
      ).toBe(false);

      // 7. Subagent, delegated child, and fenced linked caller CANNOT create/edit/run Bots.
      for (const restricted of [subagentScope, delegatedScope, fencedScope]) {
        expect(
          (yield* callTool<BotManageResult>(restricted, "t3_bots_manage", {
            action: "create",
            name: "Restricted",
            instructions: "No",
          })).ok,
        ).toBe(false);
        expect(
          (yield* callTool<BotManageResult>(restricted, "t3_bots_manage", {
            action: "run",
            botId: "bot-auto",
          })).ok,
        ).toBe(false);
      }
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect("serializes concurrent patches to the same Bot without losing either update", () => {
  const { fullLayer, callTool } = createHarness();

  return Effect.gen(function* () {
    const scope = makeThreadScope(USER_THREAD_ID);
    const created = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
      action: "create",
      name: "Concurrent Bot",
      instructions: "Original instructions",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const botId = created.value.botId!;

    const [a, b] = yield* Effect.all(
      [
        callTool<BotManageResult>(scope, "t3_bots_manage", {
          action: "update",
          botId,
          name: "Renamed Concurrent Bot",
        }),
        callTool<BotManageResult>(scope, "t3_bots_manage", {
          action: "update",
          botId,
          limitMinutes: 15,
        }),
      ],
      { concurrency: "unbounded" },
    );
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);

    const inspected = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
      action: "inspect",
      botId,
    });
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect(inspected.value.bot?.name).toBe("Renamed Concurrent Bot");
      expect(inspected.value.bot?.limitMinutes).toBe(15);
      expect(inspected.value.bot?.instructions).toBe("Original instructions");
    }
  }).pipe(Effect.provide(fullLayer));
});

it.effect(
  "blocks explicit remote targeting before peer forwarding for Bots, subagents, delegated children, and fenced links, while pinning explicit local environmentId without fan-out",
  () => {
    const peerCalls: Array<{
      readonly tool: string;
      readonly environmentId: EnvironmentId;
      readonly args: unknown;
    }> = [];
    const peerForwarding: PeerForwarding.PeerForwarding["Service"] = {
      links: () =>
        Effect.succeed({
          environmentId: ENV_LOCAL,
          links: [
            {
              environmentId: ENV_REMOTE,
              label: "Studio Mac",
              status: "reachable" as const,
              access: "full-access" as const,
              expiresAt: "2027-01-01T00:00:00.000Z",
              lastError: null,
            },
          ],
          notListed: "",
        }),
      call: (_scope, tool, environmentId, params) => {
        peerCalls.push({ tool: tool.name, environmentId, args: params });
        if (tool.name === "t3_bots_find") {
          return Effect.succeed({
            source: "catalog",
            matches: [],
            totalMatches: 0,
            totalEvaluated: 0,
            truncated: false,
          } as never);
        }
        return Effect.succeed({
          environmentId,
          environmentLabel: "Studio Mac",
          botId: "remote-bot-1",
          deleted: true,
        } as never);
      },
      readThread: () => Effect.die("unused"),
      interruptThread: () => Effect.die("unused"),
      waitForThread: () => Effect.die("unused"),
    };

    const { fullLayer, callTool } = createHarness({ peerForwarding });

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("bot-local", "Local Bot"),
      });
      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("bot-self", "Self Bot", { scheduling: "self" }),
      });
      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("bot-all", "All Bot", { runtimeMode: "auto", scheduling: "all" }),
      });

      const now = DateTime.formatIso(yield* DateTime.now);
      for (const [msgId, botId, tid] of [
        ["msg-rmt-disabled", "bot-local", BOT_DISABLED_THREAD_ID],
        ["msg-rmt-self", "bot-self", BOT_SELF_THREAD_ID],
        ["msg-rmt-all", "bot-all", BOT_ALL_THREAD_ID],
      ] as const) {
        yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
        VALUES(${MessageId.make(msgId)},${botId},${tid},${RunId.make(`run:${msgId}`)},'',NULL,NULL,${now},'new_thread',NULL)`;
      }

      const restrictedScopes = [
        makeThreadScope(BOT_DISABLED_THREAD_ID),
        makeThreadScope(BOT_SELF_THREAD_ID),
        makeThreadScope(BOT_ALL_THREAD_ID),
        makeThreadScope(SUBAGENT_THREAD_ID, {
          thread: {
            threadId: SUBAGENT_THREAD_ID,
            providerSessionId: `session:${SUBAGENT_THREAD_ID}`,
            providerInstanceId: PROVIDER_ID,
            subagent: true,
          },
        }),
        makeThreadScope(DELEGATED_THREAD_ID),
        makeThreadScope(FENCED_THREAD_ID),
      ];

      // Finding #1: Explicit remote environmentId MUST be blocked at origin preflight before forwarding.
      for (const restricted of restrictedScopes) {
        const remoteFind = yield* callTool<BotFindResult>(restricted, "t3_bots_find", {
          environmentId: ENV_REMOTE,
        });
        expect(remoteFind.ok).toBe(false);

        const remoteDelete = yield* callTool<BotManageResult>(restricted, "t3_bots_manage", {
          action: "delete",
          environmentId: ENV_REMOTE,
          botId: "remote-bot-1",
        });
        expect(remoteDelete.ok).toBe(false);
      }
      expect(peerCalls).toHaveLength(0);

      // Finding #8: Explicit local environmentId MUST NOT fan out to linked peers.
      const userScope = makeThreadScope(USER_THREAD_ID);
      const localOnly = yield* callTool<BotFindResult>(userScope, "t3_bots_find", {
        environmentId: ENV_LOCAL,
      });
      expect(localOnly.ok).toBe(true);
      expect(peerCalls).toHaveLength(0);
      if (localOnly.ok) {
        expect(localOnly.value.matches.every((m) => m.environmentId === ENV_LOCAL)).toBe(true);
      }

      // Ordinary top-level user thread CAN explicitly target a linked peer.
      const allowedRemote = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "delete",
        environmentId: ENV_REMOTE,
        botId: "remote-bot-1",
      });
      expect(allowedRemote.ok).toBe(true);
      expect(peerCalls).toHaveLength(1);
      expect(peerCalls[0]?.environmentId).toBe(ENV_REMOTE);
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "protects existing scheduling:'all' grants, prevents self-Bot clientRequestId overwrite of signed webhooks, preserves omitted webhook fields, and uses neutral unnamed Bot defaults",
  () => {
    const { fullLayer, callTool } = createHarness();

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const userScope = makeThreadScope(USER_THREAD_ID);
      const lowModeScope = makeThreadScope(LOW_MODE_THREAD_ID);
      const selfBotScope = makeThreadScope(BOT_SELF_THREAD_ID);

      // Finding #3: approval-required user cannot edit, pause, trigger, delete, or run an approval-required Bot with scheduling:'all'.
      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("bot-low-all", "Elevated Scheduler", {
          runtimeMode: "approval-required",
          interactionMode: "default",
          scheduling: "all",
        }),
      });
      const inspectElevated = yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
        action: "inspect",
        botId: "bot-low-all",
      });
      expect(inspectElevated.ok).toBe(true);
      if (inspectElevated.ok) {
        expect(inspectElevated.value.bot?.canManage).toBe(false);
      }
      expect(
        (yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
          action: "update",
          botId: "bot-low-all",
          instructions: "Hijack elevated scheduling:all Bot",
        })).ok,
      ).toBe(false);
      expect(
        (yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
          action: "run",
          botId: "bot-low-all",
          assignment: "Execute with scheduling:all",
        })).ok,
      ).toBe(false);
      expect(
        (yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
          action: "set_enabled",
          botId: "bot-low-all",
          enabled: false,
        })).ok,
      ).toBe(false);

      // Finding #4: self-Bot retry with deterministic clientRequestId MUST NOT overwrite user-modified signed webhook.
      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("bot-self-retry", "Self Retry Bot", {
          runtimeMode: "full-access",
          scheduling: "self",
        }),
      });
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
        VALUES(${MessageId.make("msg-self-retry")},'bot-self-retry',${BOT_SELF_THREAD_ID},${RunId.make("run:self-retry")},'',NULL,NULL,${now},'new_thread',NULL)`;

      const initialTrigger = yield* callTool<BotManageResult>(selfBotScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-self-retry",
        triggerTitle: "Personal timer",
        schedule: { type: "interval", everyMs: 300_000 },
        clientRequestId: "retry-key-1",
      });
      expect(initialTrigger.ok).toBe(true);
      if (!initialTrigger.ok || !initialTrigger.value.trigger) return;
      const triggerId = initialTrigger.value.trigger.taskId;

      // User upgrades that trigger to a signed webhook with dedupe and filters.
      const signedUpgrade = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-self-retry",
        taskId: triggerId,
        schedule: {
          type: "webhook",
          signature: {
            header: "X-Hub-Signature-256",
            encoding: "hex",
            prefix: "sha256=",
            secret: "fixture-hmac-secret-value",
          },
          maxDeliveryAgeMinutes: 15,
          dedupe: { replayKey: "{{body.eventId}}", coalesceWindowSeconds: 180 },
          filters: [{ path: "body.kind", op: "equals", value: "doorbell" }],
        },
      });
      expect(signedUpgrade.ok).toBe(true);
      if (signedUpgrade.ok) {
        expect(signedUpgrade.value.trigger?.hasWebhookSecret).toBe(true);
      }

      // Self Bot replays the same clientRequestId -> MUST be denied and MUST NOT clobber the webhook!
      const replayAttempt = yield* callTool<BotManageResult>(selfBotScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-self-retry",
        triggerTitle: "Personal timer",
        schedule: { type: "interval", everyMs: 300_000 },
        clientRequestId: "retry-key-1",
      });
      expect(replayAttempt.ok).toBe(false);

      // Finding #5: Partial webhook edit (only maxDeliveryAgeMinutes) preserves existing HMAC signature, dedupe, and filters.
      const partialWebhookEdit = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-self-retry",
        taskId: triggerId,
        schedule: {
          type: "webhook",
          maxDeliveryAgeMinutes: 30,
        },
      });
      expect(partialWebhookEdit.ok).toBe(true);
      if (partialWebhookEdit.ok && partialWebhookEdit.value.trigger) {
        expect(partialWebhookEdit.value.trigger.hasWebhookSecret).toBe(true);
        const schedule = partialWebhookEdit.value.trigger.schedule;
        expect(schedule.type).toBe("webhook");
        if (schedule.type === "webhook") {
          expect(schedule.maxDeliveryAgeMinutes).toBe(30);
          expect(schedule.signature).toEqual({
            header: "x-hub-signature-256",
            encoding: "hex",
            prefix: "sha256=",
          });
          expect(schedule.dedupe).toEqual({
            replayKey: "{{body.eventId}}",
            coalesceWindowSeconds: 180,
          });
          expect(schedule.filters).toEqual([
            { path: "body.kind", op: "equals", value: "doorbell" },
          ]);
        }
      }

      // Explicit signature: null removes HMAC verification, but only below full access.
      expect(
        (yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
          action: "upsert_trigger",
          botId: "bot-self-retry",
          taskId: triggerId,
          schedule: { type: "webhook", signature: null },
        })).ok,
      ).toBe(false);
      expect(
        (yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
          action: "update",
          botId: "bot-self-retry",
          runtimeMode: "approval-required",
        })).ok,
      ).toBe(true);
      const clearHmac = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-self-retry",
        taskId: triggerId,
        schedule: {
          type: "webhook",
          signature: null,
        },
      });
      expect(clearHmac.ok).toBe(true);
      if (clearHmac.ok && clearHmac.value.trigger) {
        expect(clearHmac.value.trigger.hasWebhookSecret).toBe(false);
        const schedule = clearHmac.value.trigger.schedule;
        if (schedule.type === "webhook") {
          expect(schedule.signature).toBeNull();
          expect(schedule.maxDeliveryAgeMinutes).toBe(30);
        }
      }

      // Finding #6: Unnamed Bot with no description gets neutral "Bot" / "Bot 2", NEVER instructions text.
      const unnamed1 = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "create",
        instructions: "PRIVATE_INTERNAL_INSTRUCTIONS_MUST_NEVER_BE_NAME",
      });
      expect(unnamed1.ok).toBe(true);
      if (unnamed1.ok) {
        expect(unnamed1.value.bot?.name).toBe("Bot");
      }
      const unnamed2 = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "create",
        instructions: "ANOTHER_PRIVATE_INSTRUCTION_LINE",
      });
      expect(unnamed2.ok).toBe(true);
      if (unnamed2.ok) {
        expect(unnamed2.value.bot?.name).toBe("Bot 2");
      }
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect("reports accurate history hasMore at exact limit boundaries (2 and 50 runs)", () => {
  const { fullLayer, callTool } = createHarness();

  return Effect.gen(function* () {
    const schedules = yield* ScheduledTaskService.ScheduledTaskService;
    const sql = yield* SqlClient.SqlClient;
    const userScope = makeThreadScope(USER_THREAD_ID);

    yield* schedules.botCommand({
      type: "save",
      create: true,
      bot: makeBot("bot-hist", "History Bot"),
    });

    const insertRun = (index: number) => {
      const padded = String(index).padStart(3, "0");
      const ts = `2026-12-17T10:00:${String(index % 60).padStart(2, "0")}.${padded}Z`;
      return sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
        VALUES(${MessageId.make(`msg-hist-${padded}`)},'bot-hist',${ThreadId.make(`thread-hist-${padded}`)},${RunId.make(`run-hist-${padded}`)},${`Run ${padded}`},NULL,NULL,${ts},'new_thread',NULL)`;
    };

    // Exactly 2 runs with limit 2 -> hasMore: false.
    yield* insertRun(1);
    yield* insertRun(2);
    const exact2 = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
      action: "history",
      botId: "bot-hist",
      limit: 2,
    });
    expect(exact2.ok).toBe(true);
    if (exact2.ok) {
      expect(exact2.value.runs).toHaveLength(2);
      expect(exact2.value.hasMore).toBe(false);
    }

    // 3 runs with limit 2 -> hasMore: true.
    yield* insertRun(3);
    const threeWithLimit2 = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
      action: "history",
      botId: "bot-hist",
      limit: 2,
    });
    expect(threeWithLimit2.ok).toBe(true);
    if (threeWithLimit2.ok) {
      expect(threeWithLimit2.value.runs).toHaveLength(2);
      expect(threeWithLimit2.value.hasMore).toBe(true);
    }

    // Exactly 50 runs with limit 50 -> hasMore: false.
    for (let i = 4; i <= 50; i += 1) {
      yield* insertRun(i);
    }
    const exact50 = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
      action: "history",
      botId: "bot-hist",
      limit: 50,
    });
    expect(exact50.ok).toBe(true);
    if (exact50.ok) {
      expect(exact50.value.runs).toHaveLength(50);
      expect(exact50.value.hasMore).toBe(false);
    }

    // 51 runs with limit 50 -> hasMore: true.
    yield* insertRun(51);
    const fiftyOneWithLimit50 = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
      action: "history",
      botId: "bot-hist",
      limit: 50,
    });
    expect(fiftyOneWithLimit50.ok).toBe(true);
    if (fiftyOneWithLimit50.ok) {
      expect(fiftyOneWithLimit50.value.runs).toHaveLength(50);
      expect(fiftyOneWithLimit50.value.hasMore).toBe(true);
    }
  }).pipe(Effect.provide(fullLayer));
});

it.effect(
  "enforces cross-transport atomic grant and preserveEnabled options across concurrent UI edits, pauses, and runs",
  () => {
    const observedBotCommands: Array<{
      readonly input: BotCommand;
      readonly options: BotCommandOptions | undefined;
    }> = [];
    let pendingUiRace: Effect.Effect<void, ScheduledTaskError> | undefined;

    const { fullLayer, callTool } = createHarness({
      wrapScheduledTaskService: (base) => {
        const wrapped: ScheduledTaskService.ScheduledTaskService["Service"] = {
          ...base,
          botCommand: ((input: BotCommand, options?: BotCommandOptions) =>
            Effect.gen(function* () {
              if (options !== undefined) {
                observedBotCommands.push({ input, options });
              }
              if (options?.grant !== undefined && pendingUiRace !== undefined) {
                const race = pendingUiRace;
                pendingUiRace = undefined;
                yield* race;
              }
              return yield* (
                base.botCommand as (
                  input: BotCommand,
                  options?: BotCommandOptions,
                ) => ReturnType<ScheduledTaskService.ScheduledTaskService["Service"]["botCommand"]>
              )(input, options);
            })) as ScheduledTaskService.ScheduledTaskService["Service"]["botCommand"],
        };
        return wrapped;
      },
    });

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const lowModeScope = makeThreadScope(LOW_MODE_THREAD_ID);
      const userScope = makeThreadScope(USER_THREAD_ID);

      const baseBot = makeBot("bot-toctou", "TOCTOU Bot", {
        enabled: true,
        runtimeMode: "approval-required",
        interactionMode: "default",
        scheduling: "disabled",
      });
      yield* schedules.botCommand({ type: "save", create: true, bot: baseBot });

      // 1. Cross-transport run race: UI raises Bot to full-access right after MCP pre-check.
      pendingUiRace = schedules
        .botCommand({
          type: "save",
          create: false,
          bot: { ...baseBot, runtimeMode: "full-access" },
        })
        .pipe(Effect.asVoid);
      const racedRun = yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
        action: "run",
        botId: baseBot.id,
        assignment: "Run across race",
      });
      expect(racedRun.ok).toBe(false);
      if (!racedRun.ok) {
        expect(racedRun.error.code).toBe("runtime_mode_escalation_denied");
      }
      const lastRunCall = observedBotCommands.at(-1);
      expect(lastRunCall?.input.type).toBe("run");
      expect(lastRunCall?.options?.grant).toEqual({
        maxRuntimeMode: "approval-required",
        maxInteractionMode: "default",
        allowElevatedScheduling: false,
        requireEnabled: true,
        mayNotStart: expect.any(Function),
      });

      // Reset to approval-required and test UI pause right before MCP run.
      yield* schedules.botCommand({ type: "save", create: false, bot: baseBot });
      pendingUiRace = schedules
        .botCommand({ type: "setEnabled", id: baseBot.id, enabled: false })
        .pipe(Effect.asVoid);
      const pausedRun = yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
        action: "run",
        botId: baseBot.id,
        assignment: "Run while paused",
      });
      expect(pausedRun.ok).toBe(false);
      if (!pausedRun.ok) {
        expect(pausedRun.error.code).toBe("invalid_request");
        expect(pausedRun.error.message).toContain("Bot is paused.");
      }

      // 2. Cross-transport update race: UI raises Bot to scheduling:'all' right before low-mode MCP edit.
      yield* schedules.botCommand({ type: "save", create: false, bot: baseBot });
      pendingUiRace = schedules
        .botCommand({
          type: "save",
          create: false,
          bot: { ...baseBot, scheduling: "all", instructions: "UI elevated instructions" },
        })
        .pipe(Effect.asVoid);
      const racedUpdate = yield* callTool<BotManageResult>(lowModeScope, "t3_bots_manage", {
        action: "update",
        botId: baseBot.id,
        instructions: "Untrusted MCP overwrite",
      });
      expect(racedUpdate.ok).toBe(false);
      if (!racedUpdate.ok) {
        expect(racedUpdate.error.code).toBe("capability_denied");
      }
      const afterRacedUpdate = (yield* schedules.list()).bots?.find((b) => b.id === baseBot.id);
      expect(afterRacedUpdate?.instructions).toBe("UI elevated instructions");
      expect(afterRacedUpdate?.scheduling).toBe("all");

      // 3. Cross-transport update vs UI pause (omitting enabled) MUST preserve enabled:false and never re-enable.
      yield* schedules.botCommand({ type: "save", create: false, bot: baseBot });
      pendingUiRace = schedules
        .botCommand({ type: "setEnabled", id: baseBot.id, enabled: false })
        .pipe(Effect.asVoid);
      const patchWhilePaused = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "update",
        botId: baseBot.id,
        name: "Updated while UI paused",
      });
      expect(patchWhilePaused.ok).toBe(true);
      if (patchWhilePaused.ok) {
        expect(patchWhilePaused.value.bot?.name).toBe("Updated while UI paused");
        expect(patchWhilePaused.value.bot?.enabled).toBe(false);
      }
      const lastSaveCall = observedBotCommands.at(-1);
      expect(lastSaveCall?.options?.grant?.preserveEnabled).toBe(true);
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "enforces atomic requireAbsent on stable-id and clientRequestId trigger creates so concurrent writes or retries never overwrite changed authorization or re-enable",
  () => {
    const observedUpserts: Array<{
      readonly input: ScheduledTaskUpsertInput;
      readonly creatorBotId: string | undefined;
      readonly options: ScheduledTaskUpsertOptions | undefined;
    }> = [];
    const observedDeletes: Array<{
      readonly id: ScheduledTaskId;
      readonly options: ScheduledTaskDeleteOptions | undefined;
    }> = [];
    let pendingUpsertRace:
      | ((input: ScheduledTaskUpsertInput) => Effect.Effect<void, ScheduledTaskError>)
      | undefined;

    const { fullLayer, callTool } = createHarness({
      wrapScheduledTaskService: (base) => {
        const wrapped: ScheduledTaskService.ScheduledTaskService["Service"] = {
          ...base,
          upsert: ((
            input: ScheduledTaskUpsertInput,
            creatorBotId?: string,
            options?: ScheduledTaskUpsertOptions,
          ) =>
            Effect.gen(function* () {
              if (options !== undefined) {
                observedUpserts.push({ input, creatorBotId, options });
              }
              if (options !== undefined && pendingUpsertRace !== undefined) {
                const race = pendingUpsertRace;
                pendingUpsertRace = undefined;
                yield* race(input);
              }
              return yield* (
                base.upsert as (
                  input: ScheduledTaskUpsertInput,
                  creatorBotId?: string,
                  options?: ScheduledTaskUpsertOptions,
                ) => ReturnType<ScheduledTaskService.ScheduledTaskService["Service"]["upsert"]>
              )(input, creatorBotId, options);
            })) as ScheduledTaskService.ScheduledTaskService["Service"]["upsert"],
          delete: ((input, options?: ScheduledTaskDeleteOptions) => {
            observedDeletes.push({ id: input.id, options });
            return (
              base.delete as (
                input: Parameters<
                  ScheduledTaskService.ScheduledTaskService["Service"]["delete"]
                >[0],
                options?: ScheduledTaskDeleteOptions,
              ) => ReturnType<ScheduledTaskService.ScheduledTaskService["Service"]["delete"]>
            )(input, options);
          }) as ScheduledTaskService.ScheduledTaskService["Service"]["delete"],
        };
        return wrapped;
      },
    });

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const userScope = makeThreadScope(USER_THREAD_ID);
      const selfBotScope = makeThreadScope(BOT_SELF_THREAD_ID);

      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("bot-trig-race", "Trigger Race Bot", {
          runtimeMode: "full-access",
          scheduling: "self",
        }),
      });
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
        VALUES(${MessageId.make("msg-trig-race")},'bot-trig-race',${BOT_SELF_THREAD_ID},${RunId.make("run:trig-race")},'',NULL,NULL,${now},'new_thread',NULL)`;

      // 1. Explicit stable taskId with create:true races with concurrent UI create (disabled).
      const stableId = ScheduledTaskId.make("scheduled-task:stable-race-1");
      pendingUpsertRace = () =>
        schedules
          .upsert({
            id: stableId,
            botId: "bot-trig-race",
            title: "UI Created Disabled",
            prompt: "UI prompt",
            enabled: false,
            schedule: { type: "interval", everyMs: 600_000 },
            projectId: PROJECT_ID,
            threadId: null,
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection: DEFAULT_MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.asVoid);

      const stableCreate = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-trig-race",
        taskId: stableId,
        create: true,
        triggerTitle: "MCP Overwrite Attempt",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
      });
      expect(stableCreate.ok).toBe(false);
      if (!stableCreate.ok) {
        expect(stableCreate.error.code).toBe("invalid_request");
        expect(stableCreate.error.message).toContain("already exists");
      }
      expect(observedUpserts.at(-1)?.options?.requireAbsent).toBe(true);
      const persistedStable = yield* schedules.find(stableId);
      expect(persistedStable?.title).toBe("UI Created Disabled");
      expect(persistedStable?.enabled).toBe(false);

      // 2. Self-Bot clientRequestId create races with concurrent UI signed webhook at same deterministic id.
      let selfDetTaskId: ScheduledTaskId | undefined;
      pendingUpsertRace = (mcpInput) => {
        expect(mcpInput.commandId).toBeDefined();
        selfDetTaskId = ScheduledTaskService.scheduledTaskIdForCommand(mcpInput.commandId!);
        return schedules
          .upsert({
            id: selfDetTaskId,
            botId: "bot-trig-race",
            title: "UI Signed Webhook",
            prompt: "Webhook prompt",
            enabled: false,
            schedule: {
              type: "webhook",
              signature: {
                header: "x-hub-signature-256",
                encoding: "hex",
                prefix: "sha256=",
                secret: "ui-secret-value",
              },
            },
            projectId: PROJECT_ID,
            threadId: null,
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection: DEFAULT_MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.asVoid);
      };

      const selfRaceCreate = yield* callTool<BotManageResult>(selfBotScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-trig-race",
        triggerTitle: "Self timer",
        enabled: true,
        schedule: { type: "interval", everyMs: 300_000 },
        clientRequestId: "race-webhook-key",
      });
      expect(selfRaceCreate.ok).toBe(false);
      if (!selfRaceCreate.ok) {
        expect(selfRaceCreate.error.code).toBe("capability_denied");
      }
      expect(selfDetTaskId).toBeDefined();
      const persistedWebhook = yield* schedules.find(selfDetTaskId!);
      expect(persistedWebhook?.schedule.type).toBe("webhook");
      expect(persistedWebhook?.enabled).toBe(false);

      // 3. User clientRequestId create races with concurrent paused trigger -> returns paused trigger without re-enabling or retrying upsert.
      const upsertsBeforePausedRace = observedUpserts.length;
      pendingUpsertRace = (mcpInput) => {
        expect(mcpInput.commandId).toBeDefined();
        const userDetTaskId = ScheduledTaskService.scheduledTaskIdForCommand(mcpInput.commandId!);
        return schedules
          .upsert({
            id: userDetTaskId,
            botId: "bot-trig-race",
            title: "Paused Concurrent Trigger",
            prompt: "Keep paused",
            enabled: false,
            schedule: { type: "interval", everyMs: 900_000 },
            projectId: PROJECT_ID,
            threadId: null,
            threadMode: "new_thread",
            workspaceStrategy: { type: "root" },
            modelSelection: DEFAULT_MODEL,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.asVoid);
      };

      const userRaceCreate = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-trig-race",
        triggerTitle: "Attempted re-enable",
        enabled: true,
        schedule: { type: "interval", everyMs: 60_000 },
        clientRequestId: "race-paused-key",
      });
      expect(userRaceCreate.ok).toBe(true);
      if (userRaceCreate.ok) {
        expect(userRaceCreate.value.trigger?.title).toBe("Paused Concurrent Trigger");
        expect(userRaceCreate.value.trigger?.enabled).toBe(false);
      }
      // Exactly 1 MCP upsert call attempted — no blind retry write.
      expect(observedUpserts.length - upsertsBeforePausedRace).toBe(1);

      // 4. delete_trigger passes expectedBotId + grant options internally.
      const deleted = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "delete_trigger",
        botId: "bot-trig-race",
        taskId: stableId,
      });
      expect(deleted.ok).toBe(true);
      expect(observedDeletes.at(-1)?.options?.expectedBotId).toBe("bot-trig-race");
      expect(observedDeletes.at(-1)?.options?.grant?.allowElevatedScheduling).toBe(true);
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "preserves live webhook fields on partial webhook edits and sets preserveSchedule when schedule is omitted",
  () => {
    const observedUpserts: Array<{
      readonly input: ScheduledTaskUpsertInput;
      readonly options: ScheduledTaskUpsertOptions | undefined;
    }> = [];
    let pendingUpsertRace: Effect.Effect<void, ScheduledTaskError> | undefined;

    const { fullLayer, callTool } = createHarness({
      wrapScheduledTaskService: (base) => {
        const wrapped: ScheduledTaskService.ScheduledTaskService["Service"] = {
          ...base,
          upsert: ((
            input: ScheduledTaskUpsertInput,
            creatorBotId?: string,
            options?: ScheduledTaskUpsertOptions,
          ) =>
            Effect.gen(function* () {
              if (options !== undefined) {
                observedUpserts.push({ input, options });
              }
              if (options !== undefined && pendingUpsertRace !== undefined) {
                const race = pendingUpsertRace;
                pendingUpsertRace = undefined;
                yield* race;
              }
              return yield* (
                base.upsert as (
                  input: ScheduledTaskUpsertInput,
                  creatorBotId?: string,
                  options?: ScheduledTaskUpsertOptions,
                ) => ReturnType<ScheduledTaskService.ScheduledTaskService["Service"]["upsert"]>
              )(input, creatorBotId, options);
            })) as ScheduledTaskService.ScheduledTaskService["Service"]["upsert"],
        };
        return wrapped;
      },
    });

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const userScope = makeThreadScope(USER_THREAD_ID);

      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot("bot-webhook-merge", "Webhook Merge Bot", {
          runtimeMode: "full-access",
          scheduling: "disabled",
        }),
      });

      const created = yield* schedules.upsert({
        botId: "bot-webhook-merge",
        title: "Signed Hook",
        prompt: "Initial prompt",
        enabled: true,
        schedule: {
          type: "webhook",
          signature: {
            header: "x-hub-signature-256",
            encoding: "hex",
            prefix: "sha256=",
            secret: "orig-signing-secret",
          },
          maxDeliveryAgeMinutes: 10,
          dedupe: { replayKey: "{{body.deliveryId}}", coalesceWindowSeconds: 60 },
          filters: [{ path: "body.env", op: "equals", value: "prod" }],
        },
        projectId: PROJECT_ID,
        threadId: null,
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
        modelSelection: DEFAULT_MODEL,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      const taskId = created.task.id;

      // 1. Partial webhook edit races with concurrent UI edit to filters & maxDeliveryAgeMinutes.
      // Omitted fields must stay undefined on upsertInput.schedule so ScheduledTaskService preserves live values.
      pendingUpsertRace = schedules
        .upsert({
          id: taskId,
          requireExisting: true,
          botId: "bot-webhook-merge",
          title: "Signed Hook",
          prompt: "Initial prompt",
          enabled: true,
          schedule: {
            type: "webhook",
            maxDeliveryAgeMinutes: 25,
            filters: [{ path: "body.env", op: "equals", value: "staging" }],
          },
          projectId: PROJECT_ID,
          threadId: null,
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: DEFAULT_MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
        })
        .pipe(Effect.asVoid);

      const partialEdit = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-webhook-merge",
        taskId,
        schedule: {
          type: "webhook",
          dedupe: { replayKey: "{{body.eventId}}", coalesceWindowSeconds: 180 },
        },
      });
      expect(partialEdit.ok).toBe(true);
      const lastPartialCall = observedUpserts.at(-1);
      expect(lastPartialCall?.options?.preserveSchedule).toBe(false);
      expect(lastPartialCall?.input.schedule).toEqual({
        type: "webhook",
        dedupe: { replayKey: "{{body.eventId}}", coalesceWindowSeconds: 180 },
      });
      const afterPartial = yield* schedules.find(taskId);
      expect(afterPartial?.schedule).toEqual({
        type: "webhook",
        signature: {
          header: "x-hub-signature-256",
          encoding: "hex",
          prefix: "sha256=",
        },
        maxDeliveryAgeMinutes: 25,
        dedupe: { replayKey: "{{body.eventId}}", coalesceWindowSeconds: 180 },
        filters: [{ path: "body.env", op: "equals", value: "staging" }],
      });
      expect(afterPartial?.webhook?.hasSecret).toBe(true);

      // 2. Explicit clears (filters: [], maxDeliveryAgeMinutes: null) still clear while preserving omitted signature/dedupe.
      const clearEdit = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-webhook-merge",
        taskId,
        schedule: {
          type: "webhook",
          filters: [],
          maxDeliveryAgeMinutes: null,
        },
      });
      expect(clearEdit.ok).toBe(true);
      const afterClear = yield* schedules.find(taskId);
      expect(afterClear?.schedule).toEqual({
        type: "webhook",
        signature: {
          header: "x-hub-signature-256",
          encoding: "hex",
          prefix: "sha256=",
        },
        maxDeliveryAgeMinutes: null,
        dedupe: { replayKey: "{{body.eventId}}", coalesceWindowSeconds: 180 },
      });
      expect(afterClear?.webhook?.hasSecret).toBe(true);

      // 3. Schedule-omitted edit races with concurrent UI schedule update & pause -> preserveSchedule + preserveEnabled keep live state.
      pendingUpsertRace = schedules
        .upsert({
          id: taskId,
          requireExisting: true,
          botId: "bot-webhook-merge",
          title: "Signed Hook",
          prompt: "Initial prompt",
          enabled: false,
          schedule: {
            type: "webhook",
            filters: [{ path: "body.release", op: "equals", value: "v2" }],
          },
          projectId: PROJECT_ID,
          threadId: null,
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: DEFAULT_MODEL,
          runtimeMode: "full-access",
          interactionMode: "default",
        })
        .pipe(Effect.asVoid);

      const titleOnlyEdit = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: "bot-webhook-merge",
        taskId,
        triggerTitle: "Renamed Hook",
      });
      expect(titleOnlyEdit.ok).toBe(true);
      expect(observedUpserts.at(-1)?.options?.preserveSchedule).toBe(true);
      expect(observedUpserts.at(-1)?.options?.preserveEnabled).toBe(true);
      const afterTitleOnly = yield* schedules.find(taskId);
      expect(afterTitleOnly?.title).toBe("Renamed Hook");
      expect(afterTitleOnly?.enabled).toBe(false);
      expect(afterTitleOnly?.schedule).toEqual({
        type: "webhook",
        signature: {
          header: "x-hub-signature-256",
          encoding: "hex",
          prefix: "sha256=",
        },
        maxDeliveryAgeMinutes: null,
        dedupe: { replayKey: "{{body.eventId}}", coalesceWindowSeconds: 180 },
        filters: [{ path: "body.release", op: "equals", value: "v2" }],
      });
      expect(afterTitleOnly?.webhook?.hasSecret).toBe(true);
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "uses current hidden search profiles for local discovery, ignores stale or legacy descriptions, rejects writable description input, and never exposes internal profiles",
  () => {
    const seenJevPayloads: Array<string> = [];
    const hiddenProfile = "Balances backyard hydroponic nutrient dosing pumps for greenhouse beds.";
    const legacyDescription = "Legacy opaque wire description that must never be searched";
    const rawInstructions = "Measure EC probe values and adjust pump relay 4 when below target.";
    const staleProfile = "Outdated hydroponic summary from a previous revision.";

    const jevClient = HttpClient.make((request) =>
      Effect.sync(() => {
        const rawText =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
        seenJevPayloads.push(rawText);
        const body = JSON.parse(rawText) as {
          readonly questions: Readonly<Record<string, { readonly instructions: string }>>;
        };
        const answers: Record<string, { readonly type: "noul"; readonly noul: number }> = {};
        for (const [key, q] of Object.entries(body.questions)) {
          answers[key] = {
            type: "noul",
            noul: q.instructions.includes("hydroponic nutrient dosing") ? 0.94 : 0.08,
          };
        }
        return HttpClientResponse.fromWeb(
          request,
          new Response(JSON.stringify({ answers }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }),
    );

    const localJevHarness = createHarness({
      env: {
        TYPESAFE_BASE_URL: "https://typesafe.example.test",
        TYPESAFE_API_KEY: "fixture-key",
      },
      httpClient: jevClient,
    });
    const localLexicalHarness = createHarness();

    return Effect.gen(function* () {
      const seedBots = Effect.gen(function* () {
        const schedules = yield* ScheduledTaskService.ScheduledTaskService;
        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.formatIso(yield* DateTime.now);

        const orchid = makeBot("bot-orchid", "Orchid", {
          description: legacyDescription,
          instructions: rawInstructions,
        });
        const bramble = makeBot("bot-bramble", "Bramble", {
          description: "Legacy bramble note",
          instructions: "Check compost bin moisture once a week.",
        });
        yield* schedules.botCommand({ type: "save", create: true, bot: orchid });
        yield* schedules.botCommand({ type: "save", create: true, bot: bramble });

        const listed = yield* schedules.list();
        const savedOrchid = listed.bots!.find((b) => b.id === "bot-orchid")!;
        const orchidFingerprint = computeBotJobFingerprint(savedOrchid, []);

        yield* sql`INSERT INTO ultra_bot_search_profiles(bot_id, job_fingerprint, summary, updated_at)
          VALUES('bot-orchid', ${orchidFingerprint}, ${hiddenProfile}, ${now})`;
        yield* sql`INSERT INTO ultra_bot_search_profiles(bot_id, job_fingerprint, summary, updated_at)
          VALUES('bot-bramble', 'stale-fingerprint-mismatch', ${staleProfile}, ${now})`;
      });

      const userScope = makeThreadScope(USER_THREAD_ID);

      // 1. Local lexical fallback matches "Orchid" by hidden search profile even though name misses,
      // ignores stale profile on "Bramble", and ignores legacy UltraBot.description.
      yield* Effect.gen(function* () {
        yield* seedBots;
        const schedules = yield* ScheduledTaskService.ScheduledTaskService;

        const lexFound = yield* localLexicalHarness.callTool<BotFindResult>(
          userScope,
          "t3_bots_find",
          { query: "hydroponic nutrient dosing" },
        );
        expect(lexFound.ok).toBe(true);
        if (!lexFound.ok) return;
        expect(lexFound.value.source).toBe("fallback");
        expect(lexFound.value.matches.map((m) => m.name)).toEqual(["Orchid"]);
        expect(JSON.stringify(lexFound.value)).not.toContain("hydroponic");
        expect(JSON.stringify(lexFound.value)).not.toContain(legacyDescription);
        expect(JSON.stringify(lexFound.value)).not.toContain(rawInstructions);
        expect(JSON.stringify(lexFound.value)).not.toContain('"description"');

        // Legacy description text must NEVER match in search.
        const legacyQuery = yield* localLexicalHarness.callTool<BotFindResult>(
          userScope,
          "t3_bots_find",
          { query: "opaque wire description" },
        );
        expect(legacyQuery.ok).toBe(true);
        if (legacyQuery.ok) {
          expect(legacyQuery.value.matches).toEqual([]);
        }

        // Forged flags trying to read private profiles must fail parameter validation.
        const forgedFlag = yield* localLexicalHarness.callTool<BotFindResult>(
          userScope,
          "t3_bots_find",
          { query: "hydroponic", includeDescriptions: true },
        );
        expect(forgedFlag.ok).toBe(false);

        // No writable description input on create or update.
        const createWithDesc = yield* localLexicalHarness.callTool<BotManageResult>(
          userScope,
          "t3_bots_manage",
          {
            action: "create",
            name: "Should Fail",
            description: "Not allowed",
            instructions: "Do something.",
          },
        );
        expect(createWithDesc.ok).toBe(false);

        const updateWithDesc = yield* localLexicalHarness.callTool<BotManageResult>(
          userScope,
          "t3_bots_manage",
          {
            action: "update",
            botId: "bot-orchid",
            description: "Not allowed",
          },
        );
        expect(updateWithDesc.ok).toBe(false);

        // Create uses empty legacy UltraBot.description; update preserves opaque legacy wire value.
        const created = yield* localLexicalHarness.callTool<BotManageResult>(
          userScope,
          "t3_bots_manage",
          {
            action: "create",
            name: "Fresh Bot",
            instructions: "Run fresh checks.",
          },
        );
        expect(created.ok).toBe(true);
        expect(JSON.stringify(created)).not.toContain('"description"');

        const updated = yield* localLexicalHarness.callTool<BotManageResult>(
          userScope,
          "t3_bots_manage",
          {
            action: "update",
            botId: "bot-orchid",
            limitMinutes: 20,
          },
        );
        expect(updated.ok).toBe(true);
        expect(JSON.stringify(updated)).not.toContain(hiddenProfile);
        expect(JSON.stringify(updated)).not.toContain(legacyDescription);
        expect(JSON.stringify(updated)).not.toContain('"description"');

        const persistedBots = (yield* schedules.list()).bots ?? [];
        expect(persistedBots.find((b) => b.name === "Fresh Bot")?.description).toBe("");
        expect(persistedBots.find((b) => b.id === "bot-orchid")?.description).toBe(
          legacyDescription,
        );

        // inspect, run, history, and error paths never expose hidden profile or legacy description.
        const inspected = yield* localLexicalHarness.callTool<BotManageResult>(
          userScope,
          "t3_bots_manage",
          { action: "inspect", botId: "bot-orchid" },
        );
        const ran = yield* localLexicalHarness.callTool<BotManageResult>(
          userScope,
          "t3_bots_manage",
          { action: "run", botId: "bot-orchid", assignment: "Run private assignment check" },
        );
        const history = yield* localLexicalHarness.callTool<BotManageResult>(
          userScope,
          "t3_bots_manage",
          { action: "history", botId: "bot-orchid" },
        );
        yield* localLexicalHarness.callTool<BotManageResult>(userScope, "t3_bots_manage", {
          action: "set_enabled",
          botId: "bot-orchid",
          enabled: false,
        });
        const pausedErr = yield* localLexicalHarness.callTool<BotManageResult>(
          userScope,
          "t3_bots_manage",
          { action: "run", botId: "bot-orchid" },
        );
        expect(inspected.ok).toBe(true);
        expect(ran.ok).toBe(true);
        expect(history.ok).toBe(true);
        expect(pausedErr.ok).toBe(false);
        for (const payload of [inspected, ran, history, pausedErr]) {
          const text = JSON.stringify(payload);
          expect(text).not.toContain("hydroponic");
          expect(text).not.toContain(legacyDescription);
          expect(text).not.toContain('"description"');
        }
      }).pipe(Effect.provide(localLexicalHarness.fullLayer));

      // 2. Local semantic Jev receives hidden searchProfile ONLY (no legacy description, raw instructions, or run assignments).
      yield* Effect.gen(function* () {
        yield* seedBots;
        const ran = yield* localJevHarness.callTool<BotManageResult>(userScope, "t3_bots_manage", {
          action: "run",
          botId: "bot-orchid",
          assignment: "SECRET_RUN_ASSIGNMENT_NEVER_TO_JEV",
        });
        expect(ran.ok).toBe(true);

        const found = yield* localJevHarness.callTool<BotFindResult>(userScope, "t3_bots_find", {
          query: "greenhouse plant nutrients",
        });
        expect(found.ok).toBe(true);
        if (!found.ok) return;
        expect(found.value.source).toBe("jev");
        expect(found.value.matches.map((m) => m.name)).toEqual(["Orchid"]);
        expect(seenJevPayloads.join("\n")).toContain(hiddenProfile);
        expect(seenJevPayloads.join("\n")).not.toContain(legacyDescription);
        expect(seenJevPayloads.join("\n")).not.toContain(rawInstructions);
        expect(seenJevPayloads.join("\n")).not.toContain("SECRET_RUN_ASSIGNMENT_NEVER_TO_JEV");
        expect(seenJevPayloads.join("\n")).not.toContain(staleProfile);
        expect(JSON.stringify(found.value)).not.toContain("hydroponic");
        expect(JSON.stringify(found.value)).not.toContain(legacyDescription);
        expect(JSON.stringify(found.value)).not.toContain('"description"');
      }).pipe(Effect.provide(localJevHarness.fullLayer));
    });
  },
);

it.effect(
  "ranks linked peers privately by hidden search profiles, merges cross-host scores and near-misses with paging, and never leaks profiles across peers",
  () => {
    const localHidden = "Balances backyard hydroponic nutrient dosing pumps.";
    const remoteMatchHidden = "Calibrates conservatory hydroponic dosing tanks and pH levels.";
    const remoteNearHidden = "Monitors greenhouse misting valves and humidity levels.";
    const remoteUnrelatedHidden = "Tracks nightly compiler warnings in mobile repos.";

    const makePeerJevClient = (scoresBySubstring: ReadonlyArray<readonly [string, number]>) =>
      HttpClient.make((request) =>
        Effect.sync(() => {
          const rawText =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
          const body = JSON.parse(rawText) as {
            readonly questions: Readonly<Record<string, { readonly instructions: string }>>;
          };
          const answers: Record<string, { readonly type: "noul"; readonly noul: number }> = {};
          for (const [key, q] of Object.entries(body.questions)) {
            let score = 0.06;
            for (const [needle, value] of scoresBySubstring) {
              if (q.instructions.includes(needle)) {
                score = value;
                break;
              }
            }
            answers[key] = { type: "noul", noul: score };
          }
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ answers }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }),
      );

    const peerHarness = createHarness({
      environmentId: ENV_REMOTE,
      environmentLabel: "Studio Mac",
      env: {
        TYPESAFE_BASE_URL: "https://typesafe.example.test",
        TYPESAFE_API_KEY: "peer-fixture-key",
      },
      httpClient: makePeerJevClient([
        ["hydroponic dosing tanks", 0.95],
        ["misting valves", 0.54],
      ]),
    });

    const observedPeerArgs: Array<unknown> = [];
    const observedPeerWireResponses: Array<string> = [];

    return Effect.scoped(
      Effect.gen(function* () {
        const peerCtx = yield* Layer.build(peerHarness.fullLayer);
        const peerLinkedScope: McpInvocationContext.McpInvocationScope = {
          environmentId: ENV_REMOTE,
          requestNamespace: "ns:linked-from-main",
          thread: undefined,
          client: {
            sessionId: "peer-session-main",
            label: "Command Center",
            access: "full-access",
            linked: true,
          },
          issuedAt: 1,
          capabilities: new Set(["orchestration"]),
        };

        // Seed remote peer Bots + private search profiles inside the peer's own SQLite DB.
        yield* Effect.gen(function* () {
          const schedules = yield* ScheduledTaskService.ScheduledTaskService;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* schedules.botCommand({
            type: "save",
            create: true,
            bot: makeBot("remote-sprout", "Sprout", {
              description: "LEGACY_REMOTE_DESC",
              instructions: "Check pH reservoir probe on studio bench.",
            }),
          });
          yield* schedules.botCommand({
            type: "save",
            create: true,
            bot: makeBot("remote-dewdrop", "Dewdrop", {
              instructions: "Read greenhouse hygrometer and pulse misting relay.",
            }),
          });
          yield* schedules.botCommand({
            type: "save",
            create: true,
            bot: makeBot("remote-compiler", "Build Watch", {
              instructions: "Inspect nightly compiler logs.",
            }),
          });
          const listed = yield* schedules.list();
          for (const [id, summary] of [
            ["remote-sprout", remoteMatchHidden],
            ["remote-dewdrop", remoteNearHidden],
            ["remote-compiler", remoteUnrelatedHidden],
          ] as const) {
            const bot = listed.bots!.find((b) => b.id === id)!;
            const fp = computeBotJobFingerprint(bot, []);
            yield* sql`INSERT INTO ultra_bot_search_profiles(bot_id, job_fingerprint, summary, updated_at)
              VALUES(${id}, ${fp}, ${summary}, ${now})`;
          }
        }).pipe(Effect.provide(peerCtx));

        const peerForwarding: PeerForwarding.PeerForwarding["Service"] = {
          links: () =>
            Effect.succeed({
              environmentId: ENV_LOCAL,
              links: [
                {
                  environmentId: ENV_REMOTE,
                  label: "Studio Mac",
                  status: "reachable" as const,
                  access: "full-access" as const,
                  expiresAt: "2027-01-01T00:00:00.000Z",
                  lastError: null,
                },
              ],
              notListed: "",
            }),
          call: (_scope, _tool, _environmentId, params) => {
            observedPeerArgs.push(params);
            return peerHarness
              .callTool<BotFindResult>(
                peerLinkedScope,
                "t3_bots_find",
                params as Record<string, unknown>,
              )
              .pipe(
                Effect.provide(peerCtx),
                Effect.flatMap((res) => {
                  if (!res.ok) return Effect.die(res.error);
                  observedPeerWireResponses.push(JSON.stringify(res.value));
                  return Effect.succeed(res.value as never);
                }),
              );
          },
          readThread: () => Effect.die("unused"),
          interruptThread: () => Effect.die("unused"),
          waitForThread: () => Effect.die("unused"),
        };

        const localHarness = createHarness({
          environmentId: ENV_LOCAL,
          environmentLabel: "Command Center",
          env: {
            TYPESAFE_BASE_URL: "https://typesafe.example.test",
            TYPESAFE_API_KEY: "local-fixture-key",
          },
          httpClient: makePeerJevClient([["hydroponic nutrient dosing", 0.86]]),
          peerForwarding,
        });

        yield* Effect.gen(function* () {
          const schedules = yield* ScheduledTaskService.ScheduledTaskService;
          const sql = yield* SqlClient.SqlClient;
          const now = DateTime.formatIso(yield* DateTime.now);
          yield* schedules.botCommand({
            type: "save",
            create: true,
            bot: makeBot("local-orchid", "Orchid", {
              instructions: "Measure EC probe and adjust backyard dosing relay.",
            }),
          });
          yield* schedules.botCommand({
            type: "save",
            create: true,
            bot: makeBot("local-ledger", "Ledger", {
              instructions: "Reconcile monthly vendor invoices.",
            }),
          });
          const listed = yield* schedules.list();
          const orchid = listed.bots!.find((b) => b.id === "local-orchid")!;
          yield* sql`INSERT INTO ultra_bot_search_profiles(bot_id, job_fingerprint, summary, updated_at)
            VALUES('local-orchid', ${computeBotJobFingerprint(orchid, [])}, ${localHidden}, ${now})`;

          const userScope = makeThreadScope(USER_THREAD_ID);

          // Page 1: merges peer score (Sprout 0.95) above local score (Orchid 0.86) and leaves near-miss for page 2.
          const page1 = yield* localHarness.callTool<BotFindResult>(userScope, "t3_bots_find", {
            query: "hydroponic greenhouse dosing",
            offset: 0,
            limit: 2,
          });
          expect(page1.ok).toBe(true);
          if (!page1.ok) return;
          expect(page1.value.source).toBe("jev");
          expect(page1.value.totalMatches).toBe(2);
          expect(page1.value.totalEvaluated).toBe(5);
          expect(page1.value.matches.map((m) => [m.environmentLabel, m.name, m.score])).toEqual([
            ["Studio Mac", "Sprout", 0.95],
            ["Command Center", "Orchid", 0.86],
          ]);
          expect(page1.value.possibleMatches).toBeUndefined();
          expect(page1.value.nextOffset).toBe(2);
          expect(page1.value.truncated).toBe(true);

          // Page 2: delivers the peer's approximate near-miss (Dewdrop 0.54).
          const page2 = yield* localHarness.callTool<BotFindResult>(userScope, "t3_bots_find", {
            query: "hydroponic greenhouse dosing",
            offset: 2,
            limit: 2,
          });
          expect(page2.ok).toBe(true);
          if (!page2.ok) return;
          expect(page2.value.matches).toEqual([]);
          expect(
            page2.value.possibleMatches?.map((m) => [m.environmentLabel, m.name, m.score]),
          ).toEqual([["Studio Mac", "Dewdrop", 0.54]]);
          expect(page2.value.truncated).toBe(false);
          expect(page2.value.nextOffset).toBeUndefined();

          // Peer received authorized query with includeLinked:false and NO private-read flag.
          expect(observedPeerArgs[0]).toMatchObject({
            query: "hydroponic greenhouse dosing",
            includeLinked: false,
          });
          // Neither peer wire payloads nor origin responses ever expose private search profiles or legacy descriptions.
          for (const serialized of [
            ...observedPeerWireResponses,
            JSON.stringify(page1.value),
            JSON.stringify(page2.value),
          ]) {
            expect(serialized).not.toContain("hydroponic");
            expect(serialized).not.toContain("misting valves");
            expect(serialized).not.toContain("LEGACY_REMOTE_DESC");
            expect(serialized).not.toContain('"description"');
            expect(serialized).not.toContain("searchProfile");
          }
        }).pipe(Effect.provide(localHarness.fullLayer));
      }),
    );
  },
);

it.effect(
  "creates a scheduled Bot ('Joker' every 6 hours) using default project/model and stable clientRequestId retries producing exactly one Bot and one owned trigger",
  () => {
    const { fullLayer, callTool } = createHarness();

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const userScope = makeThreadScope(USER_THREAD_ID);

      // 1. Create Joker omitting projectId & modelSelection (inherits defaults) with stable clientRequestId.
      const createArgs = {
        action: "create",
        name: "Joker",
        instructions: "Tell the user a different original joke each run without repeating.",
        clientRequestId: "joker-bot-create-1",
      };
      const created1 = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", createArgs);
      const created2 = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", createArgs);
      expect(created1.ok).toBe(true);
      expect(created2.ok).toBe(true);
      if (!created1.ok || !created2.ok) return;
      expect(created2.value.botId).toBe(created1.value.botId);
      const jokerId = created1.value.botId!;

      // 2. Add 6-hour interval trigger on the same botId with its own stable clientRequestId, and retry it.
      const triggerArgs = {
        action: "upsert_trigger",
        botId: jokerId,
        triggerTitle: "Every 6 hours",
        schedule: { type: "interval", everyMs: 21_600_000 },
        clientRequestId: "joker-trigger-6h-1",
      };
      const trigger1 = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", triggerArgs);
      const trigger2 = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", triggerArgs);
      expect(trigger1.ok).toBe(true);
      expect(trigger2.ok).toBe(true);
      if (!trigger1.ok || !trigger2.ok) return;
      expect(trigger2.value.trigger?.taskId).toBe(trigger1.value.trigger?.taskId);
      expect(trigger1.value.trigger?.scheduleSummary).toBe("every 6h");

      // 3. Read back via inspect to confirm Bot + owned trigger without running immediately.
      const inspected = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "inspect",
        botId: jokerId,
      });
      expect(inspected.ok).toBe(true);
      if (!inspected.ok || !inspected.value.bot) return;
      expect(inspected.value.bot.name).toBe("Joker");
      expect(inspected.value.bot.projectId).toBe(PROJECT_ID);
      expect(inspected.value.bot.modelSelection).toEqual(DEFAULT_MODEL);
      expect(inspected.value.bot.triggerCount).toBe(1);
      expect(inspected.value.bot.triggers).toHaveLength(1);
      expect(inspected.value.bot.triggers[0]?.schedule).toEqual({
        type: "interval",
        everyMs: 21_600_000,
      });
      expect(JSON.stringify(inspected.value)).not.toContain('"description"');

      // 4. Verify storage: exactly 1 Bot (empty legacy description), 1 owned trigger, 0 standalone tasks, 0 runs.
      const listed = yield* schedules.list();
      expect(listed.bots).toHaveLength(1);
      expect(listed.bots?.[0]?.id).toBe(jokerId);
      expect(listed.bots?.[0]?.description).toBe("");
      expect(listed.tasks).toHaveLength(1);
      expect(listed.tasks[0]?.botId).toBe(jokerId);

      const history = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "history",
        botId: jokerId,
      });
      expect(history.ok).toBe(true);
      if (history.ok) {
        expect(history.value.runs).toEqual([]);
      }
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "preserves concurrent Settings instructions, title, assignment, signing, settings, and model on partial Bot and trigger edits while honoring explicit clears",
  () => {
    let pendingBotRace: Effect.Effect<void, ScheduledTaskError> | undefined;
    let pendingUpsertRace: Effect.Effect<void, ScheduledTaskError> | undefined;
    const observedBotOptions: Array<BotCommandOptions | undefined> = [];
    const observedUpsertOptions: Array<ScheduledTaskUpsertOptions | undefined> = [];
    const UPDATED_MODEL = { instanceId: PROVIDER_ID, model: "gpt-settings-v2" } as const;

    const { fullLayer, callTool } = createHarness({
      cloudEnabled: true,
      wrapScheduledTaskService: (base) => {
        const wrapped: ScheduledTaskService.ScheduledTaskService["Service"] = {
          ...base,
          botCommand: ((input: BotCommand, options?: BotCommandOptions) =>
            Effect.gen(function* () {
              if (options !== undefined) {
                observedBotOptions.push(options);
              }
              if (options !== undefined && pendingBotRace !== undefined) {
                const race = pendingBotRace;
                pendingBotRace = undefined;
                yield* race;
              }
              return yield* (
                base.botCommand as (
                  input: BotCommand,
                  options?: BotCommandOptions,
                ) => ReturnType<ScheduledTaskService.ScheduledTaskService["Service"]["botCommand"]>
              )(input, options);
            })) as ScheduledTaskService.ScheduledTaskService["Service"]["botCommand"],
          upsert: ((
            input: ScheduledTaskUpsertInput,
            creatorBotId?: string,
            options?: ScheduledTaskUpsertOptions,
          ) =>
            Effect.gen(function* () {
              if (options !== undefined) {
                observedUpsertOptions.push(options);
              }
              if (options !== undefined && pendingUpsertRace !== undefined) {
                const race = pendingUpsertRace;
                pendingUpsertRace = undefined;
                yield* race;
              }
              return yield* (
                base.upsert as (
                  input: ScheduledTaskUpsertInput,
                  creatorBotId?: string,
                  options?: ScheduledTaskUpsertOptions,
                ) => ReturnType<ScheduledTaskService.ScheduledTaskService["Service"]["upsert"]>
              )(input, creatorBotId, options);
            })) as ScheduledTaskService.ScheduledTaskService["Service"]["upsert"],
        };
        return wrapped;
      },
    });

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const userScope = makeThreadScope(USER_THREAD_ID);

      const initialBot = makeBot("bot-settings-race", "Original Name", {
        description: "Legacy wire description",
        instructions: "Original standing instructions",
        enabled: true,
        modelSelection: DEFAULT_MODEL,
        runtimeMode: "full-access",
        interactionMode: "default",
        threadMode: "new_thread",
        scheduling: "disabled",
        limitMinutes: 10,
        skills: ["old-skill"],
      });
      yield* schedules.botCommand({ type: "save", create: true, bot: initialBot });

      const initialTrigger = yield* schedules.upsert({
        botId: initialBot.id,
        title: "Original Trigger",
        prompt: "Original trigger assignment",
        enabled: true,
        schedule: {
          type: "webhook",
          signature: {
            header: "x-sig-v1",
            encoding: "hex",
            prefix: "sha256=",
            secret: "original-secret",
          },
          maxDeliveryAgeMinutes: 5,
          filters: [{ path: "body.kind", op: "equals", value: "v1" }],
        },
        projectId: PROJECT_ID,
        threadId: null,
        threadMode: "new_thread",
        workspaceStrategy: { type: "root" },
        modelSelection: DEFAULT_MODEL,
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      });
      const taskId = initialTrigger.task.id;

      // 1. Conversational Bot rename races with Settings saving new instructions, model, modes, limitMinutes, skills, cloudMode, and enabled:false.
      const settingsBot: UltraBot = {
        ...initialBot,
        instructions: "Standing instructions freshly saved in Settings",
        enabled: false,
        modelSelection: UPDATED_MODEL,
        runtimeMode: "auto",
        interactionMode: "plan",
        threadMode: "continue",
        scheduling: "self",
        limitMinutes: 45,
        skills: ["settings-skill"],
        cloudMode: "pinned",
      };
      pendingBotRace = schedules
        .botCommand({ type: "save", create: false, bot: settingsBot })
        .pipe(Effect.asVoid);

      const renamed = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "update",
        botId: initialBot.id,
        name: "Conversational Name",
      });
      expect(renamed.ok).toBe(true);
      expect(observedBotOptions.at(-1)?.patchFields).toEqual(new Set(["name"]));
      const afterRenameBot = (yield* schedules.list()).bots?.find((b) => b.id === initialBot.id);
      expect(afterRenameBot).toEqual({
        ...settingsBot,
        name: "Conversational Name",
      });
      // Propagated trigger settings also kept Settings's model and modes rather than reverting to stale snapshot.
      const triggerAfterBotRename = yield* schedules.find(taskId);
      expect(triggerAfterBotRename?.modelSelection).toEqual(UPDATED_MODEL);
      expect(triggerAfterBotRename?.runtimeMode).toBe("auto");
      expect(triggerAfterBotRename?.interactionMode).toBe("plan");

      // 2. Explicit clears (limitMinutes:null, skills:[], cloudMode:null) race with Settings editing name & instructions.
      pendingBotRace = schedules
        .botCommand({
          type: "save",
          create: false,
          bot: {
            ...afterRenameBot!,
            name: "Settings Edited Name",
            instructions: "Settings edited instructions v2",
          },
        })
        .pipe(Effect.asVoid);

      const clearedBot = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "update",
        botId: initialBot.id,
        limitMinutes: null,
        skills: [],
        cloudMode: null,
      });
      expect(clearedBot.ok).toBe(true);
      const afterClearBot = (yield* schedules.list()).bots?.find((b) => b.id === initialBot.id);
      expect(afterClearBot?.name).toBe("Settings Edited Name");
      expect(afterClearBot?.instructions).toBe("Settings edited instructions v2");
      expect(afterClearBot?.modelSelection).toEqual(UPDATED_MODEL);
      expect(afterClearBot?.limitMinutes).toBeNull();
      expect(afterClearBot?.skills).toBeUndefined();
      expect(afterClearBot?.cloudMode).toBeUndefined();

      // 3. Trigger rename races with Settings saving new trigger assignment, signing header/secret, filters, enabled:false, and a newer Bot model.
      const MODEL_V3 = { instanceId: PROVIDER_ID, model: "gpt-settings-v3" } as const;
      pendingUpsertRace = Effect.gen(function* () {
        yield* schedules.botCommand({
          type: "save",
          create: false,
          bot: { ...afterClearBot!, modelSelection: MODEL_V3 },
        });
        yield* schedules.upsert({
          id: taskId,
          requireExisting: true,
          botId: initialBot.id,
          title: "Original Trigger",
          prompt: "Newer trigger assignment saved in Settings",
          enabled: false,
          schedule: {
            type: "webhook",
            signature: {
              header: "x-sig-v2",
              encoding: "base64",
              prefix: "v2=",
              secret: "rotated-settings-secret",
            },
            maxDeliveryAgeMinutes: 20,
            filters: [{ path: "body.kind", op: "equals", value: "v2" }],
          },
          projectId: PROJECT_ID,
          threadId: null,
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: MODEL_V3,
          runtimeMode: "auto",
          interactionMode: "plan",
        });
      });

      const triggerRenamed = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: initialBot.id,
        taskId,
        triggerTitle: "Renamed Trigger",
      });
      expect(triggerRenamed.ok).toBe(true);
      expect(observedUpsertOptions.at(-1)?.preserveTitle).toBe(false);
      expect(observedUpsertOptions.at(-1)?.preservePrompt).toBe(true);
      expect(observedUpsertOptions.at(-1)?.preserveEnabled).toBe(true);
      expect(observedUpsertOptions.at(-1)?.preserveSchedule).toBe(true);

      const afterTriggerRename = yield* schedules.find(taskId);
      expect(afterTriggerRename?.title).toBe("Renamed Trigger");
      expect(afterTriggerRename?.prompt).toBe("Newer trigger assignment saved in Settings");
      expect(afterTriggerRename?.enabled).toBe(false);
      expect(afterTriggerRename?.modelSelection).toEqual(MODEL_V3);
      expect(afterTriggerRename?.webhook?.hasSecret).toBe(true);
      expect(afterTriggerRename?.schedule).toEqual({
        type: "webhook",
        signature: {
          header: "x-sig-v2",
          encoding: "base64",
          prefix: "v2=",
        },
        maxDeliveryAgeMinutes: 20,
        filters: [{ path: "body.kind", op: "equals", value: "v2" }],
      });

      // 4. Trigger assignment explicit clear (triggerPrompt: "") races with Settings renaming the trigger -> retains Settings title & signing, clears prompt.
      pendingUpsertRace = schedules
        .upsert({
          id: taskId,
          requireExisting: true,
          botId: initialBot.id,
          title: "Settings Trigger Title",
          prompt: "Still should be cleared by explicit empty triggerPrompt",
          enabled: false,
          schedule: {
            type: "webhook",
            maxDeliveryAgeMinutes: 30,
          },
          projectId: PROJECT_ID,
          threadId: null,
          threadMode: "new_thread",
          workspaceStrategy: { type: "root" },
          modelSelection: MODEL_V3,
          runtimeMode: "auto",
          interactionMode: "plan",
        })
        .pipe(Effect.asVoid);

      const triggerClearedPrompt = yield* callTool<BotManageResult>(userScope, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: initialBot.id,
        taskId,
        triggerPrompt: "",
      });
      expect(triggerClearedPrompt.ok).toBe(true);
      expect(observedUpsertOptions.at(-1)?.preserveTitle).toBe(true);
      expect(observedUpsertOptions.at(-1)?.preservePrompt).toBe(false);
      const afterTriggerClear = yield* schedules.find(taskId);
      expect(afterTriggerClear?.title).toBe("Settings Trigger Title");
      expect(afterTriggerClear?.prompt).toBe("");
      expect(afterTriggerClear?.webhook?.hasSecret).toBe(true);
      expect(afterTriggerClear?.schedule).toEqual({
        type: "webhook",
        signature: {
          header: "x-sig-v2",
          encoding: "base64",
          prefix: "v2=",
        },
        maxDeliveryAgeMinutes: 30,
        filters: [{ path: "body.kind", op: "equals", value: "v2" }],
      });
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "retries Bot and trigger creation idempotently across same-thread MCP session replacements while isolating different threads, environments, and outside client sessions",
  () => {
    const OTHER_USER_THREAD_ID = ThreadId.make("thread-user-2");
    const { fullLayer, callTool } = createHarness({
      extraThreads: [makeThreadShell(OTHER_USER_THREAD_ID)],
    });

    const fakeHttpServer = HttpServer.HttpServer.of({
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
      serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
    });

    const issueResolvedScope = (
      registry: McpSessionRegistry.McpSessionRegistryShape,
      threadId: ThreadId,
    ) =>
      Effect.gen(function* () {
        const issued = yield* registry.issue({
          threadId,
          providerInstanceId: PROVIDER_ID,
        });
        const token = issued.config.authorizationHeader.replace(/^Bearer\s+/, "");
        const resolved = yield* registry.resolve(token);
        expect(resolved).toBeDefined();
        return resolved!;
      });

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      const registry = yield* McpSessionRegistry.__testing
        .make({ now: () => 1_000 })
        .pipe(Effect.provideService(HttpServer.HttpServer, fakeHttpServer));

      // Two fresh real MCP session credentials for the SAME thread -> distinct rotating requestNamespace & providerSessionId.
      const thread1Session1 = yield* issueResolvedScope(registry, USER_THREAD_ID);
      const thread1Session2 = yield* issueResolvedScope(registry, USER_THREAD_ID);
      expect(thread1Session2.requestNamespace).not.toBe(thread1Session1.requestNamespace);
      expect(thread1Session2.thread.providerSessionId).not.toBe(
        thread1Session1.thread.providerSessionId,
      );

      // Fresh real MCP session credential for a DIFFERENT thread.
      const thread2Session = yield* issueResolvedScope(registry, OTHER_USER_THREAD_ID);

      // 1. Same-thread Bot creation retry across session replacement returns the exact same Bot.
      const botAttempt1 = yield* callTool<BotManageResult>(thread1Session1, "t3_bots_manage", {
        action: "create",
        name: "Session Stable Bot",
        instructions: "Handle nightly triage.",
        scheduling: "self",
        clientRequestId: "shared-bot-key",
      });
      const botAttempt2 = yield* callTool<BotManageResult>(thread1Session2, "t3_bots_manage", {
        action: "create",
        name: "Session Stable Bot Retry",
        instructions: "Should not overwrite on replay.",
        clientRequestId: "shared-bot-key",
      });
      expect(botAttempt1.ok).toBe(true);
      expect(botAttempt2.ok).toBe(true);
      if (!botAttempt1.ok || !botAttempt2.ok) return;
      expect(botAttempt2.value.botId).toBe(botAttempt1.value.botId);
      expect(botAttempt2.value.bot?.name).toBe("Session Stable Bot");
      const thread1BotId = botAttempt1.value.botId!;

      // 2. Different thread using the exact same clientRequestId creates an independent Bot.
      const otherThreadBot = yield* callTool<BotManageResult>(thread2Session, "t3_bots_manage", {
        action: "create",
        name: "Other Thread Bot",
        instructions: "Independent thread Bot.",
        clientRequestId: "shared-bot-key",
      });
      expect(otherThreadBot.ok).toBe(true);
      if (!otherThreadBot.ok) return;
      expect(otherThreadBot.value.botId).not.toBe(thread1BotId);

      // 3. Same-thread trigger creation retry across session replacement returns the exact same trigger.
      const trigAttempt1 = yield* callTool<BotManageResult>(thread1Session1, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: thread1BotId,
        triggerTitle: "Hourly Check",
        schedule: { type: "interval", everyMs: 3_600_000 },
        clientRequestId: "shared-trigger-key",
      });
      const trigAttempt2 = yield* callTool<BotManageResult>(thread1Session2, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: thread1BotId,
        triggerTitle: "Hourly Check Retry",
        schedule: { type: "interval", everyMs: 7_200_000 },
        clientRequestId: "shared-trigger-key",
      });
      expect(trigAttempt1.ok).toBe(true);
      expect(trigAttempt2.ok).toBe(true);
      if (!trigAttempt1.ok || !trigAttempt2.ok) return;
      expect(trigAttempt2.value.trigger?.taskId).toBe(trigAttempt1.value.trigger?.taskId);
      expect(trigAttempt2.value.trigger?.title).toBe("Hourly Check");

      // 4. Different thread using the same clientRequestId on the same Bot creates an independent trigger.
      const otherThreadTrig = yield* callTool<BotManageResult>(thread2Session, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: thread1BotId,
        triggerTitle: "Other Thread Trigger",
        schedule: { type: "interval", everyMs: 3_600_000 },
        clientRequestId: "shared-trigger-key",
      });
      expect(otherThreadTrig.ok).toBe(true);
      if (!otherThreadTrig.ok) return;
      expect(otherThreadTrig.value.trigger?.taskId).not.toBe(trigAttempt1.value.trigger?.taskId);

      // 5. Autonomous self-Bot thread also retries its own trigger creation across fresh MCP sessions without broadening permissions.
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
        VALUES(${MessageId.make("msg-self-sess")}, ${thread1BotId}, ${BOT_SELF_THREAD_ID}, ${RunId.make("run:self-sess")}, '', NULL, NULL, ${now}, 'new_thread', NULL)`;
      const selfSession1 = yield* issueResolvedScope(registry, BOT_SELF_THREAD_ID);
      const selfSession2 = yield* issueResolvedScope(registry, BOT_SELF_THREAD_ID);
      expect(selfSession2.requestNamespace).not.toBe(selfSession1.requestNamespace);
      const selfTrig1 = yield* callTool<BotManageResult>(selfSession1, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: thread1BotId,
        triggerTitle: "Self Personal Check",
        schedule: { type: "interval", everyMs: 1_800_000 },
        clientRequestId: "self-trigger-key",
      });
      const selfTrig2 = yield* callTool<BotManageResult>(selfSession2, "t3_bots_manage", {
        action: "upsert_trigger",
        botId: thread1BotId,
        triggerTitle: "Self Personal Check Retry",
        schedule: { type: "interval", everyMs: 900_000 },
        clientRequestId: "self-trigger-key",
      });
      expect(selfTrig1.ok).toBe(true);
      expect(selfTrig2.ok).toBe(true);
      if (!selfTrig1.ok || !selfTrig2.ok) return;
      expect(selfTrig2.value.trigger?.taskId).toBe(selfTrig1.value.trigger?.taskId);
      // Self-Bot still cannot create Bots even with a fresh session credential.
      expect(
        (yield* callTool<BotManageResult>(selfSession2, "t3_bots_manage", {
          action: "create",
          name: "Disallowed",
          instructions: "No",
          clientRequestId: "shared-bot-key",
        })).ok,
      ).toBe(false);

      // 6. Outside OAuth clients without stable thread identity keep per-session isolation while retrying within their own session.
      const outsideClientA: McpInvocationContext.McpInvocationScope = {
        environmentId: ENV_LOCAL,
        requestNamespace: "client:oauth-sess-a",
        thread: undefined,
        client: { sessionId: "oauth-sess-a", label: "CLI A", access: "full-access" },
        issuedAt: 1,
        capabilities: new Set(["orchestration"]),
      };
      const outsideClientB: McpInvocationContext.McpInvocationScope = {
        environmentId: ENV_LOCAL,
        requestNamespace: "client:oauth-sess-b",
        thread: undefined,
        client: { sessionId: "oauth-sess-b", label: "CLI B", access: "full-access" },
        issuedAt: 2,
        capabilities: new Set(["orchestration"]),
      };
      const clientBotA1 = yield* callTool<BotManageResult>(outsideClientA, "t3_bots_manage", {
        action: "create",
        name: "Client A Bot",
        instructions: "From CLI A.",
        clientRequestId: "shared-bot-key",
      });
      const clientBotA2 = yield* callTool<BotManageResult>(outsideClientA, "t3_bots_manage", {
        action: "create",
        name: "Client A Bot Retry",
        instructions: "From CLI A.",
        projectId: PROJECT_ID,
        clientRequestId: "shared-bot-key",
      });
      const clientBotB = yield* callTool<BotManageResult>(outsideClientB, "t3_bots_manage", {
        action: "create",
        name: "Client B Bot",
        instructions: "From CLI B.",
        projectId: PROJECT_ID,
        clientRequestId: "shared-bot-key",
      });
      expect(clientBotA1.ok && clientBotA1.value.bot?.projectId).toBe(PROJECT_ID);
      expect(clientBotA2.ok).toBe(true);
      expect(clientBotB.ok).toBe(true);
      if (!clientBotA1.ok || !clientBotA2.ok || !clientBotB.ok) return;
      expect(clientBotA2.value.botId).toBe(clientBotA1.value.botId);
      expect(clientBotB.value.botId).not.toBe(clientBotA1.value.botId);
      expect(clientBotA1.value.botId).not.toBe(thread1BotId);

      // Total Bots: thread1 + thread2 + outsideClientA + outsideClientB = 4 (zero duplicates from retries).
      const listed = yield* schedules.list();
      expect(listed.bots).toHaveLength(4);
      // Total triggers on thread1Bot: thread1 + thread2 + selfBot = 3 (zero duplicates from retries).
      expect(listed.tasks.filter((task) => task.botId === thread1BotId)).toHaveLength(3);
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "open_settings validates active user thread, filters live stream to originating session, supports local + linked hosts without peer activation or mutation, and preserves offline name lookup",
  () => {
    const now = DateTime.nowUnsafe();
    const sharedBotId = "bot-joker-shared";
    const userMsgId = MessageId.make("msg-user-open-settings");
    const mobileSteerMsgId = MessageId.make("msg-mobile-steer-open-settings");
    const promotedSteerMsgId = MessageId.make("msg-web-promoted-steer");
    const unreadSteerMsgId = MessageId.make("msg-mobile-unread-steer");
    const agentSteerMsgId = MessageId.make("msg-agent-midturn-steer");
    const notifSteerMsgId = MessageId.make("msg-notif-midturn-steer");
    const agentMsgId = MessageId.make("msg-agent-mcp");
    const guestMsgId = MessageId.make("msg-guest");
    const scheduledMsgId = MessageId.make("msg-scheduled");
    const idleThreadId = ThreadId.make("thread-idle-bg");
    const agentRunThreadId = ThreadId.make("thread-agent-run");
    const guestRunThreadId = ThreadId.make("thread-guest-run");
    const scheduledRunThreadId = ThreadId.make("thread-scheduled-run");
    const originSession = AuthSessionId.make("session-origin-device");
    const otherSession = AuthSessionId.make("session-other-device");
    const peerSession = AuthSessionId.make("session-peer-device");

    const makeRun = (
      threadId: ThreadId,
      runId: RunId,
      userMessageId: MessageId,
      status: OrchestrationV2Run["status"] = "running",
    ): OrchestrationV2Run =>
      ({
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: PROVIDER_ID,
        modelSelection: DEFAULT_MODEL,
        providerThreadId: null,
        userMessageId,
        rootNodeId: null,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      }) as OrchestrationV2Run;

    const makeUserMessage = (
      threadId: ThreadId,
      id: MessageId,
      overrides: Partial<OrchestrationV2ConversationMessage> = {},
    ): OrchestrationV2ConversationMessage =>
      ({
        id,
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: "Take me to Joker's settings",
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
        createdBy: "user",
        creationSource: "web",
        ...overrides,
      }) as OrchestrationV2ConversationMessage;

    const runsByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2Run>>([
      [USER_THREAD_ID, [makeRun(USER_THREAD_ID, RunId.make(`run:${USER_THREAD_ID}`), userMsgId)]],
      [
        LOW_MODE_THREAD_ID,
        [
          makeRun(
            LOW_MODE_THREAD_ID,
            RunId.make(`run:${LOW_MODE_THREAD_ID}`),
            MessageId.make("msg-low-user"),
          ),
        ],
      ],
      [
        agentRunThreadId,
        [makeRun(agentRunThreadId, RunId.make(`run:${agentRunThreadId}`), agentMsgId)],
      ],
      [
        guestRunThreadId,
        [makeRun(guestRunThreadId, RunId.make(`run:${guestRunThreadId}`), guestMsgId)],
      ],
      [
        scheduledRunThreadId,
        [makeRun(scheduledRunThreadId, RunId.make(`run:${scheduledRunThreadId}`), scheduledMsgId)],
      ],
    ]);

    const messagesByThread = new Map<
      ThreadId,
      ReadonlyMap<MessageId, OrchestrationV2ConversationMessage>
    >([
      [
        USER_THREAD_ID,
        new Map([
          [userMsgId, makeUserMessage(USER_THREAD_ID, userMsgId)],
          [
            mobileSteerMsgId,
            makeUserMessage(USER_THREAD_ID, mobileSteerMsgId, { creationSource: "mobile" }),
          ],
          [
            promotedSteerMsgId,
            makeUserMessage(USER_THREAD_ID, promotedSteerMsgId, { creationSource: "web" }),
          ],
          [
            unreadSteerMsgId,
            makeUserMessage(USER_THREAD_ID, unreadSteerMsgId, { creationSource: "mobile" }),
          ],
          [
            agentSteerMsgId,
            makeUserMessage(USER_THREAD_ID, agentSteerMsgId, {
              createdBy: "agent",
              creationSource: "mcp",
            }),
          ],
        ]),
      ],
      [
        LOW_MODE_THREAD_ID,
        new Map([
          [
            MessageId.make("msg-low-user"),
            makeUserMessage(LOW_MODE_THREAD_ID, MessageId.make("msg-low-user"), {
              creationSource: "mobile",
            }),
          ],
        ]),
      ],
      [
        agentRunThreadId,
        new Map([
          [
            agentMsgId,
            makeUserMessage(agentRunThreadId, agentMsgId, {
              createdBy: "agent",
              creationSource: "mcp",
            }),
          ],
        ]),
      ],
      [
        guestRunThreadId,
        new Map([
          [
            guestMsgId,
            makeUserMessage(guestRunThreadId, guestMsgId, {
              context: {
                version: 1,
                records: [],
                guest: {
                  guestMessageId: GuestMessageId.make("guest-1"),
                  name: "Guest",
                  text: "Take me to Joker's settings",
                  shareId: GuestShareId.make("share-1"),
                },
              },
            }),
          ],
        ]),
      ],
      [
        scheduledRunThreadId,
        new Map([
          [
            scheduledMsgId,
            makeUserMessage(scheduledRunThreadId, scheduledMsgId, {
              scheduledTaskId: ScheduledTaskId.make("task-bg"),
            }),
          ],
        ]),
      ],
    ]);

    const remoteHarness = createHarness({
      environmentId: ENV_REMOTE,
      environmentLabel: "Studio Mac",
      env: {},
    });

    const remoteScope: McpInvocationContext.McpInvocationScope = {
      environmentId: ENV_REMOTE,
      requestNamespace: "peer-link:main",
      thread: undefined,
      client: {
        sessionId: "peer-session-main",
        label: "Command Center",
        access: "read-only",
        linked: true,
      },
      issuedAt: 1,
      capabilities: new Set(["orchestration"]),
    };

    const peerBotSettingsEvents: Array<OrchestrationV2ThreadStreamItem> = [];
    const userScope = makeThreadScope(USER_THREAD_ID);
    const lowModeScope = makeThreadScope(LOW_MODE_THREAD_ID);

    return Effect.scoped(
      Effect.gen(function* () {
        // 1. Wire contract schema, connection capability handshake & codec roundtrip.
        const decodedSub = yield* decodeSubscribeThreadInput({
          threadId: USER_THREAD_ID,
        });
        expect(decodedSub).toEqual({ threadId: USER_THREAD_ID });
        const capableClient = readWsClientCapabilities(
          new URL(
            `ws://127.0.0.1:3777/ws?orchestrationProtocol=2&${CLIENT_CAPABILITIES_QUERY_PARAM}=${SETTINGS_SECRET_REFERENCES_CAPABILITY},${HTTP_USAGE_LIMIT_SOURCES_CAPABILITY},${BOT_SETTINGS_REQUESTS_CAPABILITY}`,
          ),
        );
        const legacyClient = readWsClientCapabilities(
          new URL(
            `ws://127.0.0.1:3777/ws?orchestrationProtocol=2&${CLIENT_CAPABILITIES_QUERY_PARAM}=${SETTINGS_SECRET_REFERENCES_CAPABILITY},${HTTP_USAGE_LIMIT_SOURCES_CAPABILITY}`,
          ),
        );
        const bareClient = readWsClientCapabilities(
          new URL("ws://127.0.0.1:3777/ws?orchestrationProtocol=2"),
        );
        const mismatchedTokenClient = readWsClientCapabilities(
          new URL(
            `ws://127.0.0.1:3777/ws?orchestrationProtocol=2&${CLIENT_CAPABILITIES_QUERY_PARAM}=${BOT_SETTINGS_REQUESTS_CAPABILITY}Extra`,
          ),
        );
        expect(capableClient.botSettingsRequests).toBe(true);
        expect(legacyClient.botSettingsRequests).toBe(false);
        expect(bareClient.botSettingsRequests).toBe(false);
        expect(mismatchedTokenClient.botSettingsRequests).toBe(false);
        const encodedNav = yield* encodeThreadStreamItem({
          kind: "bot-settings-request",
          messageId: userMsgId,
          environmentId: ENV_REMOTE,
          botId: sharedBotId,
        });
        expect(yield* decodeThreadStreamItem(encodedNav)).toEqual({
          kind: "bot-settings-request",
          messageId: userMsgId,
          environmentId: ENV_REMOTE,
          botId: sharedBotId,
        });

        // Build isolated remote peer context and seed matching botId on peer host.
        const inventory = Effect.gen(function* () {
          const schedules = yield* ScheduledTaskService.ScheduledTaskService;
          const { bots, tasks } = yield* schedules.list();
          return { bots, tasks };
        });
        const seedTrigger = (title: string) =>
          Effect.gen(function* () {
            const schedules = yield* ScheduledTaskService.ScheduledTaskService;
            yield* schedules.upsert({
              botId: sharedBotId,
              title,
              prompt: "Check the saved assignment",
              enabled: false,
              schedule: { type: "interval", everyMs: 3_600_000 },
              projectId: PROJECT_ID,
              threadId: null,
              threadMode: "new_thread",
              workspaceStrategy: { type: "root" },
              modelSelection: DEFAULT_MODEL,
              runtimeMode: "approval-required",
              interactionMode: "default",
            });
          });
        const peerCtx = yield* Layer.build(remoteHarness.fullLayer);
        const remoteSeedScope = makeThreadScope(USER_THREAD_ID, { environmentId: ENV_REMOTE });
        yield* Effect.gen(function* () {
          const createdRemote = yield* remoteHarness.callTool<BotManageResult>(
            remoteSeedScope,
            "t3_bots_manage",
            {
              action: "create",
              botId: sharedBotId,
              name: "Joker",
              instructions: "REMOTE SECRET INSTRUCTION — must never leak",
              projectId: PROJECT_ID,
            },
          );
          expect(createdRemote.ok).toBe(true);
          yield* seedTrigger("Remote check");
          // Even if a viewer is subscribed on the peer host, forwarded calls must never activate peer UI.
          const remoteViewers = yield* ThreadViewers.ThreadViewers;
          const peerQueue = yield* remoteViewers.openBotSettingsQueue(USER_THREAD_ID, peerSession);
          yield* Stream.fromQueue(peerQueue).pipe(
            Stream.runForEach((req) =>
              Effect.sync(() => {
                peerBotSettingsEvents.push({ kind: "bot-settings-request", ...req });
              }),
            ),
            Effect.forkScoped,
          );
        }).pipe(Effect.provide(peerCtx));

        const turnItemsByThread = new Map<ThreadId, ReadonlyArray<OrchestrationV2TurnItem>>();
        let peerEntered: Deferred.Deferred<void> | undefined;
        let peerGate: Deferred.Deferred<void> | undefined;
        const peerForwarding: PeerForwarding.PeerForwarding["Service"] = {
          call: (_scope, tool, environmentId, params) => {
            if (environmentId !== ENV_REMOTE) {
              return Effect.fail({
                _tag: "OrchestratorMcpFailure",
                code: "orchestration_error",
                message: `Unexpected environment ${environmentId}`,
              } as never);
            }
            const { environmentId: _ignored, ...forwardedArgs } = params as Record<string, unknown>;
            return Effect.gen(function* () {
              if (peerEntered !== undefined) yield* Deferred.succeed(peerEntered, undefined);
              if (peerGate !== undefined) yield* Deferred.await(peerGate);
              const outcome = yield* remoteHarness.callTool<unknown>(
                remoteScope,
                tool.name as "t3_bots_find" | "t3_bots_manage",
                forwardedArgs,
              );
              if (!outcome.ok) {
                return yield* Effect.fail({
                  _tag: "OrchestratorMcpFailure",
                  code: outcome.error.code ?? "orchestration_error",
                  message: outcome.error.message ?? "Peer failed",
                } as never);
              }
              return outcome.value as never;
            }).pipe(Effect.provide(peerCtx));
          },
          readThread: () => Effect.die("unused"),
          interruptThread: () => Effect.die("unused"),
          waitForThread: () => Effect.die("unused"),
          links: () =>
            Effect.succeed({
              environmentId: ENV_LOCAL,
              links: [
                {
                  environmentId: ENV_REMOTE,
                  label: "Studio Mac",
                  status: "reachable" as const,
                  access: "read-only" as const,
                  expiresAt: "2027-01-01T00:00:00.000Z",
                  lastError: null,
                },
              ],
              notListed: "",
            }),
        };

        let onMessageLookup: Effect.Effect<void> = Effect.void;
        const localHarness = createHarness({
          environmentId: ENV_LOCAL,
          environmentLabel: "Main Mac",
          onMessageLookup: () => onMessageLookup,
          env: {},
          peerForwarding,
          extraThreads: [
            makeThreadShell(idleThreadId, { activeRunId: null }),
            makeThreadShell(agentRunThreadId),
            makeThreadShell(guestRunThreadId),
            makeThreadShell(scheduledRunThreadId),
          ],
          runsByThread,
          turnItemsByThread,
          messagesByThread,
        });
        const localCtx = yield* Layer.build(localHarness.fullLayer);

        yield* Effect.gen(function* () {
          const createdLocal = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            {
              action: "create",
              botId: sharedBotId,
              name: "Joker",
              instructions: "LOCAL SECRET INSTRUCTION — must never leak",
              projectId: PROJECT_ID,
            },
          );
          expect(createdLocal.ok).toBe(true);
          yield* seedTrigger("Local check");
          const beforeLocal = yield* inventory;
          const beforeRemote = yield* inventory.pipe(Effect.provide(peerCtx));
          expect(beforeLocal.bots?.map((bot) => bot.id)).toEqual([sharedBotId]);
          expect(beforeRemote.bots?.map((bot) => bot.id)).toEqual([sharedBotId]);
          expect(beforeLocal.tasks.map((task) => task.title)).toEqual(["Local check"]);
          expect(beforeRemote.tasks.map((task) => task.title)).toEqual(["Remote check"]);

          // 2. Offline name lookup works when Jev semantic model is unconfigured.
          const offlineFind = yield* localHarness.callTool<BotFindResult>(
            userScope,
            "t3_bots_find",
            { query: "Joker's settings", includeLinked: false },
          );
          expect(offlineFind.ok).toBe(true);
          if (!offlineFind.ok) return;
          expect(offlineFind.value.source).toBe("fallback");
          expect(offlineFind.value.matches.map((m) => [m.environmentId, m.botId, m.name])).toEqual([
            [ENV_LOCAL, sharedBotId, "Joker"],
          ]);

          // 3. Subscribe live thread streams: originating capable, other-device capable, legacy non-capable, and unauthenticated capable.
          const viewers = yield* ThreadViewers.ThreadViewers;
          viewers.recordUserMessageSession(USER_THREAD_ID, userMsgId, originSession);

          const originReceived = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const otherReceived = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const unoptedReceived = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const unauthenticatedReceived = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();

          const originStream = yield* subscribeOrchestrationV2Thread(
            {
              threadId: USER_THREAD_ID,
              requestCompletionMarker: true,
            },
            undefined,
            { sessionId: originSession, clientCapabilities: capableClient },
          );
          const otherStream = yield* subscribeOrchestrationV2Thread(
            {
              threadId: USER_THREAD_ID,
              requestCompletionMarker: true,
            },
            undefined,
            { sessionId: otherSession, clientCapabilities: capableClient },
          );
          const unoptedStream = yield* subscribeOrchestrationV2Thread(
            {
              threadId: USER_THREAD_ID,
              requestCompletionMarker: true,
            },
            undefined,
            { sessionId: originSession, clientCapabilities: legacyClient },
          );
          const unauthenticatedStream = yield* subscribeOrchestrationV2Thread(
            {
              threadId: USER_THREAD_ID,
              requestCompletionMarker: true,
            },
            undefined,
            { clientCapabilities: capableClient },
          );

          const originFiber = yield* originStream.pipe(
            Stream.runForEach((item) => Queue.offer(originReceived, item)),
            Effect.forkScoped,
          );
          yield* otherStream.pipe(
            Stream.runForEach((item) => Queue.offer(otherReceived, item)),
            Effect.forkScoped,
          );
          yield* unoptedStream.pipe(
            Stream.runForEach((item) => Queue.offer(unoptedReceived, item)),
            Effect.forkScoped,
          );
          yield* unauthenticatedStream.pipe(
            Stream.runForEach((item) => Queue.offer(unauthenticatedReceived, item)),
            Effect.forkScoped,
          );

          // Drain initial [snapshot, synchronized] on each subscriber before issuing navigation.
          for (const q of [
            originReceived,
            otherReceived,
            unoptedReceived,
            unauthenticatedReceived,
          ]) {
            const first = yield* Queue.take(q);
            expect(first.kind).toBe("snapshot");
            const second = yield* Queue.take(q);
            expect(second.kind).toBe("synchronized");
          }

          // Local open_settings succeeds without mutating or exposing instructions.
          const localNav = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            {
              action: "open_settings",
              environmentId: ENV_LOCAL,
              botId: sharedBotId,
            },
          );
          expect(localNav.ok).toBe(true);
          if (!localNav.ok) return;
          expect(localNav.value.environmentId).toBe(ENV_LOCAL);
          expect(localNav.value.botId).toBe(sharedBotId);
          expect(localNav.value.bot).toBeUndefined();
          expect(localNav.value.navigation?.status).toBe("requested");
          expect(localNav.value.navigation?.deliveredClients).toBe(1);
          expect(localNav.value.navigation?.botName).toBe("Joker");
          expect(JSON.stringify(localNav.value)).not.toContain("LOCAL SECRET INSTRUCTION");

          const localItem = yield* Queue.take(originReceived);
          expect(localItem).toEqual({
            kind: "bot-settings-request",
            messageId: userMsgId,
            environmentId: ENV_LOCAL,
            botId: sharedBotId,
          });

          // 4. Forwarded open_settings targets remote host, reaches requesting host, and never activates peer UI.
          const remoteNav = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            {
              action: "open_settings",
              environmentId: ENV_REMOTE,
              botId: sharedBotId,
            },
          );
          expect(remoteNav.ok).toBe(true);
          if (!remoteNav.ok) return;
          expect(remoteNav.value.environmentId).toBe(ENV_REMOTE);
          expect(remoteNav.value.environmentLabel).toBe("Studio Mac");
          expect(remoteNav.value.botId).toBe(sharedBotId);
          expect(remoteNav.value.bot).toBeUndefined();
          expect(remoteNav.value.navigation?.status).toBe("requested");
          expect(remoteNav.value.navigation?.deliveredClients).toBe(1);
          expect(JSON.stringify(remoteNav.value)).not.toContain("REMOTE SECRET INSTRUCTION");

          const remoteItem = yield* Queue.take(originReceived);
          expect(remoteItem).toEqual({
            kind: "bot-settings-request",
            messageId: userMsgId,
            environmentId: ENV_REMOTE,
            botId: sharedBotId,
          });
          expect(peerBotSettingsEvents).toEqual([]);
          expect(yield* Queue.clear(otherReceived)).toEqual([]);
          expect(yield* Queue.clear(unoptedReceived)).toEqual([]);
          expect(yield* Queue.clear(unauthenticatedReceived)).toEqual([]);

          // 4b. Mid-turn steer attribution requires confirmed provider delivery, fails closed while delivery is pending/running/unconfirmed, supports delivered human & promoted steers, keeps automated callers excluded, and blocks stale delayed linked replies.
          const sql = yield* SqlClient.SqlClient;
          const nowIso = DateTime.formatIso(now);
          const userRunId = RunId.make(`run:${USER_THREAD_ID}`);
          const clearSteerOutbox = () =>
            sql`DELETE FROM orchestration_v2_effect_outbox WHERE thread_id = ${USER_THREAD_ID}`;
          const upsertSteerOutbox = (
            effectId: string,
            messageId: MessageId,
            status: "pending" | "running" | "succeeded" | "failed" | "cancelled",
          ) => {
            const payloadJson = JSON.stringify({
              type: "provider-turn.steer",
              providerSessionId: `session:${USER_THREAD_ID}`,
              providerThreadId: `provider-thread:${USER_THREAD_ID}`,
              providerTurnId: `provider-turn:${userRunId}`,
              messageId,
            });
            return sql`
              INSERT INTO orchestration_v2_effect_outbox (
                effect_id,
                command_id,
                thread_id,
                effect_type,
                payload_json,
                status,
                attempt_count,
                available_at,
                created_at,
                updated_at,
                completed_at
              )
              VALUES (
                ${effectId},
                ${`cmd:${effectId}`},
                ${USER_THREAD_ID},
                'provider-turn.steer',
                ${payloadJson},
                ${status},
                ${status === "pending" ? 0 : 1},
                ${nowIso},
                ${nowIso},
                ${nowIso},
                ${status === "pending" || status === "running" ? null : nowIso}
              )
              ON CONFLICT(effect_id) DO UPDATE SET
                status = excluded.status,
                attempt_count = excluded.attempt_count,
                updated_at = excluded.updated_at,
                completed_at = excluded.completed_at
            `;
          };
          const makeSteerItem = (
            messageId: MessageId,
            ordinal: number,
            overrides: Partial<
              Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>
            > = {},
          ): OrchestrationV2TurnItem =>
            ({
              id: IdAllocator.derive.userTurnItem({ messageId }),
              threadId: USER_THREAD_ID,
              runId: userRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              messageId,
              inputIntent: "steer",
              text: "Take me to Joker's settings",
              attachments: [],
              createdBy: "user",
              creationSource: "mobile",
              ...overrides,
            }) as OrchestrationV2TurnItem;
          viewers.recordUserMessageSession(USER_THREAD_ID, mobileSteerMsgId, otherSession);
          viewers.recordUserMessageSession(USER_THREAD_ID, promotedSteerMsgId, originSession);
          viewers.recordUserMessageSession(USER_THREAD_ID, unreadSteerMsgId, otherSession);

          // A second device can submit a steer while the final sender lookup is still awaiting its result.
          for (const environmentId of [ENV_LOCAL, ENV_REMOTE]) {
            for (const status of ["pending", "running"] as const) {
              let reads = 0;
              onMessageLookup = Effect.gen(function* () {
                if (++reads === 2) {
                  yield* upsertSteerOutbox(
                    "effect:steer:during-lookup",
                    mobileSteerMsgId,
                    status,
                  ).pipe(Effect.orDie);
                  turnItemsByThread.set(USER_THREAD_ID, [
                    makeSteerItem(userMsgId, 100, {
                      inputIntent: "turn_start",
                      creationSource: "web",
                    }),
                    makeSteerItem(mobileSteerMsgId, 105),
                  ]);
                }
              });
              const interrupted = yield* localHarness.callTool<BotManageResult>(
                userScope,
                "t3_bots_manage",
                { action: "open_settings", environmentId, botId: sharedBotId },
              );
              onMessageLookup = Effect.void;
              expect(reads).toBe(2);
              expect(interrupted.ok).toBe(false);
              if (!interrupted.ok) expect(interrupted.error.code).toBe("parent_not_active");
              expect(yield* Queue.clear(originReceived)).toEqual([]);
              expect(yield* Queue.clear(otherReceived)).toEqual([]);
              yield* clearSteerOutbox();
              turnItemsByThread.delete(USER_THREAD_ID);
            }
          }

          // Orchestrator writes steer items as completed before provider delivery; fail closed when unconfirmed, pending, running, or failed.
          turnItemsByThread.set(USER_THREAD_ID, [
            makeSteerItem(userMsgId, 100, { inputIntent: "turn_start", creationSource: "web" }),
            makeSteerItem(mobileSteerMsgId, 105),
          ]);
          const unconfirmedSteerNav = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(unconfirmedSteerNav.ok).toBe(false);
          if (!unconfirmedSteerNav.ok) {
            expect(unconfirmedSteerNav.error.code).toBe("parent_not_active");
          }
          expect(yield* Queue.clear(originReceived)).toEqual([]);
          expect(yield* Queue.clear(otherReceived)).toEqual([]);

          for (const unsettledStatus of ["pending", "running", "failed"] as const) {
            yield* upsertSteerOutbox("effect:steer:mobile-1", mobileSteerMsgId, unsettledStatus);
            const blocked = yield* localHarness.callTool<BotManageResult>(
              userScope,
              "t3_bots_manage",
              { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
            );
            expect(blocked.ok).toBe(false);
            if (!blocked.ok) {
              expect(blocked.error.code).toBe("parent_not_active");
            }
            expect(yield* Queue.clear(originReceived)).toEqual([]);
            expect(yield* Queue.clear(otherReceived)).toEqual([]);
          }

          // An older failed steer must not veto a newer confirmed turn or promotion.
          const failedMessageId = MessageId.make("msg-failed-earlier");
          yield* upsertSteerOutbox("effect:steer:failed-earlier", failedMessageId, "failed");
          // Once provider delivery succeeds, confirmed human steer takes ownership while a provider-buffered unread steer does not.
          yield* upsertSteerOutbox("effect:steer:mobile-1", mobileSteerMsgId, "succeeded");
          yield* upsertSteerOutbox("effect:steer:unread-1", unreadSteerMsgId, "succeeded");
          turnItemsByThread.set(USER_THREAD_ID, [
            makeSteerItem(userMsgId, 100, { inputIntent: "turn_start", creationSource: "web" }),
            makeSteerItem(failedMessageId, 103),
            makeSteerItem(mobileSteerMsgId, 105),
            makeSteerItem(unreadSteerMsgId, 106, { status: "pending" }),
          ]);
          const steerNav = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(steerNav.ok).toBe(true);
          expect(yield* Queue.take(otherReceived)).toEqual({
            kind: "bot-settings-request",
            messageId: mobileSteerMsgId,
            environmentId: ENV_LOCAL,
            botId: sharedBotId,
          });
          expect(yield* Queue.clear(originReceived)).toEqual([]);

          // Promoted queued steer fails closed while pending/running and routes exclusively to the promoting device once succeeded.
          turnItemsByThread.set(USER_THREAD_ID, [
            makeSteerItem(userMsgId, 100, { inputIntent: "turn_start", creationSource: "web" }),
            makeSteerItem(failedMessageId, 103),
            makeSteerItem(mobileSteerMsgId, 105),
            makeSteerItem(promotedSteerMsgId, 106, {
              inputIntent: "promoted_queued_to_steer",
              creationSource: "web",
            }),
          ]);
          for (const unsettledStatus of ["pending", "running"] as const) {
            yield* upsertSteerOutbox(
              "effect:steer:promoted-1",
              promotedSteerMsgId,
              unsettledStatus,
            );
            const promotedBlocked = yield* localHarness.callTool<BotManageResult>(
              userScope,
              "t3_bots_manage",
              { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
            );
            expect(promotedBlocked.ok).toBe(false);
            if (!promotedBlocked.ok) {
              expect(promotedBlocked.error.code).toBe("parent_not_active");
            }
            expect(yield* Queue.clear(originReceived)).toEqual([]);
            expect(yield* Queue.clear(otherReceived)).toEqual([]);
          }
          yield* upsertSteerOutbox("effect:steer:promoted-1", promotedSteerMsgId, "succeeded");
          const promotedNav = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(promotedNav.ok).toBe(true);
          expect(yield* Queue.take(originReceived)).toEqual({
            kind: "bot-settings-request",
            messageId: promotedSteerMsgId,
            environmentId: ENV_LOCAL,
            botId: sharedBotId,
          });
          expect(yield* Queue.clear(otherReceived)).toEqual([]);

          // Automated mid-turn steers (MCP agent messages and steered notifications) fail closed while unsettled and deny once delivered.
          yield* clearSteerOutbox();
          turnItemsByThread.set(USER_THREAD_ID, [
            makeSteerItem(userMsgId, 100, { inputIntent: "turn_start", creationSource: "web" }),
            makeSteerItem(agentSteerMsgId, 107, { createdBy: "agent", creationSource: "mcp" }),
          ]);
          yield* upsertSteerOutbox("effect:steer:agent-1", agentSteerMsgId, "running");
          const automatedUnsettledDenied = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(automatedUnsettledDenied.ok).toBe(false);
          if (!automatedUnsettledDenied.ok) {
            expect(automatedUnsettledDenied.error.code).toBe("parent_not_active");
          }
          yield* upsertSteerOutbox("effect:steer:agent-1", agentSteerMsgId, "succeeded");
          const automatedSteerDenied = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(automatedSteerDenied.ok).toBe(false);
          if (!automatedSteerDenied.ok) {
            expect(automatedSteerDenied.error.code).toBe("capability_denied");
          }
          expect(yield* Queue.clear(originReceived)).toEqual([]);
          expect(yield* Queue.clear(otherReceived)).toEqual([]);

          yield* clearSteerOutbox();
          turnItemsByThread.set(USER_THREAD_ID, [
            makeSteerItem(userMsgId, 100, { inputIntent: "turn_start", creationSource: "web" }),
            {
              id: IdAllocator.derive.userTurnItem({ messageId: notifSteerMsgId }),
              threadId: USER_THREAD_ID,
              runId: userRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 108,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "notification",
              source: { kind: "subagent" },
              outcome: "completed",
              summary: "Delegated task finished",
              detail: "",
            } as OrchestrationV2TurnItem,
          ]);
          yield* upsertSteerOutbox("effect:steer:notif-1", notifSteerMsgId, "running");
          const notifUnsettledDenied = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(notifUnsettledDenied.ok).toBe(false);
          if (!notifUnsettledDenied.ok) {
            expect(notifUnsettledDenied.error.code).toBe("parent_not_active");
          }
          yield* upsertSteerOutbox("effect:steer:notif-1", notifSteerMsgId, "succeeded");
          const notifSteerDenied = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(notifSteerDenied.ok).toBe(false);
          if (!notifSteerDenied.ok) {
            expect(notifSteerDenied.error.code).toBe("capability_denied");
          }
          expect(yield* Queue.clear(originReceived)).toEqual([]);
          expect(yield* Queue.clear(otherReceived)).toEqual([]);

          // Delayed linked reply rejects both unsettled and confirmed steers arriving mid-flight without navigating either device.
          for (const midFlightSteerStatus of ["running", "succeeded"] as const) {
            yield* clearSteerOutbox();
            turnItemsByThread.set(USER_THREAD_ID, [
              makeSteerItem(userMsgId, 100, { inputIntent: "turn_start", creationSource: "web" }),
            ]);
            peerEntered = yield* Deferred.make<void>();
            peerGate = yield* Deferred.make<void>();
            const delayedRemoteFiber = yield* Effect.forkScoped(
              localHarness.callTool<BotManageResult>(userScope, "t3_bots_manage", {
                action: "open_settings",
                environmentId: ENV_REMOTE,
                botId: sharedBotId,
              }),
            );
            yield* Deferred.await(peerEntered);
            yield* upsertSteerOutbox(
              `effect:steer:delayed-${midFlightSteerStatus}`,
              mobileSteerMsgId,
              midFlightSteerStatus,
            );
            turnItemsByThread.set(USER_THREAD_ID, [
              makeSteerItem(userMsgId, 100, { inputIntent: "turn_start", creationSource: "web" }),
              makeSteerItem(mobileSteerMsgId, 109),
            ]);
            yield* Deferred.succeed(peerGate, undefined);
            const delayedRemoteResult = yield* Fiber.join(delayedRemoteFiber);
            expect(delayedRemoteResult.ok).toBe(false);
            if (!delayedRemoteResult.ok) {
              expect(delayedRemoteResult.error.code).toBe("parent_not_active");
            }
            expect(yield* Queue.clear(originReceived)).toEqual([]);
            expect(yield* Queue.clear(otherReceived)).toEqual([]);
          }
          peerEntered = undefined;
          peerGate = undefined;
          yield* clearSteerOutbox();
          turnItemsByThread.delete(USER_THREAD_ID);

          // Late subscriber receives no replayed bot-settings-request.
          const lateReceived = yield* Queue.unbounded<OrchestrationV2ThreadStreamItem>();
          const lateStream = yield* subscribeOrchestrationV2Thread(
            {
              threadId: USER_THREAD_ID,
              requestCompletionMarker: true,
            },
            undefined,
            { sessionId: originSession, clientCapabilities: capableClient },
          );
          const lateFiber = yield* lateStream.pipe(
            Stream.runForEach((item) => Queue.offer(lateReceived, item)),
            Effect.forkScoped,
          );
          expect((yield* Queue.take(lateReceived)).kind).toBe("snapshot");
          expect((yield* Queue.take(lateReceived)).kind).toBe("synchronized");
          expect(yield* Queue.clear(lateReceived)).toEqual([]);
          yield* Fiber.interrupt(lateFiber);

          // Originating client leaves (other device still subscribed): honest no_active_client fallback.
          yield* Fiber.interrupt(originFiber);
          const noClientNav = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            {
              action: "open_settings",
              environmentId: ENV_LOCAL,
              botId: sharedBotId,
            },
          );
          expect(noClientNav.ok).toBe(true);
          if (!noClientNav.ok) return;
          const noClientResult = {
            environmentId: ENV_LOCAL,
            environmentLabel: "Main Mac",
            botId: sharedBotId,
            navigation: {
              status: "no_active_client",
              botName: "Joker",
              deliveredClients: 0,
              message:
                'Verified Bot "Joker" (bot-joker-shared) on Main Mac (env-local), but no active client supporting Bot settings navigation is currently viewing this thread from the requesting session. No UI change occurred and no Bot settings were modified or run. Open Bots -> "Joker" on Main Mac.',
            },
          };
          expect(noClientNav.value).toStrictEqual(noClientResult);
          expect(yield* Queue.clear(otherReceived)).toEqual([]);

          // Non-mutating lower-mode thread: fails closed (no_active_client, zero broadcast) when originating session is unknown.
          const unknownOriginQueue = yield* viewers.openBotSettingsQueue(
            LOW_MODE_THREAD_ID,
            originSession,
          );
          const lowModeNav = yield* localHarness.callTool<BotManageResult>(
            lowModeScope,
            "t3_bots_manage",
            {
              action: "open_settings",
              environmentId: ENV_LOCAL,
              botId: sharedBotId,
            },
          );
          expect(lowModeNav.ok).toBe(true);
          if (!lowModeNav.ok) return;
          expect(lowModeNav.value).toStrictEqual(noClientResult);
          expect(yield* Queue.clear(unknownOriginQueue)).toEqual([]);

          // 5. Denied / stale / invalid callers are rejected without emitting anything.
          const missingEnv = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            { action: "open_settings", botId: sharedBotId },
          );
          expect(missingEnv.ok).toBe(false);
          if (!missingEnv.ok) expect(missingEnv.error.code).toBe("invalid_request");

          const missingBot = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: "bot-missing" },
          );
          expect(missingBot.ok).toBe(false);
          if (!missingBot.ok) expect(missingBot.error.code).toBe("invalid_request");

          const outsideClientScope: McpInvocationContext.McpInvocationScope = {
            environmentId: ENV_LOCAL,
            requestNamespace: "outside-cli",
            thread: undefined,
            client: { sessionId: "cli-1", label: "CLI", access: "full-access" },
            issuedAt: 1,
            capabilities: new Set(["orchestration"]),
          };
          const outsideDenied = yield* localHarness.callTool<BotManageResult>(
            outsideClientScope,
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(outsideDenied.ok).toBe(false);
          if (!outsideDenied.ok) {
            expect(outsideDenied.error.code).toBe("thread_credential_required");
          }

          const subagentDenied = yield* localHarness.callTool<BotManageResult>(
            makeThreadScope(SUBAGENT_THREAD_ID),
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(subagentDenied.ok).toBe(false);
          if (!subagentDenied.ok) expect(subagentDenied.error.code).toBe("capability_denied");

          const fencedDenied = yield* localHarness.callTool<BotManageResult>(
            makeThreadScope(FENCED_THREAD_ID),
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(fencedDenied.ok).toBe(false);
          if (!fencedDenied.ok) expect(fencedDenied.error.code).toBe("capability_denied");

          const idleDenied = yield* localHarness.callTool<BotManageResult>(
            makeThreadScope(idleThreadId),
            "t3_bots_manage",
            { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(idleDenied.ok).toBe(false);
          if (!idleDenied.ok) expect(idleDenied.error.code).toBe("parent_not_active");

          for (const nonUserThread of [agentRunThreadId, guestRunThreadId, scheduledRunThreadId]) {
            const denied = yield* localHarness.callTool<BotManageResult>(
              makeThreadScope(nonUserThread),
              "t3_bots_manage",
              { action: "open_settings", environmentId: ENV_LOCAL, botId: sharedBotId },
            );
            expect(denied.ok).toBe(false);
            if (!denied.ok) expect(denied.error.code).toBe("capability_denied");
          }

          // Opening either editor leaves both full definitions, assignments, and run histories intact.
          expect(yield* inventory).toStrictEqual(beforeLocal);
          expect(yield* inventory.pipe(Effect.provide(peerCtx))).toStrictEqual(beforeRemote);
          const remoteHistory = yield* remoteHarness
            .callTool<BotManageResult>(remoteSeedScope, "t3_bots_manage", {
              action: "history",
              environmentId: ENV_REMOTE,
              botId: sharedBotId,
            })
            .pipe(Effect.provide(peerCtx));
          expect(remoteHistory.ok).toBe(true);
          if (remoteHistory.ok) expect(remoteHistory.value.runs).toEqual([]);
          const history = yield* localHarness.callTool<BotManageResult>(
            userScope,
            "t3_bots_manage",
            { action: "history", environmentId: ENV_LOCAL, botId: sharedBotId },
          );
          expect(history.ok).toBe(true);
          if (history.ok) expect(history.value.runs).toEqual([]);
        }).pipe(Effect.provide(localCtx));
      }),
    );
  },
);

it.effect("creates, keeps, changes and clears a Bot's fallback model", () => {
  const { fullLayer, callTool } = createHarness({
    providers: [
      { instanceId: PROVIDER_ID, model: DEFAULT_MODEL.model },
      { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-test" },
    ].map(({ instanceId, model }) => ({
      instanceId,
      driver: ProviderDriverKind.make(instanceId),
      enabled: true,
      installed: true,
      version: null,
      status: "ready" as const,
      auth: { status: "authenticated" as const },
      checkedAt: "2026-12-07T00:00:00.000Z",
      models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    })),
  });
  return Effect.gen(function* () {
    const manage = (args: Record<string, unknown>) =>
      callTool<BotManageResult>(makeThreadScope(USER_THREAD_ID), "t3_bots_manage", args);
    const accept = Effect.fnUntraced(function* (args: Record<string, unknown>) {
      const result = yield* manage(args);
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    });
    const fallback = { instanceId: "claudeAgent", model: "claude-test" };
    const { botId } = yield* accept({
      action: "create",
      name: "Watcher",
      instructions: "Watch.",
      fallbackModelSelection: fallback,
    });
    expect(
      yield* manage({
        action: "update",
        botId,
        fallbackModelSelection: { ...fallback, model: "made-up" },
      }),
    ).toMatchObject({ ok: false, error: { code: "model_unavailable" } });
    for (const [update, expected] of [
      [{ name: "Renamed" }, fallback],
      [{ fallbackModelSelection: null }, null],
      [{ name: "Again" }, null],
      [{ fallbackModelSelection: fallback }, fallback],
    ] as const) {
      yield* accept({ action: "update", botId, ...update });
      const { bot } = yield* accept({ action: "inspect", botId });
      expect(bot?.fallbackModelSelection).toEqual(expected);
      expect(bot?.modelSelection).toEqual(DEFAULT_MODEL);
    }

    // Once the user bans the fallback, agents may not set up work that could start on it.
    const schedule = { type: "interval", everyMs: 3_600_000 };
    const trigger = { action: "upsert_trigger", botId, triggerTitle: "Hourly", schedule };
    const { trigger: paused } = yield* accept({ ...trigger, enabled: false });
    yield* (yield* ModelRoutingService).addBan({ canonicalModel: fallback.model, reason: "slow" });
    for (const args of [
      { action: "set_enabled", botId, enabled: true },
      { action: "update", botId, enabled: true },
      trigger,
      { action: "upsert_trigger", botId, taskId: paused?.taskId, enabled: true },
    ])
      expect([args, yield* manage(args)]).toMatchObject([
        args,
        {
          ok: false,
          error: {
            code: "model_unavailable",
            message:
              'The user banned claude-test on 1970-01-01 (reason: "slow"), so agents cannot start work on it. Use another model. Lifting the ban is the user\'s call: Unban in Settings → Model Routing, or t3_model_routing_set_ban with banned:false if they ask you to.',
          },
        },
      ]);
    yield* accept({ action: "run", botId });
  }).pipe(Effect.provide(fullLayer.pipe(Layer.provideMerge(ModelRoutingInMemory.layer()))));
});

it.effect("gives a new Bot a 15-minute run limit unless its creator chooses one", () => {
  const { fullLayer, callTool } = createHarness();
  return Effect.gen(function* () {
    const scope = makeThreadScope(USER_THREAD_ID);
    for (const [name, limit, saved] of [
      ["Omitted", {}, 15],
      ["Chosen", { limitMinutes: 90 }, 90],
      ["Unlimited", { limitMinutes: null }, null],
    ] as const) {
      const created = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "create",
        name,
        instructions: "Check the backups each night and report any that failed.",
        ...limit,
      });
      if (!created.ok || created.value.botId === undefined) {
        throw new Error(`Could not create ${name}`);
      }
      // An unrelated edit keeps the limit, including a deliberate null.
      yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "update",
        botId: created.value.botId,
        name: `${name} renamed`,
      });
      const inspected = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "inspect",
        botId: created.value.botId,
      });
      if (!inspected.ok) throw new Error(`Could not inspect ${name}`);
      expect(inspected.value.bot?.name).toBe(`${name} renamed`);
      expect(inspected.value.bot?.limitMinutes).toBe(saved);
      expect(inspected.value.bot?.readinessWarnings?.map((warning) => warning.code)).toEqual(
        saved === null ? ["unbounded_limit"] : [],
      );
    }
  }).pipe(Effect.provide(fullLayer));
});

it.effect("keeps unsigned webhooks off full-access Bots", () => {
  const { fullLayer, callTool } = createHarness();
  return Effect.gen(function* () {
    const schedules = yield* ScheduledTaskService.ScheduledTaskService;
    const sql = yield* SqlClient.SqlClient;
    const scope = makeThreadScope(USER_THREAD_ID);
    const manage = (args: Record<string, unknown>) =>
      callTool<BotManageResult>(scope, "t3_bots_manage", args);
    const signature = {
      header: "X-Hub-Signature-256",
      encoding: "hex",
      prefix: "sha256=",
      secret: "fixture-hmac-secret-value",
    };
    const expectRefusal = (result: { readonly ok: boolean }) => {
      expect(result.ok).toBe(false);
      const text = JSON.stringify(result);
      expect(text).toContain("schedule.signature");
      expect(text).toContain("request_secret");
    };
    const upsert = (botId: string, schedule: Record<string, unknown>, extra = {}) =>
      manage({ action: "upsert_trigger", botId, triggerTitle: "Hook", schedule, ...extra });

    for (const [id, runtimeMode] of [
      ["bot-full", "full-access"],
      ["bot-ask", "approval-required"],
    ] as const) {
      yield* schedules.botCommand({
        type: "save",
        create: true,
        bot: makeBot(id, id, {
          runtimeMode,
          instructions: "Triage each incoming event and summarize what changed.",
          limitMinutes: 15,
        }),
      });
    }

    expectRefusal(yield* upsert("bot-full", { type: "webhook" }));
    expectRefusal(yield* upsert("bot-full", { type: "webhook" }, { enabled: false }));
    expect((yield* schedules.list()).tasks).toHaveLength(0);
    const signed = yield* upsert("bot-full", { type: "webhook", signature });
    expect(signed.ok && signed.value.trigger?.hasWebhookSecret).toBe(true);

    const unsigned = yield* upsert("bot-ask", { type: "webhook" });
    if (!unsigned.ok || !unsigned.value.trigger) throw new Error("Unsigned webhook was refused");
    const taskId = unsigned.value.trigger.taskId;
    const inspected = yield* manage({ action: "inspect", botId: "bot-ask" });
    expect(
      inspected.ok && inspected.value.bot?.readinessWarnings?.map((warning) => warning.code),
    ).toEqual(["unsigned_webhook"]);
    const upgrade = { action: "update", botId: "bot-ask", runtimeMode: "full-access" };
    expectRefusal(yield* manage(upgrade));
    expect((yield* schedules.list()).bots?.find((bot) => bot.id === "bot-ask")?.runtimeMode).toBe(
      "approval-required",
    );

    // A Bot that had both before this rule can still be edited and its trigger turned off.
    yield* sql`UPDATE ultra_bots SET definition=json_set(definition,'$.runtimeMode','full-access') WHERE id='bot-ask'`;
    expect((yield* manage({ action: "update", botId: "bot-ask", name: "Renamed" })).ok).toBe(true);
    expectRefusal(
      yield* manage({
        action: "upsert_trigger",
        botId: "bot-ask",
        taskId,
        triggerTitle: "Still on",
      }),
    );
    const toggle = (enabled: boolean) => schedules.setEnabled({ id: taskId, enabled });
    const toggleBot = (enabled: boolean) =>
      schedules.botCommand({ type: "setEnabled", id: "bot-ask", enabled });
    yield* toggleBot(false);
    expect((yield* Effect.flip(toggleBot(true))).message).toContain("signed webhook");
    const paused = yield* manage({
      action: "upsert_trigger",
      botId: "bot-ask",
      taskId,
      enabled: false,
    });
    expect(paused.ok && paused.value.trigger?.enabled).toBe(false);
    yield* toggleBot(true);
    expect((yield* Effect.flip(toggle(true))).message).toContain("signed webhook");
    expect((yield* schedules.list()).tasks.find((task) => task.id === taskId)?.enabled).toBe(false);

    yield* sql`UPDATE ultra_bots SET definition=json_set(definition,'$.runtimeMode','approval-required') WHERE id='bot-ask'`;
    expect((yield* toggle(true)).task.enabled).toBe(true);
    yield* sql`UPDATE ultra_bots SET definition=json_set(definition,'$.runtimeMode','full-access') WHERE id='bot-ask'`;
    expect((yield* toggle(false)).task.enabled).toBe(false);
    yield* sql`UPDATE ultra_bots SET definition=json_set(definition,'$.runtimeMode','approval-required') WHERE id='bot-ask'`;
    expect((yield* upsert("bot-ask", { type: "webhook", signature }, { taskId })).ok).toBe(true);
    expect((yield* manage(upgrade)).ok).toBe(true);
    yield* toggle(false);
    expect((yield* toggle(true)).task.enabled).toBe(true);
  }).pipe(Effect.provide(fullLayer));
});

it.effect("requires an explicit project for threadless creation when the host has several", () => {
  const { fullLayer, callTool } = createHarness({ extraProject: true });
  return Effect.gen(function* () {
    const result = yield* callTool<BotManageResult>(
      {
        ...READ_ONLY_CLIENT_SCOPE,
        client: { sessionId: "client", label: "Test", access: "full-access" },
      },
      "t3_bots_manage",
      { action: "create", name: "Weather", instructions: "Check rain." },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { code: "target_required", message: expect.stringContaining("t3_project_list") },
    });
  }).pipe(Effect.provide(fullLayer));
});

const decodeBotManageResult = Schema.decodeUnknownEffect(BotManageResult);

it.effect(
  "inspect omits unset avatarDescription and BotManageResult decodes legacy null avatarDescription from linked peers",
  () => {
    const { fullLayer, callTool } = createHarness();
    return Effect.gen(function* () {
      const scope = makeThreadScope(USER_THREAD_ID);
      const created = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "create",
        name: "No Avatar Bot",
        instructions: "Check things quietly.",
        clientRequestId: "no-avatar-bot-1",
      });
      expect(created.ok).toBe(true);
      if (!created.ok || !created.value.botId) return;

      const inspected = yield* callTool<BotManageResult>(scope, "t3_bots_manage", {
        action: "inspect",
        botId: created.value.botId,
      });
      expect(inspected.ok).toBe(true);
      if (!inspected.ok || !inspected.value.bot) return;

      expect("avatarDescription" in inspected.value.bot).toBe(false);
      const wireLegacyPayload: unknown = JSON.parse(
        JSON.stringify({
          ...inspected.value,
          bot: { ...inspected.value.bot, avatarDescription: null },
        }),
      );
      const decoded = yield* decodeBotManageResult(wireLegacyPayload);
      expect(decoded.bot?.avatarDescription).toBeNull();
    }).pipe(Effect.provide(fullLayer));
  },
);

it.effect(
  "lets only a full-access Bot with scheduling:'all' manage Bots, locally and on linked environments",
  () => {
    const peerCalls: Array<string> = [];
    const peerForwarding: PeerForwarding.PeerForwarding["Service"] = {
      links: () =>
        Effect.succeed({
          environmentId: ENV_LOCAL,
          links: [
            {
              environmentId: ENV_REMOTE,
              label: "Studio Mac",
              status: "reachable" as const,
              access: "full-access" as const,
              expiresAt: "2027-01-01T00:00:00.000Z",
              lastError: null,
            },
          ],
          notListed: "",
        }),
      call: (_scope, tool, environmentId) => {
        peerCalls.push(tool.name);
        return Effect.succeed(
          (tool.name === "t3_bots_find"
            ? {
                source: "catalog",
                matches: [],
                totalMatches: 0,
                totalEvaluated: 0,
                truncated: false,
              }
            : {
                environmentId,
                environmentLabel: "Studio Mac",
                botId: "remote-bot-1",
                deleted: true,
              }) as never,
        );
      },
      readThread: () => Effect.die("unused"),
      interruptThread: () => Effect.die("unused"),
      waitForThread: () => Effect.die("unused"),
    };

    const all = { scheduling: "all" } as const;
    const requirement = "A Bot needs scheduling:'all' and full-access/default modes";
    const deniedBots: ReadonlyArray<{
      readonly id: string;
      readonly bot: Partial<UltraBot>;
      readonly thread?: Partial<OrchestrationV2ThreadShell>;
      readonly reason: string;
    }> = [
      {
        id: "bot-edits",
        bot: { ...all, runtimeMode: "auto-accept-edits" },
        reason: requirement,
      },
      { id: "bot-plan", bot: { ...all, interactionMode: "plan" }, reason: requirement },
      {
        id: "thread-edits",
        bot: all,
        thread: { runtimeMode: "auto-accept-edits" },
        reason: requirement,
      },
      { id: "thread-plan", bot: all, thread: { interactionMode: "plan" }, reason: requirement },
      { id: "bot-self-only", bot: { scheduling: "self" }, reason: requirement },
      {
        id: "thread-fenced",
        bot: all,
        thread: {
          linkOrigin: { sessionId: "peer-session-1", label: "Remote Laptop", access: "auto" },
        },
        reason: "started from Remote Laptop through a linked environment",
      },
    ];
    const deniedThreadId = (id: string) => ThreadId.make(`thread:${id}`);
    const childThreadId = ThreadId.make("thread:privileged-child");

    const { fullLayer, callTool } = createHarness({
      peerForwarding,
      extraThreads: [
        ...deniedBots.map(({ id, thread }) => makeThreadShell(deniedThreadId(id), thread)),
        makeThreadShell(childThreadId, {
          lineage: {
            rootThreadId: BOT_ALL_THREAD_ID,
            parentThreadId: BOT_ALL_THREAD_ID,
            relationshipToParent: "subagent",
          },
        }),
      ],
    });

    return Effect.gen(function* () {
      const schedules = yield* ScheduledTaskService.ScheduledTaskService;
      const management = yield* BotManagementService.BotManagementService;
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.formatIso(yield* DateTime.now);
      const seedBot = (bot: UltraBot) => schedules.botCommand({ type: "save", create: true, bot });
      const seedRun = (botId: string, threadId: ThreadId) =>
        sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes)
          VALUES(${MessageId.make(`msg:${botId}`)},${botId},${threadId},${RunId.make(`run:${botId}`)},'',NULL,NULL,${now},'new_thread',NULL)`;

      // The lowest modes, so a refusal below comes from the caller's authority and not its limits.
      yield* seedBot(
        makeBot("bot-target", "Target Bot", {
          runtimeMode: "approval-required",
          interactionMode: "plan",
          mcpTool: { enabled: true },
        }),
      );
      yield* seedBot(makeBot("bot-manager", "Manager Bot", { ...all, mcpTool: { enabled: true } }));
      yield* seedRun("bot-manager", BOT_ALL_THREAD_ID);
      for (const { id, bot } of deniedBots) {
        yield* seedBot(makeBot(id, id, bot));
        yield* seedRun(id, deniedThreadId(id));
      }

      const manage = (threadId: ThreadId, args: Record<string, unknown>) =>
        callTool<BotManageResult>(makeThreadScope(threadId), "t3_bots_manage", args);
      const invoke = Effect.fn(function* (threadId: ThreadId, targetBotId = "bot-target") {
        const listed = yield* schedules.list();
        const entry = botMcpToolCatalog(listed.bots ?? []).find(
          (candidate) => candidate.bot.id === targetBotId,
        );
        return yield* management.invokeExposed(
          {
            ...makeThreadScope(threadId),
            thread: {
              threadId,
              providerSessionId: `session:${threadId}`,
              providerInstanceId: PROVIDER_ID,
            },
          },
          { botId: targetBotId, toolName: entry?.toolName ?? "", task: "Check in" },
        );
      });
      const mutations = [
        { action: "create", name: "Spawned", instructions: "Help out" },
        { action: "update", botId: "bot-target", name: "Renamed" },
        { action: "set_enabled", botId: "bot-target", enabled: false },
        { action: "run", botId: "bot-target" },
        { action: "delete", botId: "bot-target" },
        { action: "delete", environmentId: ENV_REMOTE, botId: "remote-bot-1" },
      ];

      for (const { id, reason } of deniedBots) {
        const threadId = deniedThreadId(id);
        for (const args of mutations) {
          const denied = yield* manage(threadId, args);
          expect(denied, `${id} ${args.action}`).toMatchObject({
            ok: false,
            error: { code: "capability_denied", message: expect.stringContaining(reason) },
          });
        }
        expect(yield* Effect.flip(invoke(threadId)), id).toMatchObject({
          code: "capability_denied",
        });
        const remoteFind = yield* callTool<BotFindResult>(
          makeThreadScope(threadId),
          "t3_bots_find",
          { environmentId: ENV_REMOTE },
        );
        expect(remoteFind, id).toMatchObject({
          ok: false,
          error: { code: "capability_denied" },
        });
        expect(
          (yield* callTool<BotFindResult>(makeThreadScope(threadId), "t3_bots_find", {})).ok,
          id,
        ).toBe(true);
        const inspectable = id === "bot-self-only" ? id : "bot-target";
        expect(
          yield* manage(threadId, { action: "inspect", botId: inspectable }),
          id,
        ).toMatchObject({ ok: true, value: { bot: { canManage: false } } });
      }
      for (const args of mutations) {
        expect(yield* manage(childThreadId, args), `child ${args.action}`).toMatchObject({
          ok: false,
          error: { code: "capability_denied", message: expect.stringContaining("Subagents") },
        });
      }
      expect(peerCalls).toEqual([]);

      const allowed = (args: Record<string, unknown>) => manage(BOT_ALL_THREAD_ID, args);
      expect(
        yield* allowed({
          action: "create",
          name: "Helper",
          instructions: "Help out",
          runtimeMode: "full-access",
          scheduling: "all",
        }),
      ).toMatchObject({ ok: true, value: { bot: { name: "Helper", canManage: true } } });
      expect(
        yield* allowed({ action: "update", botId: "bot-target", name: "Renamed" }),
      ).toMatchObject({ ok: true, value: { bot: { name: "Renamed", canManage: true } } });
      for (const enabled of [false, true]) {
        expect(
          yield* allowed({ action: "set_enabled", botId: "bot-target", enabled }),
        ).toMatchObject({ ok: true, value: { bot: { enabled } } });
      }
      expect((yield* allowed({ action: "run", botId: "bot-target" })).ok).toBe(true);
      expect(yield* invoke(BOT_ALL_THREAD_ID)).toMatchObject({
        status: "running",
        botId: "bot-target",
      });
      expect(yield* Effect.flip(invoke(BOT_ALL_THREAD_ID, "bot-manager"))).toMatchObject({
        code: "capability_denied",
      });
      expect(yield* allowed({ action: "delete", botId: "bot-target" })).toMatchObject({
        ok: true,
        value: { deleted: true },
      });

      // Managing Bots does not extend to steering the user's screen.
      for (const environmentId of [ENV_LOCAL, ENV_REMOTE]) {
        expect(
          yield* allowed({ action: "open_settings", environmentId, botId: "bot-manager" }),
        ).toMatchObject({ ok: false, error: { code: "capability_denied" } });
      }
      expect(peerCalls).toEqual([]);

      const managerScope = makeThreadScope(BOT_ALL_THREAD_ID);
      expect((yield* callTool<BotFindResult>(managerScope, "t3_bots_find", {})).ok).toBe(true);
      expect(
        (yield* callTool<BotFindResult>(managerScope, "t3_bots_find", {
          environmentId: ENV_REMOTE,
        })).ok,
      ).toBe(true);
      expect(
        (yield* allowed({
          action: "delete",
          environmentId: ENV_REMOTE,
          botId: "remote-bot-1",
        })).ok,
      ).toBe(true);
      expect(peerCalls).toEqual(["t3_bots_find", "t3_bots_find", "t3_bots_manage"]);
    }).pipe(Effect.provide(BotManagementService.layer.pipe(Layer.provideMerge(fullLayer))));
  },
);
