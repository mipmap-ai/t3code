import { isDirectUserInitiatedMessage } from "./BotConversation.ts";
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { managedRuntimeModeDenial } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type BotCommand,
  type BotResult,
  type ScheduledTask,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskError,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsertInput,
  type UltraBot,
  botAutoSettle,
} from "@t3tools/contracts/scheduledTask";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { DEFAULT_BOT_LIMIT_MINUTES, evaluateBotReadiness } from "@t3tools/shared/botReadiness";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tool from "effect/ai/Tool";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  interactionModeRank,
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  runtimeModeRank,
} from "../mcp/delegatedTaskModes.ts";
import { bannedModelRefusal } from "../mcp/bannedModels.ts";
import { requireSelectableModel } from "../mcp/OrchestratorMcpService.ts";
import { assertNotLinked, fencingLinkOrigin } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { type Caller, assertLiveCaller, readCaller, unavailable } from "../mcp/threadAccess.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
  type BotCallerGrant,
  type BotCommandOptions,
  type BotWakeReceipt,
  type BotSavePatchField,
  type ScheduledTaskDeleteOptions,
  type ScheduledTaskUpsertOptions,
  canManageTrigger,
} from "../scheduledTasks/UltraBots.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  type BotCloudMode,
  type BotDiscoveryCandidate,
  type BotDiscoveryEvaluation,
  type BotDiscoveryIndexedCandidate,
  type BotDiscoveryMatch,
  type BotDiscoveryPossibleMatch,
  type BotTriggerBrief,
  evaluateBotDiscovery,
  mergeBotDiscoveryEvaluations,
} from "./BotDiscovery.ts";
import { readCurrentBotSearchProfiles } from "./BotSearchProfiles.ts";
import {
  BOT_FIND_TOOL_NAME,
  type BotDetailsSchema,
  BotFindInput,
  BotFindResult,
  type BotManageInput,
  type BotManageResult,
  type BotSkippedEnvironmentSchema,
  type BotSummarySchema,
  type BotTriggerInspectSchema,
} from "./BotSchemas.ts";

/**
 * Forward-compatible view of optional Bot fields owned by Cloud/contracts (`scheduledTask.ts`).
 * Compiles cleanly both before and after `skills`, `cloudMode`, and `botFeatures` land there.
 */
interface BotFeatures {
  readonly skills: boolean;
  readonly cloud: boolean;
}

type ExtendedUltraBot = UltraBot & {
  readonly skills?: ReadonlyArray<string> | undefined;
  readonly cloudMode?: BotCloudMode | undefined;
};

type ExtendedScheduledTaskListResult = ScheduledTaskListResult & {
  readonly botFeatures?: BotFeatures | undefined;
};

/**
 * Forward-compatible server-internal invocation surface for `ScheduledTaskService`.
 * These extra arguments are never exposed over WS/RPC (`ws.ts` passes only the first arg).
 */
type ScheduledTaskServiceInternal = ScheduledTaskService.ScheduledTaskService["Service"] & {
  readonly botCommand: (
    input: BotCommand,
    options?: BotCommandOptions,
  ) => Effect.Effect<BotResult & { readonly receipt?: BotWakeReceipt }, ScheduledTaskError>;
  readonly upsert: (
    input: ScheduledTaskUpsertInput,
    creatorBotId?: string,
    options?: ScheduledTaskUpsertOptions,
  ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
  readonly delete: (
    input: ScheduledTaskDeleteInput,
    options?: ScheduledTaskDeleteOptions,
  ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
};

const PEER_BOT_FIND_TIMEOUT = Duration.millis(5_000);
const PEER_BOT_FIND_CONCURRENCY = 4;
const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const PeerBotFindTool = Tool.make(BOT_FIND_TOOL_NAME, {
  description: "Internal peer lookup for Bots.",
  parameters: BotFindInput,
  success: BotFindResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
});

const fail = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

function mapScheduledTaskError(
  fallbackCode: OrchestratorMcpFailure["code"],
  prefix: string,
  error: { readonly message: string },
): OrchestratorMcpFailure {
  const msg = error.message;
  if (msg.includes("above caller limit") && msg.includes("runtime mode")) {
    return fail("runtime_mode_escalation_denied", `${prefix}: ${msg}`);
  }
  if (msg.includes("above caller limit") && msg.includes("interaction mode")) {
    return fail("interaction_mode_escalation_denied", `${prefix}: ${msg}`);
  }
  if (
    msg.includes("scheduling:'all'") ||
    msg.includes("scheduling permission denied") ||
    msg.includes("limits threads to ") ||
    msg.includes("policy does not allow")
  ) {
    return fail("capability_denied", `${prefix}: ${msg}`);
  }
  if (
    msg.includes("Bot is paused.") ||
    msg.includes("Cannot change a trigger's Bot.") ||
    msg.includes("Task does not belong to that Bot.") ||
    msg.toLowerCase().includes("already exists")
  ) {
    return fail("invalid_request", `${prefix}: ${msg}`);
  }
  return fail(fallbackCode, `${prefix}: ${msg}`);
}

function readBotSkills(bot: ExtendedUltraBot): ReadonlyArray<string> {
  if (!Array.isArray(bot.skills)) return [];
  const seen = new Set<string>();
  const normalized: Array<string> = [];
  for (const raw of bot.skills) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

function readBotCloudMode(bot: ExtendedUltraBot): BotCloudMode | undefined {
  return bot.cloudMode === "pinned" || bot.cloudMode === "any" ? bot.cloudMode : undefined;
}

function readBotNotifications(bot: ExtendedUltraBot): UltraBot["notifications"] {
  return bot.notifications === "attention" ||
    bot.notifications === "all" ||
    bot.notifications === "off"
    ? bot.notifications
    : undefined;
}

function readBotFeatures(listed: ExtendedScheduledTaskListResult): BotFeatures {
  return {
    skills: listed.botFeatures?.skills === true,
    cloud: listed.botFeatures?.cloud === true,
  };
}

function normalizeSkillList(skills: ReadonlyArray<string>): ReadonlyArray<string> {
  const seen = new Set<string>();
  const result: Array<string> = [];
  for (const raw of skills) {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function formatInterval(everyMs: number): string {
  if (everyMs % 86_400_000 === 0) return `every ${everyMs / 86_400_000}d`;
  if (everyMs % 3_600_000 === 0) return `every ${everyMs / 3_600_000}h`;
  if (everyMs % 60_000 === 0) return `every ${everyMs / 60_000}m`;
  return `every ${Math.round(everyMs / 1_000)}s`;
}

function summarizeSchedule(schedule: ScheduledTaskSchedule): string {
  switch (schedule.type) {
    case "interval":
      return formatInterval(schedule.everyMs);
    case "fixed_time": {
      const days =
        schedule.weekdays === undefined ||
        schedule.weekdays.length === 0 ||
        schedule.weekdays.length === 7
          ? "daily"
          : schedule.weekdays.map((day) => WEEKDAY_NAMES[day] ?? String(day)).join(",");
      return `${days} at ${schedule.timeOfDay}`;
    }
    case "once":
      return `once at ${schedule.runAt}`;
    case "webhook":
      return schedule.signature !== null ? "webhook (signed)" : "webhook";
    case "event": {
      const parts: Array<string> = [schedule.event];
      if (schedule.ref) parts.push(schedule.ref);
      const delay = schedule.delaySeconds ?? 0;
      if (delay > 0) {
        parts.push(
          delay % 3600 === 0
            ? `+${delay / 3600}h`
            : delay % 60 === 0
              ? `+${delay / 60}m`
              : `+${delay}s`,
        );
      }
      return `event (${parts.join(" · ")})`;
    }
  }
}

function toTriggerBrief(task: ScheduledTask): BotTriggerBrief {
  return {
    taskId: task.id,
    title: task.title,
    enabled: task.enabled,
    scheduleType: task.schedule.type,
    scheduleSummary: summarizeSchedule(task.schedule),
    nextRunAt: task.nextRunAt,
  };
}

function toTriggerInspect(task: ScheduledTask): BotTriggerInspectSchema {
  return {
    ...toTriggerBrief(task),
    prompt: task.prompt,
    schedule: task.schedule,
    lastRunAt: task.lastRunAt,
    lastRunStatus: task.lastRunStatus,
    lastRunError: task.lastRunError,
    runCount: task.runCount,
    ...(task.webhook === undefined ? {} : { hasWebhookSecret: task.webhook.hasSecret }),
    ...(task.blockedByPolicy === undefined ? {} : { blockedByPolicy: task.blockedByPolicy }),
  };
}

function toBotSummary(candidate: BotDiscoveryCandidate): BotSummarySchema {
  return {
    environmentId: candidate.environmentId,
    environmentLabel: candidate.environmentLabel,
    botId: candidate.botId,
    name: candidate.name,
    enabled: candidate.enabled,
    projectId: candidate.projectId,
    projectTitle: candidate.projectTitle,
    ...(candidate.skills.length > 0 ? { skills: candidate.skills } : {}),
    ...(candidate.cloudMode === undefined ? {} : { cloudMode: candidate.cloudMode }),
    ...(candidate.mcpTool === undefined ? {} : { mcpTool: candidate.mcpTool }),
    triggerCount: candidate.triggerCount,
    triggers: candidate.triggers,
  };
}

function toPeerDiscoveryCandidate(
  item: BotSummarySchema,
  fallbackEnvironmentLabel: string,
): BotDiscoveryCandidate {
  return {
    environmentId: item.environmentId,
    environmentLabel: item.environmentLabel || fallbackEnvironmentLabel,
    botId: item.botId,
    name: item.name,
    enabled: item.enabled,
    projectId: item.projectId,
    projectTitle: item.projectTitle,
    skills: item.skills ?? [],
    ...(item.cloudMode === undefined ? {} : { cloudMode: item.cloudMode }),
    ...(item.mcpTool === undefined ? {} : { mcpTool: item.mcpTool }),
    triggerCount: item.triggerCount,
    triggers: item.triggers,
  };
}

function combinePeerPageSource(
  current: BotDiscoveryEvaluation["source"] | undefined,
  next: BotDiscoveryEvaluation["source"],
): BotDiscoveryEvaluation["source"] {
  if (current === undefined || current === next) return next;
  if (current === "partial" || next === "partial") return "partial";
  if (current === "jev" || next === "jev") return "partial";
  if (current === "fallback" || next === "fallback") return "fallback";
  return "catalog";
}

function withinLimits(
  limits: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  },
  modes: { readonly runtimeMode: RuntimeMode; readonly interactionMode: ProviderInteractionMode },
): boolean {
  return (
    runtimeModeRank(modes.runtimeMode) <= runtimeModeRank(limits.runtimeMode) &&
    interactionModeRank(modes.interactionMode) <= interactionModeRank(limits.interactionMode)
  );
}

/**
 * Neutral default for unnamed Bots: never derive a name from standing instructions
 * or legacy descriptions so internal data cannot leak into discovery summaries or thread titles.
 */
function deriveBotName(
  requestedName: string | undefined,
  existingNames: ReadonlySet<string>,
): string {
  const firstCleanLine = (value: string | undefined): string => {
    if (!value) return "";
    const line =
      value
        .trim()
        .split(/[\r\n\u2028\u2029]/u, 1)[0]
        ?.trim() ?? "";
    const compact = line.replace(/\s+/gu, " ");
    return compact.length <= 60 ? compact : `${compact.slice(0, 57).trimEnd()}...`;
  };
  const base = firstCleanLine(requestedName) || "Bot";
  if (requestedName && requestedName.trim().length > 0) return base;
  if (!existingNames.has(base.toLowerCase())) return base;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${base} ${suffix}`;
    if (!existingNames.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}

const ACTIVE_UI_NAVIGATION_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "starting",
  "running",
  "waiting",
]);

type SteerOutboxStatus = "pending" | "running" | "succeeded" | "failed" | "cancelled";

type RunInputCandidate =
  | { readonly kind: "delivered"; readonly item: OrchestrationV2TurnItem }
  | { readonly kind: "requires_restart_confirmation"; readonly item: OrchestrationV2TurnItem }
  | {
      readonly kind: "requires_steer_confirmation";
      readonly item: OrchestrationV2TurnItem;
      readonly messageId: MessageId | null;
    };

const USER_TURN_ITEM_ID_PREFIX = "turn-item:message:";

function steerMessageIdForNotificationTurnItem(itemId: TurnItemId): MessageId | null {
  if (!itemId.startsWith(USER_TURN_ITEM_ID_PREFIX)) return null;
  try {
    const decoded = MessageId.make(
      decodeURIComponent(itemId.slice(USER_TURN_ITEM_ID_PREFIX.length)),
    );
    return IdAllocator.derive.userTurnItem({ messageId: decoded }) === itemId ? decoded : null;
  } catch {
    return null;
  }
}

function classifyRunInputCandidate(
  item: OrchestrationV2TurnItem,
  activeRun: OrchestrationV2Run,
): "ignore" | "unread" | RunInputCandidate {
  if (item.runId !== activeRun.id) return "ignore";
  if (
    activeRun.rootNodeId !== null &&
    item.nodeId !== null &&
    item.nodeId !== activeRun.rootNodeId
  ) {
    return "ignore";
  }
  if (item.type === "user_message") {
    if (
      item.messageId.startsWith("async-answer:") ||
      item.messageId.startsWith("approval-feedback:")
    ) {
      return "ignore";
    }
    const isSteerIntent =
      item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer";
    if (item.messageId === activeRun.userMessageId) {
      if (item.status !== "completed") return "unread";
      return isSteerIntent
        ? { kind: "requires_restart_confirmation", item }
        : { kind: "delivered", item };
    }
    if (!isSteerIntent) return "ignore";
    if (item.status !== "completed") return "unread";
    return { kind: "requires_steer_confirmation", item, messageId: item.messageId };
  }
  if (item.type === "notification") {
    // Steered automated notifications and delegated wakes use nativeItemRef:null and a non-system source.
    if (item.nativeItemRef !== null || item.source.kind === "system") return "ignore";
    if (item.status !== "completed") return "unread";
    if (item.id === IdAllocator.derive.userTurnItem({ messageId: activeRun.userMessageId })) {
      return { kind: "delivered", item };
    }
    return {
      kind: "requires_steer_confirmation",
      item,
      messageId: steerMessageIdForNotificationTurnItem(item.id),
    };
  }
  return "ignore";
}

interface CallerProvenance {
  readonly caller: Caller;
  readonly isSubagent: boolean;
  readonly callingBot: UltraBot | undefined;
}

/** Both the Bot's definition and its live thread must hold full authority, so narrowing either revokes it. */
const hasFullBotManagementAuthority = ({
  caller,
  callingBot,
  isSubagent,
}: CallerProvenance): boolean =>
  callingBot !== undefined &&
  callingBot.scheduling === "all" &&
  callingBot.runtimeMode === "full-access" &&
  callingBot.interactionMode === "default" &&
  caller.limits.runtimeMode === "full-access" &&
  caller.limits.interactionMode === "default" &&
  !isSubagent &&
  caller.scope.client?.access !== "read-only" &&
  fencingLinkOrigin(caller) === undefined;

const isRestrictedBot = (provenance: CallerProvenance): boolean =>
  provenance.callingBot !== undefined && !hasFullBotManagementAuthority(provenance);

const BOT_MANAGEMENT_REQUIREMENT =
  "A Bot needs scheduling:'all' and full-access/default modes, on both the Bot and its thread, to do this.";

interface ActiveUserNavigationCaller {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly messageId: MessageId;
}

export interface ForwardedManagePreflight {
  readonly openSettingsCaller?: ActiveUserNavigationCaller | undefined;
}

export class BotManagementService extends Context.Service<
  BotManagementService,
  {
    readonly preflightRemote: (
      scope: McpInvocationContext.McpInvocationScope,
      kind: "find" | "manage",
      input?: BotManageInput,
    ) => Effect.Effect<ForwardedManagePreflight, OrchestratorMcpFailure>;
    readonly completeForwardedManage: (
      scope: McpInvocationContext.McpInvocationScope,
      input: BotManageInput,
      targetEnvironmentId: EnvironmentId,
      result: BotManageResult,
      preflight?: ForwardedManagePreflight,
    ) => Effect.Effect<BotManageResult, OrchestratorMcpFailure>;
    readonly find: (
      scope: McpInvocationContext.McpInvocationScope,
      input: BotFindInput,
    ) => Effect.Effect<BotFindResult, OrchestratorMcpFailure>;
    readonly manage: (
      scope: McpInvocationContext.McpInvocationScope,
      input: BotManageInput,
    ) => Effect.Effect<BotManageResult, OrchestratorMcpFailure>;
    /** Runs a Bot an agent called through its MCP tool, with the calling thread's authority. */
    readonly invokeExposed: (
      scope: McpInvocationContext.McpThreadInvocationScope,
      input: BotInvokeExposedInput,
    ) => Effect.Effect<BotInvokeExposedReceipt, OrchestratorMcpFailure>;
  }
>()("t3/bots/BotManagementService") {}

export interface BotInvokeExposedInput {
  readonly botId: string;
  readonly toolName: string;
  readonly task: string;
  readonly context?: string | undefined;
}

export interface BotInvokeExposedReceipt {
  readonly status: "running";
  readonly botId: string;
  readonly botName: string;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly link: string;
  readonly next: string;
}

const make = Effect.gen(function* () {
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const scheduledTasksInternal = scheduledTasks as ScheduledTaskServiceInternal;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const peerForwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
  const threadViewers = yield* Effect.serviceOption(ThreadViewers.ThreadViewers);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathService = yield* Effect.serviceOption(Path.Path);
  const httpClient = yield* Effect.serviceOption(HttpClient.HttpClient);
  const sqlClient = yield* Effect.serviceOption(SqlClient.SqlClient);
  const refuseBanned = yield* bannedModelRefusal;
  const hostEnv = yield* HostProcess.Environment;

  // Serialize per-Bot and per-trigger mutations so concurrent patches or mirror creates cannot race.
  const botLocks = yield* RcMap.make({ lookup: (_key: string) => Semaphore.make(1) });
  const withLock = <A, E, R>(key: string, work: Effect.Effect<A, E, R>) =>
    RcMap.get(botLocks, key).pipe(
      Effect.flatMap((semaphore) => semaphore.withPermits(1)(work)),
      Effect.scoped,
    );
  const withBotAndTaskLock = <A, E, R>(
    botId: string,
    taskId: string | undefined,
    work: Effect.Effect<A, E, R>,
  ) =>
    taskId === undefined
      ? withLock(`bot:${botId}`, work)
      : withLock(`bot:${botId}`, withLock(`task:${taskId}`, work));

  const localEnvironmentLabel = (environmentId: EnvironmentId) =>
    serverEnvironment.getDescriptor.pipe(
      Effect.map((descriptor) => descriptor.label),
      Effect.orElseSucceed(() => String(environmentId)),
    );

  const listTasksAndBots = Effect.fn("BotManagementService.listTasksAndBots")(function* () {
    return (yield* scheduledTasks
      .list()
      .pipe(
        Effect.mapError((error) =>
          fail("orchestration_error", `Could not load Bots: ${error.message}`),
        ),
      )) as ExtendedScheduledTaskListResult;
  });

  const projectTitlesById = Effect.fn("BotManagementService.projectTitlesById")(function* () {
    const listed = yield* projects.listShells().pipe(Effect.orElseSucceed(() => []));
    const map = new Map<ProjectId, string>();
    for (const project of listed) {
      map.set(project.id, project.title);
    }
    return map;
  });

  const resolveProvenance = Effect.fn("BotManagementService.resolveProvenance")(function* (
    scope: McpInvocationContext.McpInvocationScope,
  ): Effect.fn.Return<CallerProvenance, OrchestratorMcpFailure> {
    const caller = yield* readCaller().pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
    );
    const isSubagent =
      scope.thread?.subagent === true ||
      caller.caller?.lineage.relationshipToParent === "subagent" ||
      (caller.caller?.delegatedFrom !== null && caller.caller?.delegatedFrom !== undefined);

    if (scope.thread === undefined) {
      return { caller, isSubagent: false, callingBot: undefined };
    }

    const callingBot = yield* scheduledTasks
      .botAuthority(scope.thread.threadId)
      .pipe(
        Effect.mapError((error) =>
          fail("capability_denied", `This thread cannot access or manage Bots: ${error.message}`),
        ),
      );
    return { caller, isSubagent, callingBot };
  });

  const assertCanMutateBots = Effect.fn("BotManagementService.assertCanMutateBots")(function* (
    provenance: CallerProvenance,
    operation: string,
  ) {
    if (provenance.isSubagent) {
      return yield* fail(
        "capability_denied",
        `Subagents and delegated children cannot ${operation}. Ask the parent thread or user to do this directly.`,
      );
    }
    yield* assertNotLinked(provenance.caller, operation);
    if (isRestrictedBot(provenance)) {
      return yield* fail(
        "capability_denied",
        `This Bot cannot ${operation}. ${BOT_MANAGEMENT_REQUIREMENT}`,
      );
    }
  });

  const canManageBot = (
    provenance: CallerProvenance,
    bot: UltraBot,
    triggers: ReadonlyArray<ScheduledTask>,
  ): boolean => {
    if (provenance.caller.scope.client?.access === "read-only") return false;
    if (provenance.isSubagent || isRestrictedBot(provenance)) return false;
    if (fencingLinkOrigin(provenance.caller) !== undefined) return false;
    if (
      bot.scheduling === "all" &&
      (provenance.caller.limits.runtimeMode !== "full-access" ||
        provenance.caller.limits.interactionMode !== "default")
    ) {
      return false;
    }
    if (!withinLimits(provenance.caller.limits, bot)) return false;
    return triggers.every((trigger) => withinLimits(provenance.caller.limits, trigger));
  };

  const callerGrant = (
    provenance: CallerProvenance,
    extra: Pick<BotCallerGrant, "requireEnabled" | "preserveEnabled" | "mayNotStart"> = {},
  ): BotCallerGrant => ({
    maxRuntimeMode: provenance.caller.limits.runtimeMode,
    maxInteractionMode: provenance.caller.limits.interactionMode,
    allowElevatedScheduling:
      (provenance.caller.limits.runtimeMode === "full-access" &&
        provenance.caller.limits.interactionMode === "default") ||
      provenance.callingBot?.scheduling === "all",
    ...extra,
  });

  const verifyTriggerReplayAuthority = Effect.fn(
    "BotManagementService.verifyTriggerReplayAuthority",
  )(function* (provenance: CallerProvenance, bot: UltraBot, existingTask: ScheduledTask) {
    if (existingTask.botId !== bot.id) {
      return yield* fail(
        "invalid_request",
        `Task "${existingTask.id}" no longer belongs to Bot "${bot.id}".`,
      );
    }
    if (!withinLimits(provenance.caller.limits, existingTask)) {
      return yield* fail(
        "runtime_mode_escalation_denied",
        `Trigger "${existingTask.title}" now runs above this caller's limits.`,
      );
    }
    if (
      provenance.callingBot !== undefined &&
      !canManageTrigger(provenance.callingBot, existingTask)
    ) {
      return yield* fail(
        "capability_denied",
        "Bot scheduling permission denied for this trigger; it was modified outside this Bot's authority.",
      );
    }
  });

  const assertBotWithinCallerLimits = Effect.fn("BotManagementService.assertBotWithinCallerLimits")(
    function* (
      provenance: CallerProvenance,
      bot: Pick<UltraBot, "name" | "runtimeMode" | "interactionMode" | "scheduling">,
      triggers: ReadonlyArray<ScheduledTask>,
    ) {
      const { caller, callingBot } = provenance;
      const callerHoldsElevatedScheduling =
        (caller.limits.runtimeMode === "full-access" &&
          caller.limits.interactionMode === "default") ||
        callingBot?.scheduling === "all";
      if (bot.scheduling === "all" && !callerHoldsElevatedScheduling) {
        return yield* fail(
          "capability_denied",
          `Bot "${bot.name}" holds scheduling:'all', which requires a full-access/default caller to modify, manage triggers, or run.`,
        );
      }
      yield* resolveRuntimeMode(caller.limits.runtimeMode, bot.runtimeMode).pipe(
        Effect.mapError(() =>
          fail(
            "runtime_mode_escalation_denied",
            `Bot "${bot.name}" runs in ${bot.runtimeMode}/${bot.interactionMode}, above this caller's ${caller.limits.runtimeMode}/${caller.limits.interactionMode} limit.`,
          ),
        ),
      );
      yield* resolveInteractionMode(caller.limits.interactionMode, bot.interactionMode).pipe(
        Effect.mapError(() =>
          fail(
            "interaction_mode_escalation_denied",
            `Bot "${bot.name}" runs in ${bot.runtimeMode}/${bot.interactionMode}, above this caller's ${caller.limits.runtimeMode}/${caller.limits.interactionMode} limit.`,
          ),
        ),
      );
      for (const trigger of triggers) {
        if (!withinLimits(caller.limits, trigger)) {
          return yield* fail(
            "runtime_mode_escalation_denied",
            `Trigger "${trigger.title}" on Bot "${bot.name}" runs in ${trigger.runtimeMode}/${trigger.interactionMode}, above this caller's ${caller.limits.runtimeMode}/${caller.limits.interactionMode} limit.`,
          );
        }
      }
    },
  );

  const assertVisibleForRead = (provenance: CallerProvenance, bot: UltraBot): boolean => {
    if (provenance.callingBot !== undefined) {
      if (provenance.callingBot.scheduling === "self") {
        return bot.id === provenance.callingBot.id;
      }
      if (provenance.callingBot.scheduling === "all") {
        return withinLimits(provenance.caller.limits, bot);
      }
      return false;
    }
    return true;
  };

  const createProjectId = Effect.fn("BotManagementService.createProjectId")(function* (
    caller: Caller,
    requested: ProjectId | undefined,
  ) {
    const projectId = requested ?? caller.caller?.projectId;
    if (projectId !== undefined) return projectId;
    const available = (yield* projects.listShells().pipe(Effect.mapError(unavailable))).filter(
      (project) => project.archivedAt == null,
    );
    if (available.length === 1) return available[0]!.id;
    return yield* fail(
      "target_required",
      available.length === 0
        ? "This host has no project. Create a project here before creating a Bot."
        : "This host has multiple projects and no calling thread here. Call t3_project_list with the same environmentId, then retry create with its projectId.",
    );
  });

  const requireExistingProject = Effect.fn("BotManagementService.requireExistingProject")(
    function* (projectId: ProjectId) {
      const project = yield* projects.getById(projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(project) || project.value.deletedAt !== null) {
        return yield* fail("invalid_request", `Project ${projectId} was not found.`);
      }
      return project.value;
    },
  );

  const projectDefaultModelSelection = Effect.fn(
    "BotManagementService.projectDefaultModelSelection",
  )(function* (project: Effect.Success<ReturnType<typeof requireExistingProject>>) {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(() => fail("orchestration_error", "Unable to read server settings.")),
    );
    const selection = resolveProjectSettings(settings, project.id, project).settings
      .defaultModelSelection;
    if (selection === null) {
      return yield* fail(
        "invalid_request",
        `Project ${project.id} has no default model. Pass modelSelection explicitly (check orchestrator_capabilities).`,
      );
    }
    return selection;
  });

  const validateModelSelection = Effect.fn("BotManagementService.validateModelSelection")(
    function* (
      caller: Caller,
      requested: ModelSelection,
      held?: ModelSelection,
      inherited = false,
    ) {
      yield* refuseBanned(requested);
      const providerList = yield* providers.getProviders.pipe(Effect.orElseSucceed(() => []));
      const provider = providerList.find(
        (candidate) => candidate.instanceId === requested.instanceId,
      );
      yield* requireSelectableModel(provider, requested, inherited ? requested : held);
      yield* refuseAgentModePick({
        callerRuntimeMode: caller.limits.runtimeMode,
        picked: requested.options,
        descriptors: providerOptionDescriptors(provider),
        held: held?.instanceId === requested.instanceId ? held.options : undefined,
      });
    },
  );

  /** Agents never start a banned model, so a run they ask for keeps to the primary instead. */
  const runGrant = (provenance: CallerProvenance) =>
    callerGrant(provenance, {
      requireEnabled: true,
      mayNotStart: (selection) => Effect.isFailure(refuseBanned(selection)),
    });

  /** For enabling work that later starts on its own, with either of the Bot's models. */
  const refuseBannedBot = (bot: Pick<UltraBot, "modelSelection" | "fallbackModelSelection">) =>
    Effect.andThen(
      refuseBanned(bot.modelSelection),
      bot.fallbackModelSelection ? refuseBanned(bot.fallbackModelSelection) : Effect.void,
    );

  const buildLocalCandidates = Effect.fn("BotManagementService.buildLocalCandidates")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    provenance: CallerProvenance,
    options: {
      readonly projectId?: ProjectId | undefined;
      readonly includeDisabled: boolean;
    },
  ) {
    const [listed, projectTitles, envLabel] = yield* Effect.all(
      [listTasksAndBots(), projectTitlesById(), localEnvironmentLabel(scope.environmentId)],
      { concurrency: "unbounded" },
    );
    const triggersByBot = new Map<string, Array<ScheduledTask>>();
    for (const task of listed.tasks) {
      if (!task.botId) continue;
      const group = triggersByBot.get(task.botId);
      if (group) group.push(task);
      else triggersByBot.set(task.botId, [task]);
    }

    const visibleBots: Array<ExtendedUltraBot> = [];
    for (const rawBot of listed.bots ?? []) {
      const bot = rawBot as ExtendedUltraBot;
      if (!assertVisibleForRead(provenance, bot)) continue;
      if (!options.includeDisabled && !bot.enabled) continue;
      if (options.projectId !== undefined && bot.projectId !== options.projectId) continue;
      visibleBots.push(bot);
    }

    const searchProfiles: ReadonlyMap<string, string> =
      visibleBots.length > 0 && Option.isSome(sqlClient)
        ? yield* readCurrentBotSearchProfiles(visibleBots, listed.tasks).pipe(
            Effect.provideService(SqlClient.SqlClient, sqlClient.value),
          )
        : new Map();

    const candidates: Array<BotDiscoveryIndexedCandidate> = [];
    for (const bot of visibleBots) {
      const botTriggers = (triggersByBot.get(bot.id) ?? []).filter((task) =>
        provenance.callingBot ? canManageTrigger(provenance.callingBot, task) : true,
      );
      const cloudMode = readBotCloudMode(bot);
      const searchProfile = searchProfiles.get(bot.id);
      candidates.push({
        candidate: {
          environmentId: scope.environmentId,
          environmentLabel: envLabel,
          botId: bot.id,
          name: bot.name,
          enabled: bot.enabled,
          projectId: bot.projectId,
          projectTitle: projectTitles.get(bot.projectId) ?? null,
          skills: readBotSkills(bot),
          ...(cloudMode === undefined ? {} : { cloudMode }),
          ...(bot.mcpTool === undefined ? {} : { mcpTool: bot.mcpTool }),
          triggerCount: botTriggers.length,
          triggers: botTriggers.map(toTriggerBrief),
        },
        ...(searchProfile === undefined ? {} : { searchProfile }),
      });
    }
    return candidates;
  });

  const fetchPeerEvaluations = Effect.fn("BotManagementService.fetchPeerEvaluations")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    provenance: CallerProvenance,
    options: {
      readonly query?: string | undefined;
      readonly projectId?: ProjectId | undefined;
      readonly includeDisabled: boolean;
    },
  ) {
    if (
      Option.isNone(peerForwarding) ||
      scope.linkedEnvironments === false ||
      scope.client?.linked === true ||
      isRestrictedBot(provenance) ||
      provenance.isSubagent ||
      fencingLinkOrigin(provenance.caller) !== undefined
    ) {
      return {
        evaluations: [] as ReadonlyArray<BotDiscoveryEvaluation>,
        skipped: [] as ReadonlyArray<BotSkippedEnvironmentSchema>,
      };
    }

    const linksResult = yield* peerForwarding.value.links(scope).pipe(
      Effect.timeoutOption(PEER_BOT_FIND_TIMEOUT),
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    if (linksResult === undefined || linksResult.links.length === 0) {
      return { evaluations: [], skipped: [] };
    }

    const skipped: Array<BotSkippedEnvironmentSchema> = [];
    const reachable = linksResult.links.filter((link) => {
      if (link.status === "reachable") return true;
      skipped.push({
        environmentId: link.environmentId,
        label: link.label,
        reason: link.lastError ? `${link.status}: ${link.lastError}` : link.status,
      });
      return false;
    });

    const trimmedQuery = options.query?.trim() ?? "";

    const remoteResults = yield* Effect.forEach(
      reachable,
      (link) =>
        Effect.gen(function* () {
          const matches: Array<BotDiscoveryMatch> = [];
          const possibleMatches: Array<BotDiscoveryPossibleMatch> = [];
          const otherBots: Array<BotDiscoveryCandidate> = [];
          let peerSource: BotDiscoveryEvaluation["source"] | undefined;
          let totalEvaluated = 0;
          let pageOffset = 0;
          for (let page = 0; page < 20; page += 1) {
            const result = yield* peerForwarding.value
              .call(scope, PeerBotFindTool, link.environmentId, {
                ...(trimmedQuery.length > 0 ? { query: trimmedQuery } : {}),
                includeLinked: false,
                includeDisabled: options.includeDisabled,
                ...(options.projectId === undefined ? {} : { projectId: options.projectId }),
                offset: pageOffset,
                limit: 200,
              })
              .pipe(Effect.timeout(PEER_BOT_FIND_TIMEOUT));
            peerSource = combinePeerPageSource(peerSource, result.source);
            totalEvaluated = Math.max(totalEvaluated, result.totalEvaluated);
            for (const match of result.matches) {
              matches.push({
                ...toPeerDiscoveryCandidate(match, link.label),
                ...(match.score === undefined ? {} : { score: match.score }),
                matchReason: match.matchReason,
              });
            }
            for (const possible of result.possibleMatches ?? []) {
              possibleMatches.push({
                ...toPeerDiscoveryCandidate(possible, link.label),
                score: possible.score,
              });
            }
            for (const other of result.otherBots ?? []) {
              otherBots.push(toPeerDiscoveryCandidate(other, link.label));
            }
            if (result.nextOffset === undefined || result.nextOffset <= pageOffset) break;
            pageOffset = result.nextOffset;
          }
          const evaluation: BotDiscoveryEvaluation = {
            source: peerSource ?? (trimmedQuery.length > 0 ? "fallback" : "catalog"),
            matches,
            possibleMatches,
            otherBots,
            totalEvaluated,
          };
          return { link, evaluation };
        }).pipe(
          Effect.catch((error) => {
            const reason =
              typeof error === "object" &&
              error !== null &&
              "message" in error &&
              typeof error.message === "string"
                ? error.message
                : "unavailable or does not support Bot discovery";
            skipped.push({
              environmentId: link.environmentId,
              label: link.label,
              reason,
            });
            return Effect.succeed({
              link,
              evaluation: undefined as BotDiscoveryEvaluation | undefined,
            });
          }),
        ),
      { concurrency: PEER_BOT_FIND_CONCURRENCY },
    );

    return {
      evaluations: remoteResults.flatMap((entry) =>
        entry.evaluation === undefined ? [] : [entry.evaluation],
      ),
      skipped,
    };
  });

  const buildBotDetails = Effect.fn("BotManagementService.buildBotDetails")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    provenance: CallerProvenance,
    bot: ExtendedUltraBot,
    tasks: ReadonlyArray<ScheduledTask>,
  ): Effect.fn.Return<BotDetailsSchema> {
    const [projectTitles, envLabel] = yield* Effect.all(
      [projectTitlesById(), localEnvironmentLabel(scope.environmentId)],
      { concurrency: "unbounded" },
    );
    const botTriggers = tasks.filter(
      (task) =>
        task.botId === bot.id &&
        (provenance.callingBot ? canManageTrigger(provenance.callingBot, task) : true),
    );
    const skills = readBotSkills(bot);
    const cloudMode = readBotCloudMode(bot);
    const notifications = readBotNotifications(bot);
    return {
      environmentId: scope.environmentId,
      environmentLabel: envLabel,
      botId: bot.id,
      name: bot.name,
      enabled: bot.enabled,
      projectId: bot.projectId,
      projectTitle: projectTitles.get(bot.projectId) ?? null,
      ...(skills.length > 0 ? { skills } : {}),
      ...(cloudMode === undefined ? {} : { cloudMode }),
      ...(notifications === undefined ? {} : { notifications }),
      ...(bot.mcpTool === undefined ? {} : { mcpTool: bot.mcpTool }),
      triggerCount: botTriggers.length,
      triggers: botTriggers.map(toTriggerInspect),
      instructions: bot.instructions,
      ...(bot.avatarDescription === undefined ? {} : { avatarDescription: bot.avatarDescription }),
      modelSelection: bot.modelSelection,
      fallbackModelSelection: bot.fallbackModelSelection ?? null,
      runtimeMode: bot.runtimeMode,
      interactionMode: bot.interactionMode,
      threadMode: bot.threadMode,
      autoSettle: botAutoSettle(bot),
      scheduling: bot.scheduling,
      limitMinutes: bot.limitMinutes,
      readinessWarnings: evaluateBotReadiness(bot, botTriggers),
      canManage: canManageBot(provenance, bot, botTriggers),
    };
  });

  const stableCreateBotId = Effect.fn("BotManagementService.stableCreateBotId")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    clientRequestId: string,
  ) {
    const callerIdentity = McpInvocationContext.stableRequestCallerIdentity(scope);
    const hash = yield* digest
      .digest(
        Digest.sha256,
        new TextEncoder().encode(`bot-create\n${callerIdentity}\n${clientRequestId}`),
      )
      .pipe(Effect.orDie);
    const hex = Hex.encode(hash).slice(0, 32);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  });

  const stableCreateTriggerCommandId = Effect.fn(
    "BotManagementService.stableCreateTriggerCommandId",
  )(function* (
    scope: McpInvocationContext.McpInvocationScope,
    botId: string,
    clientRequestId: string,
  ) {
    const callerIdentity = McpInvocationContext.stableRequestCallerIdentity(scope);
    const hash = yield* digest
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          `bot-trigger-create\n${callerIdentity}\n${encodeURIComponent(botId)}\n${clientRequestId}`,
        ),
      )
      .pipe(Effect.orDie);
    return CommandId.make(`command:mcp:bot-trigger:${Hex.encode(hash)}`);
  });

  const hasUnsettledSteerOrRestart = Effect.fn("BotManagementService.hasUnsettledSteerOrRestart")(
    function* (threadId: ThreadId, activeRunId: RunId) {
      if (Option.isNone(sqlClient)) return false;
      const sql = sqlClient.value;
      const rows = yield* sql<{ readonly present: number }>`
        SELECT 1 AS present
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND status IN ('pending', 'running')
          AND effect_type IN ('provider-turn.steer', 'provider-turn.restart')
          AND (
            effect_type = 'provider-turn.steer'
            OR json_extract(payload_json, '$.runId') = ${activeRunId}
          )
        LIMIT 1
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(unavailable));
      return rows.length > 0;
    },
  );

  const readLatestRestartStatus = Effect.fn("BotManagementService.readLatestRestartStatus")(
    function* (threadId: ThreadId, activeRunId: RunId) {
      if (Option.isNone(sqlClient)) return undefined;
      const sql = sqlClient.value;
      const rows = yield* sql<{ readonly status: SteerOutboxStatus }>`
        SELECT status
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')
          AND effect_type = 'provider-turn.restart'
          AND json_extract(payload_json, '$.runId') = ${activeRunId}
        ORDER BY rowid DESC
        LIMIT 1
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(unavailable));
      return rows[0]?.status;
    },
  );

  const readLatestSteerStatus = Effect.fn("BotManagementService.readLatestSteerStatus")(function* (
    threadId: ThreadId,
    messageId: MessageId,
  ) {
    if (Option.isNone(sqlClient)) return undefined;
    const sql = sqlClient.value;
    const rows = yield* sql<{ readonly status: SteerOutboxStatus }>`
      SELECT status
      FROM orchestration_v2_effect_outbox
      WHERE thread_id = ${threadId}
        AND status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')
        AND effect_type = 'provider-turn.steer'
        AND json_extract(payload_json, '$.messageId') = ${messageId}
      ORDER BY rowid DESC
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(unavailable));
    return rows[0]?.status;
  });

  const resolveOpenSettingsCandidate = Effect.fn(
    "BotManagementService.resolveOpenSettingsCandidate",
  )(function* (
    scope: McpInvocationContext.McpInvocationScope,
    provenance: CallerProvenance,
  ): Effect.fn.Return<ActiveUserNavigationCaller, OrchestratorMcpFailure> {
    if (scope.thread === undefined) {
      return yield* fail(
        "thread_credential_required",
        "Opening Bot settings requires an active user thread inside T3 Code, not an outside MCP client.",
      );
    }
    if (provenance.callingBot !== undefined) {
      return yield* fail(
        "capability_denied",
        "Autonomous Bots cannot open Bot settings in the UI.",
      );
    }
    if (provenance.isSubagent) {
      return yield* fail(
        "capability_denied",
        "Subagents and delegated children cannot open Bot settings in the UI.",
      );
    }
    yield* assertNotLinked(provenance.caller, "open Bot settings");

    const shell = provenance.caller.caller;
    if (shell === undefined || shell.deletedAt !== null) {
      return yield* fail("thread_not_found", "The calling thread was not found.");
    }
    if (shell.workflowRun !== undefined) {
      return yield* fail("capability_denied", "Workflow runs cannot open Bot settings in the UI.");
    }
    if (
      shell.archivedAt !== null ||
      shell.providerInstanceId !== scope.thread.providerInstanceId ||
      shell.activeRunId === null
    ) {
      return yield* fail(
        "parent_not_active",
        "Opening Bot settings requires an active user turn in an unarchived thread.",
      );
    }

    // Check unsettled outbox state before turn items so an in-flight steer settling between reads cannot confirm retroactively.
    const hasUnsettledOutbox = yield* hasUnsettledSteerOrRestart(shell.id, shell.activeRunId);
    const records = yield* threads
      .getThreadRecords(shell.id, ["runs", "turnItems"], {
        runIds: [shell.activeRunId],
        turnItemRunIds: [shell.activeRunId],
        turnItemTypes: ["user_message", "notification", "run_interrupt_request"],
      })
      .pipe(Effect.mapError(unavailable));
    const activeRun = records.runs.find((run) => run.id === shell.activeRunId);
    if (activeRun === undefined || !ACTIVE_UI_NAVIGATION_RUN_STATUSES.has(activeRun.status)) {
      return yield* fail(
        "parent_not_active",
        "Opening Bot settings requires an active user turn in this thread.",
      );
    }
    if (activeRun.delegatedCompletion !== undefined || activeRun.delegatedTaskId !== undefined) {
      return yield* fail(
        "capability_denied",
        "Opening Bot settings is not allowed during delegated or background wakes.",
      );
    }

    const runTurnItems = (records.turnItems ?? []).filter((item) => item.runId === activeRun.id);
    if (
      runTurnItems.some(
        (item) => item.type === "run_interrupt_request" && item.status === "completed",
      )
    ) {
      return yield* fail(
        "parent_not_active",
        "The active user turn was interrupted; skipped opening Bot settings.",
      );
    }

    if (hasUnsettledOutbox) {
      return yield* fail(
        "parent_not_active",
        "A mid-turn steer is still being delivered to the active turn; skipped opening Bot settings.",
      );
    }

    let latestRestartStatusLoaded = false;
    let latestRestartStatus: SteerOutboxStatus | undefined;
    const getLatestRestartStatus = () =>
      latestRestartStatusLoaded
        ? Effect.succeed(latestRestartStatus)
        : readLatestRestartStatus(shell.id, activeRun.id).pipe(
            Effect.tap((status) =>
              Effect.sync(() => {
                latestRestartStatus = status;
                latestRestartStatusLoaded = true;
              }),
            ),
          );

    if (activeRun.status === "starting") {
      const restartStatus = yield* getLatestRestartStatus();
      if (restartStatus !== undefined && restartStatus !== "succeeded") {
        return yield* fail(
          "parent_not_active",
          "A mid-turn steer is still being delivered to the active turn; skipped opening Bot settings.",
        );
      }
    }

    const relevantInputs: Array<RunInputCandidate> = [];
    for (const item of runTurnItems) {
      const candidate = classifyRunInputCandidate(item, activeRun);
      if (candidate !== "ignore" && candidate !== "unread") {
        relevantInputs.push(candidate);
      }
    }

    let resolvedMessageId = activeRun.userMessageId;
    if (relevantInputs.length > 0) {
      relevantInputs.sort(
        (left, right) =>
          left.item.ordinal - right.item.ordinal || left.item.id.localeCompare(right.item.id),
      );
      const latestOrdinal = relevantInputs.at(-1)!.item.ordinal;
      const latestCandidates = relevantInputs.filter(
        (candidate) => candidate.item.ordinal === latestOrdinal,
      );

      for (const candidate of latestCandidates) {
        if (candidate.kind === "requires_restart_confirmation") {
          const restartStatus = yield* getLatestRestartStatus();
          if (restartStatus !== "succeeded") {
            return yield* fail(
              "parent_not_active",
              "A mid-turn steer has not confirmed provider delivery yet; skipped opening Bot settings.",
            );
          }
        } else if (candidate.kind === "requires_steer_confirmation") {
          const steerStatus =
            candidate.messageId === null
              ? undefined
              : yield* readLatestSteerStatus(shell.id, candidate.messageId);
          if (steerStatus !== "succeeded") {
            return yield* fail(
              "parent_not_active",
              "A mid-turn steer has not confirmed provider delivery yet; skipped opening Bot settings.",
            );
          }
        }
      }

      if (latestCandidates.some((candidate) => candidate.item.type !== "user_message")) {
        return yield* fail(
          "capability_denied",
          "Opening Bot settings is only allowed during a turn or steer initiated directly by the user in T3 Code.",
        );
      }

      const latestInput = latestCandidates.at(-1)!.item;
      if (latestInput.type !== "user_message") {
        return yield* fail(
          "capability_denied",
          "Opening Bot settings is only allowed during a turn or steer initiated directly by the user in T3 Code.",
        );
      }
      resolvedMessageId = latestInput.messageId;
    }

    return { threadId: shell.id, runId: activeRun.id, messageId: resolvedMessageId };
  });

  const verifyOpenSettingsMessage = Effect.fn("BotManagementService.verifyOpenSettingsMessage")(
    function* (caller: ActiveUserNavigationCaller): Effect.fn.Return<void, OrchestratorMcpFailure> {
      const messages = yield* threads
        .getMessagesById(caller.threadId, [caller.messageId])
        .pipe(Effect.mapError(unavailable));
      const userMessage = messages.get(caller.messageId);
      if (
        userMessage === undefined ||
        (userMessage.runId !== null && userMessage.runId !== caller.runId) ||
        !isDirectUserInitiatedMessage(userMessage)
      ) {
        return yield* fail(
          "capability_denied",
          "Opening Bot settings is only allowed during a turn or steer initiated directly by the user in T3 Code.",
        );
      }
    },
  );

  const resolveOpenSettingsCaller = Effect.fn("BotManagementService.resolveOpenSettingsCaller")(
    function* (
      scope: McpInvocationContext.McpInvocationScope,
      provenance: CallerProvenance,
    ): Effect.fn.Return<ActiveUserNavigationCaller, OrchestratorMcpFailure> {
      const candidate = yield* resolveOpenSettingsCandidate(scope, provenance);
      yield* verifyOpenSettingsMessage(candidate);
      return candidate;
    },
  );

  const isSameOpenSettingsCaller = (
    left: ActiveUserNavigationCaller,
    right: ActiveUserNavigationCaller,
  ): boolean =>
    left.threadId === right.threadId &&
    left.runId === right.runId &&
    left.messageId === right.messageId;

  const dispatchOpenSettings = Effect.fn("BotManagementService.dispatchOpenSettings")(function* (
    caller: ActiveUserNavigationCaller,
    target: {
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly botId: string;
      readonly botName: string;
    },
  ): Effect.fn.Return<BotManageResult> {
    const { delivered } = Option.isSome(threadViewers)
      ? yield* threadViewers.value.requestBotSettingsNavigation(caller.threadId, {
          messageId: caller.messageId,
          environmentId: target.environmentId,
          botId: target.botId,
        })
      : { delivered: 0 };

    return {
      environmentId: target.environmentId,
      environmentLabel: target.environmentLabel,
      botId: target.botId,
      navigation:
        delivered > 0
          ? {
              status: "requested",
              botName: target.botName,
              deliveredClients: delivered,
              message: `Requested opening settings for Bot "${target.botName}" (${target.botId}) on ${target.environmentLabel} (${target.environmentId}) in the active T3 Code client for this thread. No Bot settings were changed or run. Navigation happens only if the originating client still has this thread focused; if it did not open, open Bots -> "${target.botName}" on ${target.environmentLabel}.`,
            }
          : {
              status: "no_active_client",
              botName: target.botName,
              deliveredClients: 0,
              message: `Verified Bot "${target.botName}" (${target.botId}) on ${target.environmentLabel} (${target.environmentId}), but no active client supporting Bot settings navigation is currently viewing this thread from the requesting session. No UI change occurred and no Bot settings were modified or run. Open Bots -> "${target.botName}" on ${target.environmentLabel}.`,
            },
    };
  });

  const finalizeOpenSettings = Effect.fn("BotManagementService.finalizeOpenSettings")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    expected: ActiveUserNavigationCaller,
    target: {
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly botId: string;
      readonly botName: string;
    },
  ): Effect.fn.Return<BotManageResult, OrchestratorMcpFailure> {
    // Revalidate the caller and its message outside ThreadCommandExecutor so async message
    // lookups never hold the per-thread command lock or deadlock against concurrent dispatches.
    const preLockProvenance = yield* resolveProvenance(scope);
    const preLockCandidate = yield* resolveOpenSettingsCandidate(scope, preLockProvenance);
    if (!isSameOpenSettingsCaller(preLockCandidate, expected)) {
      return yield* fail(
        "parent_not_active",
        "The requesting user turn or message is no longer active; skipped opening Bot settings.",
      );
    }
    yield* verifyOpenSettingsMessage(expected);

    // Serialize the final authoritative thread/run/outbox decision and synchronous live
    // notification with Orchestrator's per-thread command lock so no steer committed during
    // the message lookup or concurrently with dispatch can be bypassed.
    return yield* threadCommands.withLock(
      expected.threadId,
      Effect.gen(function* () {
        const lockedProvenance = yield* resolveProvenance(scope);
        const lockedCandidate = yield* resolveOpenSettingsCandidate(scope, lockedProvenance);
        if (!isSameOpenSettingsCaller(lockedCandidate, expected)) {
          return yield* fail(
            "parent_not_active",
            "The requesting user turn or message is no longer active; skipped opening Bot settings.",
          );
        }
        return yield* dispatchOpenSettings(expected, target);
      }),
    );
  });

  /**
   * Enforces origin-side Bot, subagent, and fenced-link restrictions before
   * `McpToolAccess.routed` forwards a call to a remote linked environment.
   */
  const preflightRemote: BotManagementService["Service"]["preflightRemote"] = Effect.fn(
    "BotManagementService.preflightRemote",
  )(function* (scope, kind, input) {
    const provenance = yield* resolveProvenance(scope);
    if (provenance.isSubagent) {
      return yield* fail(
        "capability_denied",
        `Subagents and delegated children cannot ${kind === "find" ? "search" : "manage"} Bots on linked environments.`,
      );
    }
    yield* assertNotLinked(
      provenance.caller,
      kind === "find" ? "search Bots on linked environments" : "manage Bots on linked environments",
    );
    if (isRestrictedBot(provenance)) {
      return yield* fail(
        "capability_denied",
        `This Bot cannot ${kind === "find" ? "search" : "manage"} Bots on linked environments. ${BOT_MANAGEMENT_REQUIREMENT}`,
      );
    }
    if (kind === "manage" && input?.action === "open_settings") {
      if (!input.botId) {
        return yield* fail(
          "invalid_request",
          "action:'open_settings' requires exact `environmentId` and `botId` from `t3_bots_find`.",
        );
      }
      const openSettingsCaller = yield* resolveOpenSettingsCaller(scope, provenance);
      return { openSettingsCaller };
    }
    return {};
  });

  const completeForwardedManage: BotManagementService["Service"]["completeForwardedManage"] =
    Effect.fn("BotManagementService.completeForwardedManage")(
      function* (scope, input, targetEnvironmentId, result, preflight) {
        if (input.action !== "open_settings") return result;
        const originalCaller = preflight?.openSettingsCaller;
        if (originalCaller === undefined) {
          return yield* fail(
            "parent_not_active",
            "Missing originating user turn identity for forwarded Bot settings request.",
          );
        }
        const botName = result.navigation?.botName;
        if (
          !input.botId ||
          result.environmentId !== targetEnvironmentId ||
          result.botId !== input.botId ||
          !botName
        ) {
          return yield* fail(
            "orchestration_error",
            "Linked environment returned an invalid Bot settings target response.",
          );
        }
        return yield* finalizeOpenSettings(scope, originalCaller, {
          environmentId: targetEnvironmentId,
          environmentLabel: result.environmentLabel,
          botId: result.botId,
          botName,
        });
      },
    );

  const find: BotManagementService["Service"]["find"] = Effect.fn("BotManagementService.find")(
    function* (scope, input) {
      const provenance = yield* resolveProvenance(scope);
      const pinnedLocal = yield* McpToolAccess.LocalEnvironmentPinned;
      const includeDisabled = input.includeDisabled ?? true;
      const includeLinked = pinnedLocal ? false : (input.includeLinked ?? true);

      const evaluateLocal = Effect.gen(function* () {
        const localCandidates = yield* buildLocalCandidates(scope, provenance, {
          projectId: input.projectId,
          includeDisabled,
        });
        let evalEffect = evaluateBotDiscovery({
          query: input.query,
          candidates: localCandidates,
        }).pipe(Effect.provideService(HostProcess.Environment, hostEnv));
        if (Option.isSome(serverConfig)) {
          evalEffect = evalEffect.pipe(
            Effect.provideService(ServerConfig.ServerConfig, serverConfig.value),
          );
        }
        if (Option.isSome(fileSystem)) {
          evalEffect = evalEffect.pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem.value),
          );
        }
        if (Option.isSome(pathService)) {
          evalEffect = evalEffect.pipe(Effect.provideService(Path.Path, pathService.value));
        }
        if (Option.isSome(httpClient)) {
          evalEffect = evalEffect.pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient.value),
          );
        }
        return yield* evalEffect;
      });

      const [localEvaluation, remote] = yield* Effect.all(
        [
          evaluateLocal,
          includeLinked
            ? fetchPeerEvaluations(scope, provenance, {
                query: input.query,
                projectId: input.projectId,
                includeDisabled,
              })
            : Effect.succeed({
                evaluations: [] as ReadonlyArray<BotDiscoveryEvaluation>,
                skipped: [] as ReadonlyArray<BotSkippedEnvironmentSchema>,
              }),
        ],
        { concurrency: "unbounded" },
      );

      const discovery = mergeBotDiscoveryEvaluations({
        query: input.query,
        evaluations: [localEvaluation, ...remote.evaluations],
        offset: input.offset,
        limit: input.limit,
      });

      return {
        source: discovery.source,
        matches: discovery.matches.map((match) => ({
          ...toBotSummary(match),
          ...(match.score === undefined ? {} : { score: match.score }),
          matchReason: match.matchReason,
        })),
        ...(discovery.possibleMatches === undefined
          ? {}
          : {
              possibleMatches: discovery.possibleMatches.map((candidate) => ({
                ...toBotSummary(candidate),
                score: candidate.score,
              })),
            }),
        ...(discovery.otherBots === undefined
          ? {}
          : { otherBots: discovery.otherBots.map(toBotSummary) }),
        totalMatches: discovery.totalMatches,
        totalEvaluated: discovery.totalEvaluated,
        ...(discovery.nextOffset === undefined ? {} : { nextOffset: discovery.nextOffset }),
        truncated: discovery.truncated,
        ...(remote.skipped.length > 0 ? { skippedEnvironments: remote.skipped } : {}),
        ...(discovery.note === undefined ? {} : { note: discovery.note }),
      };
    },
  );

  const manage: BotManagementService["Service"]["manage"] = Effect.fn(
    "BotManagementService.manage",
  )(function* (scope, input) {
    const provenance = yield* resolveProvenance(scope);
    const envLabel = yield* localEnvironmentLabel(scope.environmentId);

    switch (input.action) {
      case "inspect": {
        if (!input.botId) {
          return yield* fail("invalid_request", "action:'inspect' requires `botId`.");
        }
        const listed = yield* listTasksAndBots();
        const bot = (listed.bots ?? []).find((candidate) => candidate.id === input.botId) as
          | ExtendedUltraBot
          | undefined;
        if (bot === undefined || !assertVisibleForRead(provenance, bot)) {
          return yield* fail("invalid_request", `Bot "${input.botId}" was not found.`);
        }
        if (provenance.isSubagent && !withinLimits(provenance.caller.limits, bot)) {
          return yield* fail(
            "capability_denied",
            `Subagents cannot inspect Bots whose modes exceed their own limits.`,
          );
        }
        return {
          environmentId: scope.environmentId,
          environmentLabel: envLabel,
          botId: bot.id,
          bot: yield* buildBotDetails(scope, provenance, bot, listed.tasks),
          features: readBotFeatures(listed),
        };
      }

      case "open_settings": {
        if (!input.botId) {
          return yield* fail(
            "invalid_request",
            "action:'open_settings' requires exact `environmentId` and `botId` from `t3_bots_find`.",
          );
        }
        // Forwarded calls from a linked host validate the target here without activating peer UI.
        if (scope.client?.linked === true && scope.thread === undefined) {
          const listed = yield* listTasksAndBots();
          const bot = (listed.bots ?? []).find((candidate) => candidate.id === input.botId);
          if (bot === undefined || !assertVisibleForRead(provenance, bot)) {
            return yield* fail("invalid_request", `Bot "${input.botId}" was not found.`);
          }
          return {
            environmentId: scope.environmentId,
            environmentLabel: envLabel,
            botId: bot.id,
            navigation: {
              status: "target_validated",
              botName: bot.name,
              deliveredClients: 0,
              message: `Validated target Bot "${bot.name}" (${bot.id}) on ${envLabel} (${scope.environmentId}) for requesting host navigation; did not activate peer UI.`,
            },
          };
        }

        const caller = yield* resolveOpenSettingsCaller(scope, provenance);
        const pinnedLocal = yield* McpToolAccess.LocalEnvironmentPinned;
        if (!pinnedLocal && input.environmentId === undefined) {
          return yield* fail(
            "invalid_request",
            "action:'open_settings' requires exact `environmentId` and `botId` from `t3_bots_find`.",
          );
        }
        if (input.environmentId !== undefined && input.environmentId !== scope.environmentId) {
          return yield* fail(
            "invalid_request",
            `Bot settings target "${input.environmentId}" does not match local environment "${scope.environmentId}".`,
          );
        }
        const listed = yield* listTasksAndBots();
        const bot = (listed.bots ?? []).find((candidate) => candidate.id === input.botId);
        if (bot === undefined || !assertVisibleForRead(provenance, bot)) {
          return yield* fail("invalid_request", `Bot "${input.botId}" was not found.`);
        }
        return yield* finalizeOpenSettings(scope, caller, {
          environmentId: scope.environmentId,
          environmentLabel: envLabel,
          botId: bot.id,
          botName: bot.name,
        });
      }

      case "history": {
        if (!input.botId) {
          return yield* fail("invalid_request", "action:'history' requires `botId`.");
        }
        const listed = yield* listTasksAndBots();
        const bot = (listed.bots ?? []).find((candidate) => candidate.id === input.botId);
        if (bot === undefined || !assertVisibleForRead(provenance, bot)) {
          return yield* fail("invalid_request", `Bot "${input.botId}" was not found.`);
        }
        if (provenance.isSubagent && !withinLimits(provenance.caller.limits, bot)) {
          return yield* fail(
            "capability_denied",
            "Subagents cannot read run history for Bots above their own limits.",
          );
        }
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 20;
        const result = yield* scheduledTasks
          .botCommand({ type: "history", id: bot.id, offset })
          .pipe(
            Effect.mapError((error) =>
              fail("orchestration_error", `Could not read Bot history: ${error.message}`),
            ),
          );
        const page = result.runs.slice(0, limit);
        let hasMore = result.runs.length > limit;
        if (!hasMore && limit === 50 && result.runs.length === 50) {
          const nextPage = yield* scheduledTasks
            .botCommand({ type: "history", id: bot.id, offset: offset + 50 })
            .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
          hasMore = nextPage.runs.length > 0;
        }
        return {
          environmentId: scope.environmentId,
          environmentLabel: envLabel,
          botId: bot.id,
          offset,
          hasMore,
          runs: page.map((run) => ({
            ...run,
            link: McpInvocationContext.threadLinkFor(scope, run.threadId, `◇ ${bot.name}`),
          })),
        };
      }

      case "create": {
        yield* assertCanMutateBots(provenance, "create Bots");
        const instructions = input.instructions;
        if (!instructions) {
          return yield* fail("invalid_request", "action:'create' requires `instructions`.");
        }
        const targetBotId =
          input.botId ??
          (input.clientRequestId !== undefined
            ? yield* stableCreateBotId(scope, input.clientRequestId)
            : yield* random.uuidV4());

        return yield* withLock(
          `bot:${targetBotId}`,
          Effect.gen(function* () {
            const listed = yield* listTasksAndBots();
            const features = readBotFeatures(listed);
            const existing = (listed.bots ?? []).find(
              (candidate) => candidate.id === targetBotId,
            ) as ExtendedUltraBot | undefined;
            if (existing !== undefined) {
              if (input.botId === undefined && input.clientRequestId !== undefined) {
                return {
                  environmentId: scope.environmentId,
                  environmentLabel: envLabel,
                  botId: existing.id,
                  bot: yield* buildBotDetails(scope, provenance, existing, listed.tasks),
                  features,
                };
              }
              return yield* fail(
                "invalid_request",
                `Bot "${targetBotId}" already exists on this environment. Refusing to overwrite; use action:'update' to edit it or choose a different botId.`,
              );
            }

            const projectId = yield* createProjectId(provenance.caller, input.projectId);
            const project = yield* requireExistingProject(projectId);
            const modelSelection =
              input.modelSelection ??
              provenance.caller.caller?.modelSelection ??
              (yield* projectDefaultModelSelection(project));
            yield* validateModelSelection(
              provenance.caller,
              modelSelection,
              undefined,
              input.modelSelection === undefined,
            );
            if (input.fallbackModelSelection) {
              yield* validateModelSelection(provenance.caller, input.fallbackModelSelection);
            }

            const requestedRuntime = input.runtimeMode ?? "approval-required";
            const runtimeMode = yield* resolveRuntimeMode(
              provenance.caller.limits.runtimeMode,
              requestedRuntime,
            );
            const interactionMode = yield* resolveInteractionMode(
              provenance.caller.limits.interactionMode,
              input.interactionMode ?? provenance.caller.limits.interactionMode,
            );
            const policyDenial = managedRuntimeModeDenial(
              serverSettings.managedPolicy,
              runtimeMode,
            );
            if (policyDenial !== undefined) {
              return yield* fail("capability_denied", policyDenial);
            }

            const scheduling = input.scheduling ?? "disabled";
            if (
              scheduling === "all" &&
              (provenance.caller.limits.runtimeMode !== "full-access" ||
                provenance.caller.limits.interactionMode !== "default")
            ) {
              return yield* fail(
                "capability_denied",
                "Only a full-access/default caller can create a Bot with scheduling:'all'.",
              );
            }

            const normalizedSkills =
              input.skills === undefined ? [] : normalizeSkillList(input.skills);
            if (input.skills !== undefined && normalizedSkills.length > 0 && !features.skills) {
              return yield* fail(
                "invalid_request",
                "This environment does not support explicit Bot skills yet.",
              );
            }
            const nextCloudMode = input.cloudMode ?? undefined;
            if (nextCloudMode !== undefined && !features.cloud) {
              return yield* fail(
                "invalid_request",
                "Cloud execution for Bots is not configured on this environment. Omit cloudMode for a local Bot, or configure cloud on this host first.",
              );
            }

            const existingNames = new Set(
              (listed.bots ?? []).map((candidate) => candidate.name.toLowerCase()),
            );
            const name = deriveBotName(input.name, existingNames);

            const nextBot: ExtendedUltraBot = {
              id: targetBotId,
              name,
              description: "",
              avatarDescription: input.avatarDescription,
              instructions,
              enabled: input.enabled ?? true,
              projectId,
              modelSelection,
              ...(input.fallbackModelSelection
                ? { fallbackModelSelection: input.fallbackModelSelection }
                : {}),
              runtimeMode,
              interactionMode,
              threadMode: input.threadMode ?? "new_thread",
              ...(input.autoSettle === undefined ? {} : { autoSettle: input.autoSettle }),
              scheduling,
              limitMinutes:
                input.limitMinutes === undefined ? DEFAULT_BOT_LIMIT_MINUTES : input.limitMinutes,
              ...(normalizedSkills.length > 0 ? { skills: normalizedSkills } : {}),
              ...(nextCloudMode === undefined ? {} : { cloudMode: nextCloudMode }),
              ...(input.notifications === undefined || input.notifications === null
                ? {}
                : { notifications: input.notifications }),
              ...(input.mcpTool === undefined ? {} : { mcpTool: input.mcpTool }),
            };

            const createOutcome = yield* scheduledTasksInternal
              .botCommand(
                { type: "save", create: true, bot: nextBot },
                { grant: callerGrant(provenance) },
              )
              .pipe(
                Effect.as("created" as const),
                Effect.catch((error) => {
                  if (
                    input.botId === undefined &&
                    input.clientRequestId !== undefined &&
                    error.message.toLowerCase().includes("already exists")
                  ) {
                    return Effect.succeed("already_exists" as const);
                  }
                  return Effect.fail(
                    mapScheduledTaskError("invalid_request", "Could not create Bot", error),
                  );
                }),
              );

            const refreshed = yield* listTasksAndBots();
            const found = (refreshed.bots ?? []).find(
              (candidate) => candidate.id === targetBotId,
            ) as ExtendedUltraBot | undefined;
            if (createOutcome === "already_exists" && found === undefined) {
              return yield* fail(
                "invalid_request",
                `Bot "${targetBotId}" already existed during concurrent creation and is no longer present.`,
              );
            }
            const saved = found ?? nextBot;
            return {
              environmentId: scope.environmentId,
              environmentLabel: envLabel,
              botId: saved.id,
              bot: yield* buildBotDetails(scope, provenance, saved, refreshed.tasks),
              features: readBotFeatures(refreshed),
            };
          }),
        );
      }

      case "update": {
        yield* assertCanMutateBots(provenance, "edit Bots");
        if (!input.botId) {
          return yield* fail("invalid_request", "action:'update' requires `botId`.");
        }
        const targetBotId = input.botId;
        return yield* withLock(
          `bot:${targetBotId}`,
          Effect.gen(function* () {
            const listed = yield* listTasksAndBots();
            const features = readBotFeatures(listed);
            const existing = (listed.bots ?? []).find(
              (candidate) => candidate.id === targetBotId,
            ) as ExtendedUltraBot | undefined;
            if (existing === undefined) {
              return yield* fail("invalid_request", `Bot "${targetBotId}" was not found.`);
            }
            const botTriggers = listed.tasks.filter((task) => task.botId === existing.id);
            yield* assertBotWithinCallerLimits(provenance, existing, botTriggers);

            const nextProjectId = input.projectId ?? existing.projectId;
            if (input.projectId !== undefined && input.projectId !== existing.projectId) {
              yield* requireExistingProject(nextProjectId);
            }

            const nextModelSelection = input.modelSelection ?? existing.modelSelection;
            if (input.modelSelection !== undefined) {
              yield* validateModelSelection(
                provenance.caller,
                nextModelSelection,
                existing.modelSelection,
              );
            } else if (input.enabled === true) {
              yield* refuseBanned(nextModelSelection);
            }
            const nextFallback =
              input.fallbackModelSelection === undefined
                ? existing.fallbackModelSelection
                : input.fallbackModelSelection;
            if (input.fallbackModelSelection) {
              yield* validateModelSelection(
                provenance.caller,
                input.fallbackModelSelection,
                existing.fallbackModelSelection ?? undefined,
              );
            } else if (input.enabled === true && nextFallback) {
              yield* refuseBanned(nextFallback);
            }

            const nextRuntimeMode = yield* resolveRuntimeMode(
              provenance.caller.limits.runtimeMode,
              input.runtimeMode ?? existing.runtimeMode,
            );
            const nextInteractionMode = yield* resolveInteractionMode(
              provenance.caller.limits.interactionMode,
              input.interactionMode ?? existing.interactionMode,
            );
            const policyDenial = managedRuntimeModeDenial(
              serverSettings.managedPolicy,
              nextRuntimeMode,
            );
            if (policyDenial !== undefined) {
              return yield* fail("capability_denied", policyDenial);
            }

            const nextScheduling = input.scheduling ?? existing.scheduling;
            if (
              input.scheduling === "all" &&
              existing.scheduling !== "all" &&
              (provenance.caller.limits.runtimeMode !== "full-access" ||
                provenance.caller.limits.interactionMode !== "default")
            ) {
              return yield* fail(
                "capability_denied",
                "Only a full-access/default caller can set a Bot's scheduling to 'all'.",
              );
            }

            const existingSkills = readBotSkills(existing);
            const nextSkills =
              input.skills === undefined ? existingSkills : normalizeSkillList(input.skills);
            if (input.skills !== undefined && nextSkills.length > 0 && !features.skills) {
              return yield* fail(
                "invalid_request",
                "This environment does not support explicit Bot skills yet.",
              );
            }

            const existingCloudMode = readBotCloudMode(existing);
            const nextCloudMode =
              input.cloudMode === undefined
                ? existingCloudMode
                : input.cloudMode === null
                  ? undefined
                  : input.cloudMode;
            if (input.cloudMode !== undefined && input.cloudMode !== null && !features.cloud) {
              return yield* fail(
                "invalid_request",
                "Cloud execution for Bots is not configured on this environment.",
              );
            }

            const existingNotifications = readBotNotifications(existing);
            const nextNotifications =
              input.notifications === undefined
                ? existingNotifications
                : input.notifications === null
                  ? undefined
                  : input.notifications;

            const merged: ExtendedUltraBot = {
              id: existing.id,
              name: input.name ?? existing.name,
              description: existing.description,
              avatarDescription: input.avatarDescription ?? existing.avatarDescription,
              instructions: input.instructions ?? existing.instructions,
              enabled: input.enabled ?? existing.enabled,
              projectId: nextProjectId,
              modelSelection: nextModelSelection,
              ...(nextFallback ? { fallbackModelSelection: nextFallback } : {}),
              runtimeMode: nextRuntimeMode,
              interactionMode: nextInteractionMode,
              threadMode: input.threadMode ?? existing.threadMode,
              ...(input.autoSettle !== undefined
                ? { autoSettle: input.autoSettle }
                : existing.autoSettle !== undefined
                  ? { autoSettle: existing.autoSettle }
                  : {}),
              scheduling: nextScheduling,
              limitMinutes:
                input.limitMinutes === undefined ? existing.limitMinutes : input.limitMinutes,
              ...(nextSkills.length > 0 ? { skills: nextSkills } : {}),
              ...(nextCloudMode === undefined ? {} : { cloudMode: nextCloudMode }),
              ...(nextNotifications === undefined ? {} : { notifications: nextNotifications }),
              ...((input.mcpTool ?? existing.mcpTool) === undefined
                ? {}
                : { mcpTool: input.mcpTool ?? existing.mcpTool }),
            };

            const patchFields = new Set<BotSavePatchField>();
            if (input.name !== undefined) patchFields.add("name");
            if (input.avatarDescription !== undefined) patchFields.add("avatarDescription");
            if (input.instructions !== undefined) patchFields.add("instructions");
            if (input.enabled !== undefined) patchFields.add("enabled");
            if (input.projectId !== undefined) patchFields.add("projectId");
            if (input.modelSelection !== undefined) patchFields.add("modelSelection");
            if (input.fallbackModelSelection !== undefined)
              patchFields.add("fallbackModelSelection");
            if (input.runtimeMode !== undefined) patchFields.add("runtimeMode");
            if (input.interactionMode !== undefined) patchFields.add("interactionMode");
            if (input.threadMode !== undefined) patchFields.add("threadMode");
            if (input.autoSettle !== undefined) patchFields.add("autoSettle");
            if (input.scheduling !== undefined) patchFields.add("scheduling");
            if (input.limitMinutes !== undefined) patchFields.add("limitMinutes");
            if (input.skills !== undefined) patchFields.add("skills");
            if (input.cloudMode !== undefined) patchFields.add("cloudMode");
            if (input.notifications !== undefined) patchFields.add("notifications");
            if (input.mcpTool !== undefined) patchFields.add("mcpTool");

            yield* scheduledTasksInternal
              .botCommand(
                { type: "save", create: false, bot: merged },
                {
                  grant: callerGrant(provenance, { preserveEnabled: input.enabled === undefined }),
                  patchFields,
                },
              )
              .pipe(
                Effect.mapError((error) =>
                  mapScheduledTaskError("invalid_request", "Could not update Bot", error),
                ),
              );

            const refreshed = yield* listTasksAndBots();
            const saved =
              ((refreshed.bots ?? []).find((candidate) => candidate.id === targetBotId) as
                | ExtendedUltraBot
                | undefined) ?? merged;
            return {
              environmentId: scope.environmentId,
              environmentLabel: envLabel,
              botId: saved.id,
              bot: yield* buildBotDetails(scope, provenance, saved, refreshed.tasks),
              features: readBotFeatures(refreshed),
            };
          }),
        );
      }

      case "set_enabled": {
        yield* assertCanMutateBots(provenance, "enable or disable Bots");
        if (!input.botId || input.enabled === undefined) {
          return yield* fail(
            "invalid_request",
            "action:'set_enabled' requires `botId` and `enabled`.",
          );
        }
        const targetBotId = input.botId;
        const targetEnabled = input.enabled;
        return yield* withLock(
          `bot:${targetBotId}`,
          Effect.gen(function* () {
            const listed = yield* listTasksAndBots();
            const existing = (listed.bots ?? []).find(
              (candidate) => candidate.id === targetBotId,
            ) as ExtendedUltraBot | undefined;
            if (existing === undefined) {
              return yield* fail("invalid_request", `Bot "${targetBotId}" was not found.`);
            }
            const botTriggers = listed.tasks.filter((task) => task.botId === existing.id);
            yield* assertBotWithinCallerLimits(provenance, existing, botTriggers);
            if (targetEnabled) {
              yield* refuseBannedBot(existing);
              const policyDenial = managedRuntimeModeDenial(
                serverSettings.managedPolicy,
                existing.runtimeMode,
              );
              if (policyDenial !== undefined) {
                return yield* fail("capability_denied", policyDenial);
              }
            }
            yield* scheduledTasksInternal
              .botCommand(
                { type: "setEnabled", id: existing.id, enabled: targetEnabled },
                { grant: callerGrant(provenance) },
              )
              .pipe(
                Effect.mapError((error) =>
                  mapScheduledTaskError("invalid_request", "Could not change Bot state", error),
                ),
              );
            const refreshed = yield* listTasksAndBots();
            const saved = ((refreshed.bots ?? []).find(
              (candidate) => candidate.id === targetBotId,
            ) as ExtendedUltraBot | undefined) ?? { ...existing, enabled: targetEnabled };
            return {
              environmentId: scope.environmentId,
              environmentLabel: envLabel,
              botId: saved.id,
              bot: yield* buildBotDetails(scope, provenance, saved, refreshed.tasks),
              features: readBotFeatures(refreshed),
            };
          }),
        );
      }

      case "delete": {
        yield* assertCanMutateBots(provenance, "delete Bots");
        if (!input.botId) {
          return yield* fail("invalid_request", "action:'delete' requires `botId`.");
        }
        const targetBotId = input.botId;
        return yield* withLock(
          `bot:${targetBotId}`,
          Effect.gen(function* () {
            const listed = yield* listTasksAndBots();
            const existing = (listed.bots ?? []).find((candidate) => candidate.id === targetBotId);
            if (existing === undefined) {
              return yield* fail("invalid_request", `Bot "${targetBotId}" was not found.`);
            }
            const botTriggers = listed.tasks.filter((task) => task.botId === existing.id);
            yield* assertBotWithinCallerLimits(provenance, existing, botTriggers);
            yield* scheduledTasksInternal
              .botCommand({ type: "delete", id: existing.id }, { grant: callerGrant(provenance) })
              .pipe(
                Effect.mapError((error) =>
                  mapScheduledTaskError("orchestration_error", "Could not delete Bot", error),
                ),
              );
            return {
              environmentId: scope.environmentId,
              environmentLabel: envLabel,
              botId: existing.id,
              deleted: true,
            };
          }),
        );
      }

      case "run": {
        yield* assertCanMutateBots(provenance, "run Bots");
        if (!input.botId) {
          return yield* fail("invalid_request", "action:'run' requires `botId`.");
        }
        const targetBotId = input.botId;
        return yield* withLock(
          `bot:${targetBotId}`,
          Effect.gen(function* () {
            const listed = yield* listTasksAndBots();
            const bot = (listed.bots ?? []).find((candidate) => candidate.id === targetBotId);
            if (bot === undefined) {
              return yield* fail("invalid_request", `Bot "${targetBotId}" was not found.`);
            }
            if (!bot.enabled) {
              return yield* fail(
                "invalid_request",
                `Bot "${bot.name}" is paused. Enable it first with action:'set_enabled' if the user wants to run it.`,
              );
            }
            const botTriggers = listed.tasks.filter((task) => task.botId === bot.id);
            yield* assertBotWithinCallerLimits(provenance, bot, botTriggers);
            yield* refuseBanned(bot.modelSelection);
            const policyDenial = managedRuntimeModeDenial(
              serverSettings.managedPolicy,
              bot.runtimeMode,
            );
            if (policyDenial !== undefined) {
              return yield* fail("capability_denied", policyDenial);
            }
            const result = yield* scheduledTasksInternal
              .botCommand(
                {
                  type: "run",
                  id: bot.id,
                  assignment: input.assignment?.trim() ?? "",
                },
                { grant: runGrant(provenance) },
              )
              .pipe(
                Effect.mapError((error) =>
                  mapScheduledTaskError("orchestration_error", "Could not run Bot", error),
                ),
              );
            if (result.threadId === undefined) {
              return yield* fail("orchestration_error", "Bot run did not return a thread id.");
            }
            return {
              environmentId: scope.environmentId,
              environmentLabel: envLabel,
              botId: bot.id,
              threadId: result.threadId,
              link: McpInvocationContext.threadLinkFor(scope, result.threadId, `◇ ${bot.name}`),
            };
          }),
        );
      }

      case "upsert_trigger": {
        if (provenance.isSubagent) {
          return yield* fail(
            "capability_denied",
            "Subagents and delegated children cannot create or edit Bot triggers.",
          );
        }
        yield* assertNotLinked(provenance.caller, "manage Bot triggers");
        if (!input.botId) {
          return yield* fail("invalid_request", "action:'upsert_trigger' requires `botId`.");
        }
        const targetBotId = input.botId;
        const createCommandId =
          input.taskId === undefined && input.clientRequestId !== undefined
            ? yield* stableCreateTriggerCommandId(scope, targetBotId, input.clientRequestId)
            : undefined;
        const deterministicTaskId =
          createCommandId === undefined
            ? undefined
            : ScheduledTaskService.scheduledTaskIdForCommand(createCommandId);
        const lockTaskId = input.taskId ?? deterministicTaskId;

        return yield* withBotAndTaskLock(
          targetBotId,
          lockTaskId,
          Effect.gen(function* () {
            const listed = yield* listTasksAndBots();
            const bot = (listed.bots ?? []).find((candidate) => candidate.id === targetBotId);
            if (bot === undefined) {
              return yield* fail("invalid_request", `Bot "${targetBotId}" was not found.`);
            }
            const botTriggers = listed.tasks.filter((task) => task.botId === bot.id);
            yield* assertBotWithinCallerLimits(provenance, bot, botTriggers);

            if (provenance.callingBot !== undefined) {
              if (provenance.callingBot.scheduling === "self") {
                if (provenance.callingBot.id !== bot.id) {
                  return yield* fail(
                    "capability_denied",
                    "This Bot can only manage its own triggers.",
                  );
                }
                if (input.schedule?.type === "webhook") {
                  return yield* fail(
                    "capability_denied",
                    "Only personal time schedules are allowed for this Bot.",
                  );
                }
              }
            }

            const isExplicitCreate = input.taskId === undefined || input.create === true;
            const lookupTaskId = input.taskId ?? deterministicTaskId;
            const existingTask =
              lookupTaskId === undefined
                ? null
                : yield* scheduledTasks
                    .find(lookupTaskId)
                    .pipe(
                      Effect.mapError((error) =>
                        fail("orchestration_error", `Could not inspect trigger: ${error.message}`),
                      ),
                    );

            if (isExplicitCreate) {
              if (existingTask !== null) {
                if (input.taskId !== undefined) {
                  return yield* fail(
                    "invalid_request",
                    `Trigger "${input.taskId}" already exists on this environment. Refusing to overwrite or take over an existing task.`,
                  );
                }
                // Deterministic clientRequestId replay: never overwrite user modifications or exceed authority.
                yield* verifyTriggerReplayAuthority(provenance, bot, existingTask);
                return {
                  environmentId: scope.environmentId,
                  environmentLabel: envLabel,
                  botId: bot.id,
                  trigger: toTriggerInspect(existingTask),
                };
              }
              if (!input.schedule) {
                return yield* fail("invalid_request", "Creating a trigger requires `schedule`.");
              }
              if (input.enabled !== false) yield* refuseBannedBot(bot);
              const title = input.triggerTitle ?? bot.name;
              const upsertInput: ScheduledTaskUpsertInput = {
                ...(input.taskId === undefined ? {} : { id: input.taskId }),
                ...(createCommandId === undefined ? {} : { commandId: createCommandId }),
                botId: bot.id,
                title,
                prompt: input.triggerPrompt ?? "",
                enabled: input.enabled ?? true,
                schedule: input.schedule,
                projectId: bot.projectId,
                threadId: null,
                threadMode: bot.threadMode,
                workspaceStrategy: { type: "root" },
                modelSelection: bot.modelSelection,
                runtimeMode: bot.runtimeMode,
                interactionMode: bot.interactionMode,
                createdBy: "agent",
                creationSource: "mcp",
              };
              const createOptions: ScheduledTaskUpsertOptions = {
                requireAbsent: true,
                grant: callerGrant(provenance),
                expectedBotId: bot.id,
                ...(provenance.callingBot ? { callingBotId: provenance.callingBot.id } : {}),
              };
              const createdOutcome = yield* scheduledTasksInternal
                .upsert(upsertInput, provenance.callingBot?.id, createOptions)
                .pipe(
                  Effect.map((result) => ({ status: "created" as const, task: result.task })),
                  Effect.catch((error) => {
                    if (
                      input.taskId === undefined &&
                      deterministicTaskId !== undefined &&
                      error.message.toLowerCase().includes("already exists")
                    ) {
                      return Effect.succeed({ status: "already_exists" as const });
                    }
                    return Effect.fail(
                      mapScheduledTaskError("invalid_request", "Could not create trigger", error),
                    );
                  }),
                );
              if (createdOutcome.status === "already_exists") {
                const [refreshed, racedTask] = yield* Effect.all([
                  listTasksAndBots(),
                  scheduledTasks
                    .find(deterministicTaskId!)
                    .pipe(
                      Effect.mapError((error) =>
                        fail("orchestration_error", `Could not inspect trigger: ${error.message}`),
                      ),
                    ),
                ]);
                const liveBot = (refreshed.bots ?? []).find(
                  (candidate) => candidate.id === targetBotId,
                );
                if (liveBot === undefined || racedTask === null) {
                  return yield* fail(
                    "invalid_request",
                    `Trigger "${deterministicTaskId}" already existed during concurrent creation and could not be verified.`,
                  );
                }
                const liveBotTriggers = refreshed.tasks.filter((t) => t.botId === liveBot.id);
                yield* assertBotWithinCallerLimits(provenance, liveBot, liveBotTriggers);
                yield* verifyTriggerReplayAuthority(provenance, liveBot, racedTask);
                return {
                  environmentId: scope.environmentId,
                  environmentLabel: envLabel,
                  botId: liveBot.id,
                  trigger: toTriggerInspect(racedTask),
                };
              }
              const { task } = createdOutcome;
              return {
                environmentId: scope.environmentId,
                environmentLabel: envLabel,
                botId: bot.id,
                trigger: toTriggerInspect(task),
                ...(task.schedule.type === "webhook"
                  ? { webhookUrl: task.webhook?.url ?? null }
                  : {}),
              };
            }

            if (existingTask === null) {
              return yield* fail(
                "invalid_request",
                `Trigger "${input.taskId}" was not found on Bot "${bot.id}". Pass create:true to create a trigger with an explicit stable taskId.`,
              );
            }
            if (existingTask.botId !== bot.id) {
              return yield* fail(
                "invalid_request",
                `Task "${existingTask.id}" does not belong to Bot "${bot.id}"; refusing to modify or take over another task.`,
              );
            }
            if (
              provenance.callingBot !== undefined &&
              !canManageTrigger(provenance.callingBot, existingTask)
            ) {
              return yield* fail(
                "capability_denied",
                "Bot scheduling permission denied for this trigger.",
              );
            }

            if (input.enabled === true) yield* refuseBannedBot(bot);
            const nextSchedule = input.schedule ?? existingTask.schedule;

            const upsertInput: ScheduledTaskUpsertInput = {
              id: existingTask.id,
              requireExisting: true,
              botId: bot.id,
              title: input.triggerTitle ?? existingTask.title,
              prompt: input.triggerPrompt ?? existingTask.prompt,
              enabled: input.enabled ?? existingTask.enabled,
              schedule: nextSchedule,
              projectId: bot.projectId,
              threadId: existingTask.threadId,
              threadMode: bot.threadMode,
              workspaceStrategy: existingTask.workspaceStrategy,
              modelSelection: bot.modelSelection,
              runtimeMode: bot.runtimeMode,
              interactionMode: bot.interactionMode,
              createdBy: existingTask.createdBy,
              creationSource: existingTask.creationSource,
            };
            const updateOptions: ScheduledTaskUpsertOptions = {
              grant: callerGrant(provenance),
              expectedBotId: bot.id,
              preserveTitle: input.triggerTitle === undefined,
              preservePrompt: input.triggerPrompt === undefined,
              preserveEnabled: input.enabled === undefined,
              preserveSchedule: input.schedule === undefined,
              ...(provenance.callingBot ? { callingBotId: provenance.callingBot.id } : {}),
            };
            const { task } = yield* scheduledTasksInternal
              .upsert(upsertInput, provenance.callingBot?.id, updateOptions)
              .pipe(
                Effect.mapError((error) =>
                  mapScheduledTaskError("invalid_request", "Could not update trigger", error),
                ),
              );
            return {
              environmentId: scope.environmentId,
              environmentLabel: envLabel,
              botId: bot.id,
              trigger: toTriggerInspect(task),
            };
          }),
        );
      }

      case "delete_trigger": {
        if (provenance.isSubagent) {
          return yield* fail(
            "capability_denied",
            "Subagents and delegated children cannot delete Bot triggers.",
          );
        }
        yield* assertNotLinked(provenance.caller, "delete Bot triggers");
        if (!input.botId || !input.taskId) {
          return yield* fail(
            "invalid_request",
            "action:'delete_trigger' requires `botId` and `taskId`.",
          );
        }
        const targetBotId = input.botId;
        const targetTaskId = input.taskId;
        return yield* withBotAndTaskLock(
          targetBotId,
          targetTaskId,
          Effect.gen(function* () {
            const listed = yield* listTasksAndBots();
            const bot = (listed.bots ?? []).find((candidate) => candidate.id === targetBotId);
            if (bot === undefined) {
              return yield* fail("invalid_request", `Bot "${targetBotId}" was not found.`);
            }
            const existingTask = listed.tasks.find((task) => task.id === targetTaskId);
            if (existingTask === undefined) {
              return yield* fail(
                "invalid_request",
                `Trigger "${targetTaskId}" was not found on Bot "${bot.id}".`,
              );
            }
            if (existingTask.botId !== bot.id) {
              return yield* fail(
                "invalid_request",
                `Task "${targetTaskId}" does not belong to Bot "${bot.id}".`,
              );
            }
            yield* assertBotWithinCallerLimits(provenance, bot, [existingTask]);
            if (
              provenance.callingBot !== undefined &&
              !canManageTrigger(provenance.callingBot, existingTask)
            ) {
              return yield* fail(
                "capability_denied",
                "Bot scheduling permission denied for this trigger.",
              );
            }
            const deleteOptions: ScheduledTaskDeleteOptions = {
              expectedBotId: bot.id,
              grant: callerGrant(provenance),
              ...(provenance.callingBot ? { callingBotId: provenance.callingBot.id } : {}),
            };
            yield* scheduledTasksInternal
              .delete({ id: existingTask.id }, deleteOptions)
              .pipe(
                Effect.mapError((error) =>
                  mapScheduledTaskError("orchestration_error", "Could not delete trigger", error),
                ),
              );
            return {
              environmentId: scope.environmentId,
              environmentLabel: envLabel,
              botId: bot.id,
              taskId: existingTask.id,
              deleted: true,
            };
          }),
        );
      }
    }
  });

  const invokeExposed: BotManagementService["Service"]["invokeExposed"] = Effect.fn(
    "BotManagementService.invokeExposed",
  )(function* (scope, input) {
    const provenance = yield* resolveProvenance(scope);
    yield* assertLiveCaller(provenance.caller);
    yield* assertCanMutateBots(provenance, "run Bots");
    const listed = yield* listTasksAndBots();
    const bot = (listed.bots ?? []).find((candidate) => candidate.id === input.botId);
    if (bot === undefined || !bot.enabled || bot.mcpTool?.enabled !== true) {
      return yield* fail("invalid_request", "This Bot is no longer available as a tool.");
    }
    if (provenance.callingBot?.id === bot.id) {
      return yield* fail("capability_denied", "A Bot cannot invoke itself as a tool.");
    }
    yield* assertBotWithinCallerLimits(
      provenance,
      bot,
      listed.tasks.filter((task) => task.botId === bot.id),
    );
    yield* refuseBanned(bot.modelSelection);
    const context = input.context?.trim();
    const assignment = context ? `${input.task.trim()}\n\nContext:\n${context}` : input.task.trim();
    const result = yield* scheduledTasksInternal
      .botCommand(
        { type: "run", id: bot.id, assignment },
        {
          grant: runGrant(provenance),
          invoker: { threadId: scope.thread.threadId },
          requireMcpExposed: { expectedBotId: bot.id, expectedToolName: input.toolName },
          ...(provenance.caller.caller ? { invokerTitle: provenance.caller.caller.title } : {}),
        },
      )
      .pipe(
        Effect.mapError((error) =>
          mapScheduledTaskError("orchestration_error", "Could not run Bot", error),
        ),
      );
    if (result.receipt === undefined) {
      return yield* fail("orchestration_error", "The Bot run did not start.");
    }
    const { threadId, runId } = result.receipt;
    return {
      status: "running",
      botId: bot.id,
      botName: bot.name,
      threadId,
      runId,
      link: McpInvocationContext.threadLinkFor(scope, threadId, `◇ ${bot.name}`),
      next: `The Bot is working in its own thread. Its final answer arrives here as a new message when it finishes; don't poll. If nothing arrives for a long time, read the Bot's thread with t3_thread_read (threadId ${threadId}).`,
    };
  });

  return BotManagementService.of({
    preflightRemote,
    completeForwardedManage,
    find,
    manage,
    invokeExposed,
  });
});

export const layer = Layer.effect(BotManagementService, make).pipe(
  // Layers memoize by reference, so this shares Orchestrator's per-thread command lock.
  Layer.provide(ThreadCommandExecutor.layer),
);
