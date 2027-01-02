import {
  BOT_CONFIG_PATCH_VERSION,
  BotConfigPatchApplied,
  BotConfigPatchRejection,
  type BotConfigLinkChange,
  type BotConfigPatchResult,
  type BotMutationResult,
  type BotMutationStep,
  CommandId,
  ForwardCompatibleArray,
  MessageId,
  type UltraBotClearableField,
  UltraBotFieldLink,
  type UltraBotLinkableField,
  type ProviderInteractionMode,
  type RuntimeMode,
  ScheduledTaskError,
  UltraBot,
  botAutoSettle,
  botMcpToolCatalog,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type BotCommand,
  type BotResult,
  type BotRun,
  type ScheduledTask,
  ThreadId,
  linkOriginIsFenced,
  type ModelSelection,
  RunId,
  botThreadTitle,
  botThreadTopic,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { isAutoSelection } from "@t3tools/shared/autoProvider";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Hex from "effect/encoding/Hex";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as RcMap from "effect/RcMap";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { keepWorkingReviewSequence } from "../orchestration-v2/EventSink.ts";
import { botFinishPrompt, botFinishHeadline } from "../bots/BotFinish.ts";
import { makeCompactionSql } from "../orchestration-v2/compactionSql.ts";
import { ThreadLaunchService } from "../orchestration-v2/ThreadLaunchService.ts";
import {
  ACTIVE_RUN_STATUSES,
  ThreadManagementService,
} from "../orchestration-v2/ThreadManagementService.ts";
import { ManagedPolicy } from "../policy/ManagedPolicy.ts";
import {
  directMessageContext,
  formatBotWakeText,
  isAvatarRequest,
} from "../bots/BotConversation.ts";
import {
  type BotRefusalReason,
  type BotRunOrigin,
  type BotTelemetryIdentity,
  assignedBotOutcome,
  botRunOccurrence,
  changedBotFields,
  makeBotTelemetry,
} from "../bots/BotTelemetry.ts";
import { BotRunModel, makeBotModelChooser } from "../bots/BotModelSelection.ts";
import {
  nextBotAvatar,
  preserveAvatarFields,
  type ServerAvatarChange,
  releasedAvatarAssets,
  withoutAvatarFields,
} from "../bots/BotAvatars.ts";
import {
  type BotMutationRequest,
  BotMutationStop,
  findMutationReceipt,
  isBotMutationStop,
  readBotRevision,
  recordMutationReceipt,
  stepBotId,
} from "./botMutations.ts";
import * as UltraBotCloud from "./UltraBotCloud.ts";

const error = (message: string) => new ScheduledTaskError({ message });

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(UltraBot));
const isTaskError = Schema.is(ScheduledTaskError);
const encodeBot = Schema.encodeEffect(Schema.fromJsonString(UltraBot));
const encodeRunModel = Schema.encodeEffect(Schema.fromJsonString(BotRunModel));
const decodeRunModel = Schema.decodeUnknownEffect(Schema.fromJsonString(BotRunModel));
const encodeModel = Schema.encodeEffect(Schema.fromJsonString(UltraBot.fields.modelSelection));
const decodeFieldLinks = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ForwardCompatibleArray(UltraBotFieldLink)),
);
const encodeReceipt = Schema.encodeEffect(Schema.fromJsonString(BotConfigPatchApplied));
const decodeReceipt = Schema.decodeUnknownEffect(Schema.fromJsonString(BotConfigPatchApplied));
/** Long enough to cover a client that retries after a reconnect or restart. */
const PATCH_RECEIPT_RETENTION_DAYS = 30;
const PATCH_RECEIPT_PRUNE_LIMIT = 100;
const wrap = (cause: unknown) =>
  isTaskError(cause)
    ? cause
    : new ScheduledTaskError({ message: "Could not process Bot request.", cause });

/** A Bot keeps the model it was tested on, so one made from an Auto thread keeps only the model. */
const ownModel = ({ auto: _, ...selection }: ModelSelection): ModelSelection => selection;

function normalizeBot(bot: UltraBot): UltraBot {
  const named = {
    ...bot,
    modelSelection: ownModel(bot.modelSelection),
    ...(bot.fallbackModelSelection
      ? { fallbackModelSelection: ownModel(bot.fallbackModelSelection) }
      : {}),
  };
  if (bot.skills === undefined) return named;
  const uniqueSkills = [...new Set(bot.skills.map((skill) => skill.trim()).filter(Boolean))];
  return { ...named, skills: uniqueSkills };
}

const refuseAuto = (bot: UltraBot) =>
  isAutoSelection(bot.modelSelection) ||
  (bot.fallbackModelSelection && isAutoSelection(bot.fallbackModelSelection))
    ? error("Bots can't use Auto. Choose a model for this Bot.")
    : Effect.void;

/** Stores no fallback as an absent field, so clearing one restores the Bot's earlier definition. */
function withFallbackModel(
  { fallbackModelSelection: _, ...bot }: UltraBot,
  fallback: UltraBot["fallbackModelSelection"],
): UltraBot {
  return fallback ? { ...bot, fallbackModelSelection: fallback } : bot;
}

function applyBotPatch(
  live: UltraBot,
  incoming: UltraBot,
  patchFields: ReadonlySet<BotSavePatchField> | undefined,
  preserveEnabled: boolean,
): UltraBot {
  if (patchFields === undefined) {
    // An older client's full save omits `mcpTool`; newer ones send `{ enabled: false }` to stop.
    const withTool =
      incoming.mcpTool === undefined && live.mcpTool !== undefined
        ? { ...incoming, mcpTool: live.mcpTool }
        : incoming;
    return preserveAvatarFields(live, {
      ...withFallbackModel(
        withTool,
        incoming.fallbackModelSelection === undefined
          ? live.fallbackModelSelection
          : incoming.fallbackModelSelection,
      ),
      ...(incoming.avatarDescription === undefined && live.avatarDescription !== undefined
        ? { avatarDescription: live.avatarDescription }
        : {}),
      ...(preserveEnabled ? { enabled: live.enabled } : {}),
    });
  }
  const has = (field: BotSavePatchField) => patchFields.has(field);
  const nextSkills = has("skills") ? incoming.skills : live.skills;
  const nextCloudMode = has("cloudMode") ? incoming.cloudMode : live.cloudMode;
  const nextNotifications = has("notifications") ? incoming.notifications : live.notifications;
  const nextAutoSettle = has("autoSettle") ? incoming.autoSettle : live.autoSettle;
  const nextMcpTool = has("mcpTool") ? incoming.mcpTool : live.mcpTool;
  const nextFallback = has("fallbackModelSelection")
    ? incoming.fallbackModelSelection
    : live.fallbackModelSelection;
  return normalizeBot({
    id: live.id,
    ...(live.avatar ? { avatar: live.avatar } : {}),
    ...(live.previousAvatar ? { previousAvatar: live.previousAvatar } : {}),
    ...(live.avatarDraft ? { avatarDraft: live.avatarDraft } : {}),
    avatarDescription: has("avatarDescription")
      ? incoming.avatarDescription
      : live.avatarDescription,
    name: has("name") ? incoming.name : live.name,
    description: has("description") ? incoming.description : live.description,
    instructions: has("instructions") ? incoming.instructions : live.instructions,
    enabled: has("enabled") && !preserveEnabled ? incoming.enabled : live.enabled,
    projectId: has("projectId") ? incoming.projectId : live.projectId,
    modelSelection: has("modelSelection") ? incoming.modelSelection : live.modelSelection,
    ...(nextFallback ? { fallbackModelSelection: nextFallback } : {}),
    runtimeMode: has("runtimeMode") ? incoming.runtimeMode : live.runtimeMode,
    interactionMode: has("interactionMode") ? incoming.interactionMode : live.interactionMode,
    threadMode: has("threadMode") ? incoming.threadMode : live.threadMode,
    ...(nextAutoSettle === undefined ? {} : { autoSettle: nextAutoSettle }),
    scheduling: has("scheduling") ? incoming.scheduling : live.scheduling,
    limitMinutes: has("limitMinutes") ? incoming.limitMinutes : live.limitMinutes,
    ...(nextSkills === undefined ? {} : { skills: nextSkills }),
    ...(nextCloudMode === undefined ? {} : { cloudMode: nextCloudMode }),
    ...(nextNotifications === undefined ? {} : { notifications: nextNotifications }),
    ...(nextMcpTool === undefined ? {} : { mcpTool: nextMcpTool }),
  });
}

/** A patch the destination refuses. Raised inside the transaction, so nothing it wrote is kept. */
export class BotPatchRejected extends Schema.TaggedError<BotPatchRejected>()("BotPatchRejected", {
  reason: BotConfigPatchRejection,
  message: Schema.String,
  field: Schema.optional(Schema.String),
}) {}

const isPatchRejected = Schema.is(BotPatchRejected);

/** Refusals from the save path carry no cause; a failure with one is unexpected, not a refusal. */
const deny = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catchIf(
      (cause: E): cause is E & ScheduledTaskError =>
        isTaskError(cause) && cause.cause === undefined,
      (refusal) =>
        Effect.fail(new BotPatchRejected({ reason: "denied", message: refusal.message })),
    ),
  );

export interface BotConfigPatchRequest {
  readonly operationId: string;
  readonly botId: string;
  readonly expectedRevision: number;
  /** Digest of the client's request: a retried operation id must repeat it exactly. */
  readonly requestDigest: string;
  readonly clear: ReadonlyArray<UltraBotClearableField>;
  readonly links: ReadonlyArray<BotConfigLinkChange>;
  readonly grant?: BotCallerGrant;
}

/** Explicit sets after destination checks. Pause and cloud state are never patched. */
export type BotPatchSet = Partial<Omit<UltraBot, "id" | "enabled" | "cloudMode">>;

/** Resolves the explicit sets against the live Bot, under its lock, at the expected revision. */
export type BotPatchResolver = (live: UltraBot) => Effect.Effect<BotPatchSet, BotPatchRejected>;

function withCleared(bot: UltraBot, clear: ReadonlySet<UltraBotClearableField>): UltraBot {
  const { autoSettle, skills, notifications, mcpTool, ...rest } = bot;
  return {
    ...rest,
    limitMinutes: clear.has("limitMinutes") ? null : bot.limitMinutes,
    ...(clear.has("autoSettle") || autoSettle === undefined ? {} : { autoSettle }),
    ...(clear.has("skills") || skills === undefined ? {} : { skills }),
    ...(clear.has("notifications") || notifications === undefined ? {} : { notifications }),
    ...(clear.has("mcpTool") || mcpTool === undefined ? {} : { mcpTool }),
  };
}

export interface BotCallerGrant {
  readonly maxRuntimeMode: RuntimeMode;
  readonly maxInteractionMode: ProviderInteractionMode;
  /** True only for full-access/default callers (or Bots that hold scheduling:'all'). */
  readonly allowElevatedScheduling?: boolean;
  /** For `run`: reject if the Bot is disabled when the execution lock is acquired. */
  readonly requireEnabled?: boolean;
  /** For `run`: refuses a primary this caller may not start, and withholds such a fallback. */
  readonly mayNotStart?: (selection: ModelSelection) => Effect.Effect<boolean>;
  /**
   * For `save` (`create: false`): preserve the live persisted `enabled` flag instead of
   * overwriting it with a stale snapshot when the caller omitted `enabled`.
   */
  readonly preserveEnabled?: boolean;
}

export type BotSavePatchField = Exclude<
  keyof UltraBot,
  "id" | "avatar" | "avatarDraft" | "previousAvatar"
>;

export interface BotCommandOptions {
  readonly grant?: BotCallerGrant;
  /**
   * For `save` (`create: false`): only the listed fields are applied from `input.bot`;
   * omitted fields are retained from the live persisted Bot inside the write lock and
   * SQL transaction. When omitted, `save` performs a full replacement (Settings save).
   */
  readonly patchFields?: ReadonlySet<BotSavePatchField>;
  /** For `run`: an agent's MCP tool call. Server-only, never on the wire; needs `grant`. */
  readonly invoker?: BotMcpInvocation["invoker"];
  readonly requireMcpExposed?: BotMcpInvocation["requireMcpExposed"];
  readonly invokerTitle?: string;
  /** For `avatar`: ids adopted for this change. Only `BotAvatarService` sends avatar commands. */
  readonly avatarAssets?: ReadonlySet<string>;
  readonly expectedAvatarDraft?: UltraBot["avatarDraft"];
  /** Replaces `input.change` with a change only this host may make. */
  readonly avatarChange?: ServerAvatarChange;
  /** For `message`: the authenticated session that sent it, which scopes its `requestId`. */
  readonly sender?: string;
  /** For `run`: names the run's message, so the host can tell which request the run is for. */
  readonly runKey?: string;
}

/** A run requested by an agent through the Bot's MCP tool. */
export interface BotMcpInvocation {
  readonly invoker: { readonly threadId: ThreadId };
  /** Checked again under the Bot's lock, so a rename or unexpose in between refuses the call. */
  readonly requireMcpExposed: { readonly expectedBotId: string; readonly expectedToolName: string };
  readonly invokerTitle?: string;
}

export type BotCommandResult = BotResult & {
  readonly receipt?: BotWakeReceipt;
  /** Avatar files no longer referenced after an `avatar` command commits. */
  readonly releasedAvatarAssets?: ReadonlyArray<string>;
};

export interface BotWakeReceipt {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly messageId: MessageId;
}

/** How many MCP Bot runs one thread may wait on at once. */
const MAX_PENDING_BOT_MCP_RUNS = 3;
/** A row whose message never reached the Bot thread is given up after this long. */
const ORPHANED_MCP_RUN_GRACE_MS = 60_000;
const MAX_MCP_RESULT_CHARS = 8_000;
const hasActivePullRequestWatch = (shell: OrchestrationV2ThreadShell) =>
  shell.pullRequests?.some(
    (link) => link.source !== "stack-dismissed" && link.watch !== undefined,
  ) === true;

const TERMINAL_RUN_STATUSES = ["completed", "failed", "cancelled", "interrupted", "rolled_back"];

export interface ScheduledTaskUpsertOptions {
  /** Atomically fail inside the SQLite write transaction if a task row already exists. */
  readonly requireAbsent?: boolean;
  /** Revalidate target Bot (and existing task, if any) against caller grant before writing. */
  readonly grant?: BotCallerGrant;
  /** Require the existing task (on update) to still belong to this Bot. */
  readonly expectedBotId?: string;
  /** When invoked by an autonomous Bot, enforce `canManageTrigger` on the live task/Bot. */
  readonly callingBotId?: string;
  /** For updates where caller omitted `title`, preserve the live persisted `title`. */
  readonly preserveTitle?: boolean;
  /** For updates where caller omitted `prompt`, preserve the live persisted `prompt`. */
  readonly preservePrompt?: boolean;
  /** For updates where caller omitted `enabled`, preserve the persisted `enabled` flag. */
  readonly preserveEnabled?: boolean;
  /** For updates where caller omitted `schedule`, preserve the live persisted schedule and webhook credentials. */
  readonly preserveSchedule?: boolean;
}

export interface ScheduledTaskDeleteOptions {
  readonly expectedBotId?: string;
  readonly grant?: BotCallerGrant;
  readonly callingBotId?: string;
}

const RUNTIME_MODE_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

const INTERACTION_MODE_RANK: Record<ProviderInteractionMode, number> = {
  plan: 0,
  default: 1,
};

export function botGrantDenial(
  bot: Pick<UltraBot, "name" | "enabled" | "runtimeMode" | "interactionMode" | "scheduling">,
  grant: BotCallerGrant,
  options: { readonly checkEnabled?: boolean } = {},
): string | undefined {
  if (options.checkEnabled && grant.requireEnabled && !bot.enabled) {
    return "Bot is paused.";
  }
  if (bot.scheduling === "all" && grant.allowElevatedScheduling !== true) {
    return `Bot "${bot.name}" holds scheduling:'all', which requires a full-access/default caller.`;
  }
  if (RUNTIME_MODE_RANK[bot.runtimeMode] > RUNTIME_MODE_RANK[grant.maxRuntimeMode]) {
    return `Bot "${bot.name}" runs in runtime mode ${bot.runtimeMode}, above caller limit ${grant.maxRuntimeMode}.`;
  }
  if (
    INTERACTION_MODE_RANK[bot.interactionMode] > INTERACTION_MODE_RANK[grant.maxInteractionMode]
  ) {
    return `Bot "${bot.name}" runs in interaction mode ${bot.interactionMode}, above caller limit ${grant.maxInteractionMode}.`;
  }
  return undefined;
}

export function taskGrantDenial(
  task: Pick<ScheduledTask, "title" | "runtimeMode" | "interactionMode">,
  grant: BotCallerGrant,
): string | undefined {
  if (RUNTIME_MODE_RANK[task.runtimeMode] > RUNTIME_MODE_RANK[grant.maxRuntimeMode]) {
    return `Trigger "${task.title}" runs in runtime mode ${task.runtimeMode}, above caller limit ${grant.maxRuntimeMode}.`;
  }
  if (
    INTERACTION_MODE_RANK[task.interactionMode] > INTERACTION_MODE_RANK[grant.maxInteractionMode]
  ) {
    return `Trigger "${task.title}" runs in interaction mode ${task.interactionMode}, above caller limit ${grant.maxInteractionMode}.`;
  }
  return undefined;
}

export const canManageTrigger = (bot: UltraBot, task: ScheduledTask) =>
  bot.scheduling === "all" ||
  (bot.scheduling === "self" &&
    task.creatorBotId === bot.id &&
    task.botId === bot.id &&
    task.schedule.type !== "webhook");

export const makeBots = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const launch = yield* ThreadLaunchService;
  const threads = yield* ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const policy = yield* ManagedPolicy;
  const models = yield* makeBotModelChooser;

  /**
   * Scopes a composer's request id to the session, Bot and source thread that sent it, so a reused
   * id can never answer with another sender's or another source's message.
   */
  const botMessageRequestKey = (
    sender: string,
    { id, requestId, source }: Extract<BotCommand, { type: "message" }>,
  ) =>
    digest
      .digest(
        Digest.sha256,
        new TextEncoder().encode(
          JSON.stringify([
            sender,
            id,
            requestId,
            source?.environmentId ?? null,
            source?.id ?? null,
          ]),
        ),
      )
      .pipe(
        Effect.map((hash) => Hex.encode(hash).slice(0, 32)),
        Effect.orDie,
      );
  const cloud = yield* UltraBotCloud.UltraBotCloud;
  const cloudConfigured = cloud !== null;
  const telemetry = yield* makeBotTelemetry;
  const { checkAssignments } = telemetry;
  // The root owns the budget. Once dispatched, the continuation is the run to protect and settle.
  const botRunHead = sql`
    LEFT JOIN orchestration_v2_projection_messages m ON b.run_id='' AND m.message_id=b.message_id AND m.thread_id=b.thread_id
    JOIN orchestration_v2_projection_runs root ON root.run_id=COALESCE(NULLIF(b.run_id,''),m.run_id) AND root.thread_id=b.thread_id
    LEFT JOIN orchestration_v2_projection_messages f ON f.message_id='bot-finish:'||b.message_id AND f.thread_id=b.thread_id
    JOIN orchestration_v2_projection_runs r ON r.run_id=COALESCE(f.run_id,root.run_id) AND r.thread_id=b.thread_id`;
  const checkingPending = sql`b.invoker_status='pending' AND (${checkAssignments} OR f.run_id IS NOT NULL)`;
  const locks = yield* RcMap.make({ lookup: (_id: string) => Semaphore.make(1) });
  const serialized = <A, E>(id: string, work: Effect.Effect<A, E>) =>
    RcMap.get(locks, id).pipe(
      Effect.flatMap((lock) => lock.withPermits(1)(work)),
      Effect.scoped,
    );
  const withBotLock = <A, E, R>(id: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    RcMap.get(locks, id).pipe(
      Effect.flatMap((lock) => lock.withPermits(1)(work)),
      Effect.scoped,
    );
  const assertGrant = Effect.fn("UltraBots.assertGrant")(function* (
    bot: UltraBot,
    grant: BotCallerGrant,
    options: { readonly checkEnabled?: boolean; readonly checkTriggers?: boolean } = {},
  ) {
    const botDenial = botGrantDenial(
      bot,
      grant,
      options.checkEnabled === undefined ? {} : { checkEnabled: options.checkEnabled },
    );
    if (botDenial !== undefined) return yield* error(botDenial);
    if (options.checkTriggers !== false) {
      const triggers = yield* sql<{
        title: string;
        runtime_mode: RuntimeMode;
        interaction_mode: ProviderInteractionMode;
      }>`SELECT title, runtime_mode, interaction_mode FROM scheduled_tasks WHERE bot_id=${bot.id}`;
      for (const row of triggers) {
        const triggerDenial = taskGrantDenial(
          {
            title: row.title,
            runtimeMode: row.runtime_mode,
            interactionMode: row.interaction_mode,
          },
          grant,
        );
        if (triggerDenial !== undefined) return yield* error(triggerDenial);
      }
    }
  });
  /** Definitions and identities from one statement, so no revision pairs with another definition. */
  const catalog = Effect.fn("UltraBots.catalog")(function* () {
    const rows = yield* sql<{
      definition: string;
      botId: string;
      logicalBotId: string | null;
      revision: number | null;
      fieldLinks: string | null;
    }>`
      SELECT b.definition, b.id AS botId, i.logical_bot_id AS logicalBotId, i.revision,
        (SELECT json_group_array(json_object('field', l.field, 'linkGroupId', l.link_group_id))
          FROM ultra_bot_field_links l WHERE l.bot_id = b.id) AS fieldLinks
      FROM ultra_bots b LEFT JOIN ultra_bot_identities i ON i.bot_id = b.id ORDER BY b.id`;
    const identities = [];
    for (const { botId, logicalBotId, revision, fieldLinks } of rows) {
      if (logicalBotId === null || revision === null) continue;
      const links = fieldLinks === null ? [] : yield* decodeFieldLinks(fieldLinks);
      identities.push({
        botId,
        logicalBotId,
        revision,
        ...(links.length > 0 ? { fieldLinks: links } : {}),
      });
    }
    return {
      bots: yield* Effect.forEach(rows, (row) => decode(row.definition)),
      identities,
    };
  });
  const list = Effect.fn("UltraBots.list")(function* () {
    const rows = yield* sql<{ definition: string }>`SELECT definition FROM ultra_bots ORDER BY id`;
    return yield* Effect.forEach(rows, (row) => decode(row.definition));
  });
  const load = Effect.fn("UltraBots.load")(function* (id: string) {
    const [row] = yield* sql<{
      definition: string;
      thread_id: ThreadId | null;
      logical_bot_id: string | null;
      revision: number | null;
    }>`SELECT b.definition, b.thread_id, i.logical_bot_id, i.revision
      FROM ultra_bots b LEFT JOIN ultra_bot_identities i ON i.bot_id = b.id WHERE b.id=${id}`;
    if (!row) return yield* error("Bot no longer exists.");
    const identity: BotTelemetryIdentity = {
      logicalBotId: row.logical_bot_id ?? id,
      configRevision: row.revision,
    };
    return { bot: yield* decode(row.definition), threadId: row.thread_id, identity };
  }, Effect.mapError(wrap));

  const authority = Effect.fn("UltraBots.authority")(function* (
    threadId: ThreadId,
    task?: ScheduledTask,
  ) {
    const visited = new Set<ThreadId>();
    while (!visited.has(threadId)) {
      visited.add(threadId);
      const [row] = yield* sql<{
        bot_id: string;
      }>`SELECT bot_id FROM ultra_bot_runs WHERE thread_id=${threadId} ORDER BY requested_at DESC LIMIT 1`;
      if (row) {
        const { bot } = yield* load(row.bot_id);
        if (bot.scheduling === "disabled" || (task && !canManageTrigger(bot, task)))
          return yield* error("Bot scheduling permission denied.");
        return bot;
      }
      const shell = yield* threads.getThreadShell(threadId);
      if (
        !shell ||
        (shell.linkOrigin && linkOriginIsFenced(shell.linkOrigin)) ||
        (shell.delegatedFrom && !shell.linkOrigin)
      )
        break;
      if (shell.lineage.relationshipToParent !== "subagent") return undefined;
      if (!shell.lineage.parentThreadId) break;
      threadId = shell.lineage.parentThreadId;
    }
    return yield* error("Cannot verify scheduling authority for this thread.");
  }, Effect.mapError(wrap));

  const { isSilentShellRun } = makeCompactionSql(sql);
  // Both expiry and supersession must leave failures and user follow-ups visible.
  const settleCompletedRun = Effect.fn("UltraBots.settleCompletedRun")(function* (
    threadId: ThreadId,
    runId: RunId,
    reason: "bot-auto-settle" | "bot-superseded",
  ) {
    const shell = yield* threads.getThreadShell(threadId);
    if (
      !shell ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      shell.pinnedAt !== null ||
      shell.autoSettleDisabledAt != null ||
      shell.settledOverride === "settled"
    )
      return "skip";
    if (
      hasActivePullRequestWatch(shell) ||
      shell.activeRunId !== null ||
      shell.pendingRuntimeRequest != null ||
      backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
    )
      return "defer";

    const later = yield* sql<{
      run_id: RunId;
      status: string;
      silent: number;
      pr_wake: number;
      server_message_id: string | null;
      cancelled_before_start: number;
    }>`
      SELECT r.run_id, r.status, ${isSilentShellRun("r")} AS silent,
        (json_extract(m.payload_json, '$.notification.source.kind') = 'monitor'
          AND json_type(m.payload_json, '$.notification.source.pullRequest') = 'object') IS TRUE AS pr_wake,
        CASE WHEN json_extract(m.payload_json, '$.createdBy') = 'agent'
          AND json_extract(m.payload_json, '$.creationSource') = 'server'
          THEN m.message_id END AS server_message_id,
        (r.status = 'cancelled' AND json_extract(r.payload_json, '$.startedAt') IS NULL
          AND json_extract(r.payload_json, '$.restartContinuationOfRunId') IS NULL) AS cancelled_before_start
      FROM orchestration_v2_projection_runs r
      LEFT JOIN orchestration_v2_projection_messages m
        ON m.message_id = json_extract(r.payload_json, '$.userMessageId') AND m.thread_id = r.thread_id
      WHERE r.thread_id = ${threadId} AND r.ordinal > (
        SELECT ordinal FROM orchestration_v2_projection_runs WHERE run_id = ${runId})
      ORDER BY r.ordinal`;
    // Settling removes the switch. A finished Bot turn may still be under review,
    // awaiting a dependency or asking for input. Only the verified head can settle.
    const [working] = yield* sql<{
      generation: string;
      run_id: RunId | null;
      status: string;
    }>`SELECT generation,run_id,status FROM ultra_keep_working WHERE thread_id=${threadId}`;
    if (working && (working.status !== "complete" || working.run_id !== shell.latestRunId))
      return "defer";

    // The shell can hide cancelled queued wakes and idle compactions. The command guards
    // against the actual newest ordinal, including those hidden runs.
    let visibleHead = runId;
    for (const run of later) {
      if (!TERMINAL_RUN_STATUSES.includes(run.status)) return "defer";
      if (run.run_id === shell.latestRunId) visibleHead = run.run_id;
      if (run.silent) continue;
      if (run.pr_wake) {
        if (run.cancelled_before_start) continue;
      } else if (
        !working ||
        !run.server_message_id?.startsWith(`keep-working:${working.generation}:`)
      ) {
        return "skip";
      }
      if (run.status !== "completed") return "skip";
      visibleHead = run.run_id;
    }
    if (visibleHead !== shell.latestRunId) return "defer";
    const result = yield* threads
      .dispatch({
        type: "thread.settle",
        // A rejected command has a durable receipt. Reusing its id would replay the rejection.
        commandId: CommandId.make(`${reason}:${runId}:${yield* random.uuidV4()}`),
        threadId,
        expectedLatestRunId: later.at(-1)?.run_id ?? runId,
      })
      .pipe(Effect.result);
    // A wake or other blocker can still arrive while the command waits for the orchestrator.
    return result._tag === "Failure" ? "defer" : "settled";
  });

  const settleSupersededRuns = Effect.fn("UltraBots.settleSupersededRuns")(function* (
    botId: string,
    latest: ThreadId,
  ) {
    const rows = yield* sql<{ thread_id: ThreadId; run_id: RunId }>`
      SELECT b.thread_id, r.run_id FROM ultra_bot_runs b
      JOIN orchestration_v2_projection_threads t ON t.thread_id=b.thread_id
      ${botRunHead}
      WHERE b.bot_id=${botId} AND b.thread_id<>${latest} AND (${checkingPending}) IS NOT TRUE
        AND b.thread_id NOT LIKE 'thread:bot-chat:%'
        AND b.message_id = (SELECT message_id FROM ultra_bot_runs
          WHERE thread_id=b.thread_id ORDER BY requested_at DESC, rowid DESC LIMIT 1)
        AND r.status='completed' AND b.timed_out=0
        AND t.deleted_at IS NULL AND t.archived_at IS NULL
        AND COALESCE(json_extract(t.payload_json,'$.settledOverride'),'')<>'settled'`;
    for (const { thread_id: threadId, run_id: runId } of rows) {
      yield* settleCompletedRun(threadId, runId, "bot-superseded");
    }
  });

  // A row inserted for an MCP call whose message never reached the Bot thread wakes no one.
  const dropUnacceptedMcpRun = Effect.fn("UltraBots.dropUnacceptedMcpRun")(
    function* (messageId: MessageId, threadId: ThreadId) {
      const accepted =
        yield* sql`SELECT 1 FROM orchestration_v2_projection_messages WHERE message_id=${messageId} AND thread_id=${threadId} LIMIT 1`;
      if (accepted.length === 0)
        yield* sql`UPDATE ultra_bot_runs SET invoker_status='dropped' WHERE message_id=${messageId} AND invoker_status='pending'`;
    },
    (effect) => Effect.ignore(effect),
  );

  /**
   * The first delivery of a resent composer request, once the host has accepted it. A request id
   * reused for different text is refused rather than answered with another message's thread.
   */
  const replayedMessage = Effect.fn("UltraBots.replayedMessage")(function* (
    id: string,
    messageId: MessageId,
    text: string,
  ) {
    const [run] = yield* sql<{
      bot_id: string;
      thread_id: ThreadId;
      run_id: string;
      assignment: string;
    }>`SELECT bot_id,thread_id,run_id,assignment FROM ultra_bot_runs WHERE message_id=${messageId}`;
    const [accepted] = yield* sql<{ thread_id: ThreadId; text: string | null }>`
      SELECT thread_id,json_extract(payload_json,'$.text') AS text
      FROM orchestration_v2_projection_messages WHERE message_id=${messageId}`;
    if (
      (run && run.bot_id !== id) ||
      (run && run.assignment !== text) ||
      (accepted && accepted.text !== text)
    )
      return yield* error(
        "This send was already used for a different message. Send it again as a new message.",
      );
    if (run?.run_id) return { threadId: run.thread_id, runId: RunId.make(run.run_id) };
    // An avatar request is answered once its message is in the thread; a job waits for its run below.
    if (accepted && !run) return { threadId: accepted.thread_id, runId: undefined };
    return null;
  });

  /** Asks the caller's grant about the Bot as it is now, under the lock its run starts in. */
  const chooseRunModel = Effect.fn("UltraBots.chooseRunModel")(function* (
    bot: UltraBot,
    grant: BotCallerGrant | undefined,
  ) {
    const withheld =
      bot.fallbackModelSelection && grant?.mayNotStart
        ? yield* grant.mayNotStart(bot.fallbackModelSelection)
        : false;
    const [project] = yield* sql<{ workspace_root: string }>`
      SELECT workspace_root FROM projection_projects WHERE project_id=${bot.projectId}`;
    return yield* models.choose(
      withheld ? { ...bot, fallbackModelSelection: null } : bot,
      project?.workspace_root ?? null,
    );
  });

  const wakeLocked = Effect.fn("UltraBots.wakeLocked")(function* (
    id: string,
    commandId: CommandId,
    messageId: MessageId,
    assignment: string,
    task?: ScheduledTask,
    grant?: BotCallerGrant,
    composer?: Extract<BotCommand, { type: "message" }>,
    mcp?: BotMcpInvocation,
  ) {
    const { bot, threadId, identity } = yield* load(id);
    const avatar = composer !== undefined && isAvatarRequest(assignment);
    const origin: BotRunOrigin = mcp ? "mcp" : task ? "trigger" : composer ? "composer" : "manual";
    const occurrence = botRunOccurrence(messageId, task);
    const refusal = (reason: BotRefusalReason) =>
      avatar
        ? Effect.void
        : Effect.flatMap(DateTime.now, (now) =>
            telemetry.recordQuietly({
              eventId: `bot.run.refused:${messageId}`,
              kind: "bot.run.refused",
              occurredAt: DateTime.formatIso(now),
              botId: id,
              ...identity,
              triggerId: task?.id,
              occurrenceId: occurrence?.occurrenceId,
              executionId: messageId,
              payload: { reason, origin, triggerType: task?.schedule.type ?? null },
            }),
          );
    const refuse = (reason: BotRefusalReason, message: string) =>
      Effect.andThen(refusal(reason), error(message));
    if (task) {
      const [current] =
        yield* sql`SELECT 1 FROM scheduled_tasks WHERE task_id=${task.id} AND bot_id=${id} AND created_at=${task.createdAt}`;
      if (!current) return yield* refuse("trigger_missing", "Bot trigger no longer exists.");
    }
    if ((task || composer || mcp || grant?.requireEnabled) && !bot.enabled)
      return yield* refuse("paused", "Bot is paused.");
    if (mcp) {
      if (bot.mcpTool?.enabled !== true || mcp.requireMcpExposed.expectedBotId !== id)
        return yield* refuse("mcp_unavailable", "This Bot is no longer available as an MCP tool.");
      const entry = botMcpToolCatalog(yield* list()).find((candidate) => candidate.bot.id === id);
      if (entry?.toolName !== mcp.requireMcpExposed.expectedToolName)
        return yield* refuse(
          "mcp_unavailable",
          "This Bot's MCP tool changed. List the tools again.",
        );
    }
    if (grant)
      yield* assertGrant(bot, grant, { checkEnabled: true }).pipe(
        Effect.tapError(() => refusal("permission")),
      );
    const denial = managedRuntimeModeDenial(policy.summary, bot.runtimeMode);
    if (denial) return yield* refuse("policy", denial);
    // A resend passes the same checks as a first send, then answers with its first delivery.
    if (composer?.requestId !== undefined) {
      const replayed = yield* replayedMessage(id, messageId, assignment);
      if (replayed)
        return { threadId: replayed.threadId, projectId: bot.projectId, runId: replayed.runId };
    }
    const requestedAt = DateTime.formatIso(yield* DateTime.now);
    const source = composer?.source;
    const sourceContext = source
      ? `Source thread: ${source.title} (${source.environmentId} / ${source.id})`
      : mcp
        ? `Requested by an agent through this Bot's MCP tool, from thread ${mcp.invokerTitle ? `${mcp.invokerTitle} ` : ""}(${mcp.invoker.threadId}). Your final answer is sent back to that thread.`
        : "";
    const { projectId, runtimeMode, interactionMode } = bot;
    const message = {
      messageId,
      text: assignment.trim() ? assignment : (task?.title ?? `Run ${bot.name}`),
      attachments: [],
      ...(task ? { scheduledTaskId: task.id } : {}),
      ...(mcp ? { senderThreadId: mcp.invoker.threadId } : {}),
    };
    const actor = mcp
      ? ({ createdBy: "agent", creationSource: "mcp" } as const)
      : ({
          createdBy: task?.createdBy ?? "user",
          creationSource: task?.creationSource ?? "web",
        } as const);
    const shell =
      !composer && threadId && bot.threadMode !== "new_thread"
        ? yield* threads.getThreadShell(threadId)
        : null;
    const reuse = threadId && shell?.projectId === projectId && !shell.deletedAt;
    const [prior] = yield* sql<{
      bot_id: string;
      thread_id: ThreadId;
      run_id: string;
      logical_bot_id: string | null;
      config_revision: number | null;
      model_choice: string | null;
    }>`SELECT bot_id,thread_id,run_id,logical_bot_id,config_revision,model_choice FROM ultra_bot_runs WHERE message_id=${messageId}`;
    if (prior && prior.bot_id !== id) return yield* error("Bot wake ownership changed.");
    // A retried wake keeps describing the configuration its request captured.
    const anchor: BotTelemetryIdentity = prior
      ? { logicalBotId: prior.logical_bot_id ?? id, configRevision: prior.config_revision }
      : identity;
    if (prior?.run_id)
      return { threadId: prior.thread_id, projectId, runId: RunId.make(prior.run_id) };
    // The first attempt may already have been accepted, so a retry keeps its exact model even when
    // the Bot was edited since. A request without a stored choice predates fallback models.
    if (!prior && grant?.mayNotStart && (yield* grant.mayNotStart(bot.modelSelection)))
      return yield* refuse("policy", "Model Routing does not let agents start this Bot's model.");
    const runModel: BotRunModel = !prior
      ? yield* chooseRunModel(bot, grant)
      : prior.model_choice
        ? yield* decodeRunModel(prior.model_choice)
        : { selection: bot.modelSelection, role: "primary", fallbackReason: null };
    const modelSelection = runModel.selection;
    const modelFacts = yield* models.describe(
      modelSelection,
      runModel.role,
      runModel.fallbackReason,
    );
    const executionFact = (kind: string, anchor: BotTelemetryIdentity, runId?: RunId) => ({
      eventId: `${kind}:${messageId}`,
      kind,
      botId: id,
      ...anchor,
      triggerId: task?.id,
      occurrenceId: occurrence?.occurrenceId,
      executionId: messageId,
      runId,
      payload: {
        origin,
        triggerType: task?.schedule.type ?? null,
        dispatch: occurrence?.dispatch ?? "local",
        threadMode: bot.threadMode,
        limitMinutes: bot.limitMinutes,
        ...modelFacts,
      },
    });
    const target =
      prior?.thread_id ??
      (reuse
        ? threadId
        : composer
          ? ThreadId.make("thread:bot-chat:" + messageId.slice("bot-message:".length))
          : ThreadId.make("thread:" + (yield* random.uuidV4())));
    // Commit authority before dispatch. Until the receipt arrives, the message identifies
    // an accepted run even if dispatch or the final write fails.
    yield* sql`INSERT INTO ultra_bot_chats(thread_id,bot_id,source)
      VALUES(${target},${id},${sourceContext || null})
      ON CONFLICT(thread_id) DO UPDATE SET source=excluded.source
      WHERE ultra_bot_chats.bot_id=excluded.bot_id`;
    if (!avatar && !prior) {
      const modelChoice = yield* encodeRunModel(runModel);
      // A conversation stays open for the user's next message.
      const autoSettle = !composer && botAutoSettle(bot) ? 1 : 0;
      const privateContext = composer
        ? yield* directMessageContext(sql, bot, target, sourceContext)
        : formatBotWakeText(bot, sourceContext);
      if (mcp) {
        // Callers are serialized per invoker, so the count and insert cannot interleave.
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const [pending] = yield* sql<{ count: number }>`
              SELECT COUNT(*) AS count FROM ultra_bot_runs
              WHERE invoker_thread_id=${mcp.invoker.threadId} AND invoker_status='pending'`;
            if ((pending?.count ?? 0) >= MAX_PENDING_BOT_MCP_RUNS)
              return yield* error(
                `This thread is already waiting on ${MAX_PENDING_BOT_MCP_RUNS} Bot runs. Wait for one to report back before starting another.`,
              );
            yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes,private_context,auto_settle,invoker_thread_id,invoker_status,logical_bot_id,config_revision,origin,model_choice)
              VALUES(${messageId},${id},${target},'',${assignment},${null},${null},${requestedAt},${bot.threadMode},${bot.limitMinutes},${privateContext},${autoSettle},${mcp.invoker.threadId},'pending',${identity.logicalBotId},${identity.configRevision},${origin},${modelChoice})`;
            yield* telemetry.record({
              ...executionFact("bot.run.requested", identity),
              occurredAt: requestedAt,
            });
          }),
        );
      } else {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO ultra_bot_runs(message_id,bot_id,thread_id,run_id,assignment,trigger_name,task_id,requested_at,mode,limit_minutes,private_context,auto_settle,logical_bot_id,config_revision,origin,model_choice)
              VALUES(${messageId},${id},${target},'',${assignment},${task?.title ?? null},${task?.id ?? null},${requestedAt},${bot.threadMode},${bot.limitMinutes},${privateContext},${autoSettle},${identity.logicalBotId},${identity.configRevision},${origin},${modelChoice})`;
            yield* telemetry.record({
              ...executionFact("bot.run.requested", identity),
              occurredAt: requestedAt,
            });
          }),
        );
      }
    }
    const dispatchRun = Effect.gen(function* () {
      if (reuse && threadId === target) {
        if (shell.runtimeMode !== runtimeMode)
          yield* threads.dispatch({
            type: "thread.runtime-mode.set",
            threadId,
            commandId: CommandId.make(commandId + ":runtime"),
            runtimeMode,
          });
        if (shell.interactionMode !== interactionMode)
          yield* threads.dispatch({
            type: "thread.interaction-mode.set",
            threadId,
            commandId: CommandId.make(commandId + ":interaction"),
            interactionMode,
          });
        const sent = yield* threads.sendToThread({
          ...actor,
          ...message,
          projectId,
          threadId,
          commandId,
          mode: "queue",
          modelSelection,
          freshContext: bot.threadMode === "fresh_session",
        });
        return sent.run.id;
      }
      const result = yield* launch.launch({
        ...actor,
        commandId,
        projectId,
        threadId: target,
        // A standing thread hosts many runs, so only one-off threads take the request's topic.
        title: botThreadTitle(
          bot.name,
          composer || bot.threadMode === "new_thread"
            ? botThreadTopic({ botName: bot.name, assignment, triggerName: task?.title })
            : undefined,
        ),
        titleRenamed: true,
        modelSelection,
        runtimeMode,
        interactionMode,
        workspaceStrategy: { type: "root" },
        initialMessage: message,
      });
      if (result.threadId !== target) return yield* error("Bot launch changed thread.");
      if (avatar) return undefined;
      const run = result.projection.runs.find((r) => r.userMessageId === messageId);
      if (!run) return yield* error("Bot launch returned no matching run.");
      return run.id;
    });
    const dispatchFailed = Effect.flatMap(DateTime.now, (now) =>
      avatar
        ? Effect.void
        : telemetry.recordQuietly({
            ...executionFact("bot.run.dispatch_failed", anchor),
            occurredAt: DateTime.formatIso(now),
          }),
    );
    const runId = yield* (
      mcp
        ? dispatchRun.pipe(Effect.tapError(() => dropUnacceptedMcpRun(messageId, target)))
        : dispatchRun
    ).pipe(Effect.onError(() => dispatchFailed));
    if (runId === undefined) return { threadId: target, projectId, runId: undefined };
    const dispatchedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`UPDATE ultra_bot_runs SET run_id=${runId} WHERE message_id=${messageId}`;
        yield* telemetry.record({
          ...executionFact("bot.run.dispatched", anchor, runId),
          occurredAt: dispatchedAt,
        });
        if (!composer && bot.threadMode !== "new_thread")
          yield* sql`UPDATE ultra_bots SET thread_id=${target} WHERE id=${id}`;
      }),
    );
    if (!composer) yield* settleSupersededRuns(id, target).pipe(Effect.ignore);
    return { threadId: target, projectId, runId };
  }, Effect.mapError(wrap));

  const wake = Effect.fn("UltraBots.wake")(
    function* (
      id: string,
      commandId: CommandId,
      messageId: MessageId,
      assignment: string,
      task?: ScheduledTask,
      grant?: BotCallerGrant,
      composer?: Extract<BotCommand, { type: "message" }>,
    ) {
      return (yield* wakeLocked(id, commandId, messageId, assignment, task, grant, composer))
        .threadId;
    },
    (work, id) => serialized(id, work),
    Effect.mapError(wrap),
  );

  const invokerLocks = yield* RcMap.make({ lookup: (_id: ThreadId) => Semaphore.make(1) });
  /** Runs a Bot for an agent's MCP tool call; the Bot's final answer is sent back later. */
  const wakeWithReceipt = Effect.fn("UltraBots.wakeWithReceipt")(
    function* (id: string, assignment: string, grant: BotCallerGrant, mcp: BotMcpInvocation) {
      const key = yield* random.uuidV4();
      const messageId = MessageId.make("bot-message:" + key);
      const woke = yield* serialized(
        id,
        wakeLocked(
          id,
          CommandId.make("bot:" + key),
          messageId,
          assignment,
          undefined,
          { ...grant, requireEnabled: true },
          undefined,
          mcp,
        ),
      );
      if (woke.runId === undefined) return yield* error("The Bot run did not start.");
      return {
        threadId: woke.threadId,
        projectId: woke.projectId,
        runId: woke.runId,
        messageId,
      } satisfies BotWakeReceipt;
    },
    (work, _id, _assignment, _grant, mcp) =>
      RcMap.get(invokerLocks, mcp.invoker.threadId).pipe(
        Effect.flatMap((lock) => lock.withPermits(1)(work)),
        Effect.scoped,
      ),
    Effect.mapError(wrap),
  );

  const markInvoker = Effect.fn("UltraBots.markInvoker")(function* (
    messageId: MessageId,
    status: "notified" | "dropped",
  ) {
    const at = status === "notified" ? DateTime.formatIso(yield* DateTime.now) : null;
    yield* sql`UPDATE ultra_bot_runs SET invoker_status=${status}, invoker_notified_at=${at}
      WHERE message_id=${messageId} AND invoker_status='pending'`;
  });

  const finalReport = Effect.fn("UltraBots.finalReport")(function* (
    threadId: ThreadId,
    runId: RunId,
  ) {
    const [row] = yield* sql<{ report: string | null }>`
      SELECT substr(COALESCE(NULLIF(json_extract(i.payload_json,'$.text'),''),json_extract(m.payload_json,'$.text')),1,${MAX_MCP_RESULT_CHARS + 1}) AS report
      FROM orchestration_v2_projection_turn_items i
      LEFT JOIN orchestration_v2_projection_messages m
        ON m.message_id=json_extract(i.payload_json,'$.messageId') AND m.thread_id=i.thread_id
      WHERE i.run_id=${runId} AND i.thread_id=${threadId} AND i.type='assistant_message'
        AND i.parent_item_id IS NULL AND i.status='completed'
        AND COALESCE(json_extract(i.payload_json,'$.phase'),'final_answer')='final_answer'
        AND json_extract(i.payload_json,'$.delivery') IS NULL
      ORDER BY i.ordinal DESC LIMIT 1`;
    return row?.report?.trim() || null;
  });

  interface PendingAssignment {
    readonly message_id: MessageId;
    readonly thread_id: ThreadId;
    readonly bot_id: string;
    readonly invoker_thread_id: ThreadId;
    readonly requested_at: string;
    readonly run_id: RunId | null;
    readonly run_status: string | null;
    readonly definition: string | null;
    readonly assignment: string;
    readonly follow_up: RunId | null;
    readonly model_choice: string | null;
    readonly deadline_start: string | null;
    readonly limit_minutes: number | null;
    readonly timed_out: number;
    readonly reported: string | null;
    readonly checked_run: RunId | null;
    readonly checked_status: string | null;
    readonly checked_kind: ReturnType<typeof assignedBotOutcome>["outcomeKind"] | null;
    readonly checked_reason: string | null;
  }

  // One command and one message per assignment. The committed message is the durable
  // cursor, including when the server went away before dispatch returned.
  const continueAssignment = Effect.fn("UltraBots.continueAssignment")(function* (
    row: PendingAssignment,
    after: RunId,
    sequence: number,
    report: string | null,
  ) {
    if (!row.model_choice) return false;
    const [unchanged] = yield* sql`SELECT 1 FROM ultra_bot_runs b
      JOIN ultra_bot_identities id ON id.bot_id=b.bot_id AND id.revision=b.config_revision
      WHERE b.message_id=${row.message_id} AND b.terminal_recorded_at IS NULL`;
    if (!unchanged) return false;
    const { selection } = yield* decodeRunModel(row.model_choice);
    const key = `bot-finish:${row.message_id}`;
    const sent = yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(key),
        messageId: MessageId.make(key),
        threadId: row.thread_id,
        botFinish: { after, sequence, botId: row.bot_id },
        createdBy: "agent",
        creationSource: "server",
        modelSelection: selection,
        text: botFinishPrompt(row.assignment, report),
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      })
      .pipe(Effect.result);
    if (sent._tag === "Success") return true;
    // An uncertain transport result is not proof that the turn was refused.
    const [accepted] = yield* sql`SELECT 1 FROM orchestration_v2_projection_messages
      WHERE message_id=${key} AND thread_id=${row.thread_id}`;
    return !!accepted;
  });

  // The Bot's last answer still goes to the caller, who has no other copy of it.
  const waitLimitReport = (report: string | null) =>
    [
      "The wait for the Bot's outstanding work reached its limit.",
      ...(report ? [report] : []),
    ].join("\n\n");
  const reconcileMcpCompletion = Effect.fn("UltraBots.reconcileMcpCompletion")(function* (
    row: PendingAssignment,
    now: number,
  ) {
    const invoker = yield* threads.getThreadShell(row.invoker_thread_id);
    const checking = checkAssignments || row.follow_up !== null;
    if (
      !invoker ||
      invoker.deletedAt !== null ||
      invoker.archivedAt !== null ||
      (checking && (invoker.latestRunStopRequested || invoker.status === "interrupted"))
    )
      return yield* markInvoker(row.message_id, "dropped");
    const graceOver = now - Date.parse(row.requested_at) >= ORPHANED_MCP_RUN_GRACE_MS;
    const botShell = yield* threads.getThreadShell(row.thread_id);
    let headline: string;
    let report: string | null;
    if (!botShell || botShell.deletedAt !== null) {
      headline = "ended: failed";
      report = "The Bot's thread was deleted before it reported back.";
    } else if (
      checking &&
      row.checked_run &&
      row.checked_status &&
      row.checked_kind &&
      row.checked_reason
    ) {
      // Delivery to a busy caller can resume on another tick or after a restart.
      report =
        row.checked_reason === "wait_limit"
          ? waitLimitReport(yield* finalReport(row.thread_id, row.checked_run))
          : yield* finalReport(row.thread_id, row.checked_run);
      headline = botFinishHeadline(row.checked_status, {
        outcomeKind: row.checked_kind,
        outcomeReason: row.checked_reason,
      });
    } else if (row.run_id === null || row.run_status === null) {
      if (graceOver) yield* markInvoker(row.message_id, "dropped");
      return;
    } else {
      if (!TERMINAL_RUN_STATUSES.includes(row.run_status)) return;
      // Bound waits for children, commands and checkpoint capture even on jobs without a run limit.
      const deadline =
        Date.parse(row.deadline_start ?? row.requested_at) + (row.limit_minutes ?? 60) * 60_000;
      const expired = now >= deadline;
      const sequence = checking ? yield* keepWorkingReviewSequence(sql, row.thread_id) : 0;
      const settled = yield* threads.waitForThread({
        projectId: botShell.projectId,
        threadId: row.thread_id,
        runId: row.run_id,
        untilDelegatedWorkSettled: checking,
        timeoutMs: 1,
      });
      if (!checking) {
        if (settled.timedOut || !settled.run) return;
        const { status, id } = settled.run;
        headline = status === "completed" ? "finished" : `ended: ${status}`;
        report =
          (yield* finalReport(row.thread_id, id)) ??
          `The Bot's run ${status === "completed" ? "returned no final answer" : status}.`;
      } else {
        const answer = settled.resultRun ?? settled.run;
        const answerId = answer?.id ?? row.run_id;
        const stopped =
          !row.timed_out && botShell.latestRunId === answerId && botShell.latestRunStopRequested;
        const status = stopped ? "interrupted" : (answer?.status ?? row.run_status);
        report = yield* finalReport(row.thread_id, answerId);
        let result = assignedBotOutcome(
          status,
          row.assignment,
          report && report.length > MAX_MCP_RESULT_CHARS ? null : report,
          row.reported,
        );
        const tasks = (botShell.pendingBackgroundTasks ?? []).filter(
          (task) =>
            !isPullRequestWatchTask(task) &&
            (!task.runId || task.runId === answerId || task.runId === row.run_id),
        );
        // Dispatch while a checkpoint is being captured consumes the command id with a durable rejection.
        // Past the deadline nothing more is dispatched, so the answer need not wait for it.
        const [capture] = yield* sql`SELECT 1 FROM orchestration_v2_effect_outbox
          WHERE thread_id=${row.thread_id} AND effect_type='checkpoint.capture'
          AND status IN ('pending','running') LIMIT 1`;
        const waiting =
          settled.timedOut ||
          !answer ||
          (!!capture && !expired) ||
          (status === "completed" &&
            (backgroundWorkHoldsCompletion(tasks) ||
              (result.outcomeReason === "still_working" && tasks.length > 0)));
        if (waiting && !stopped) {
          if (!expired) return;
          result = { outcomeKind: "unknown", outcomeReason: "wait_limit", outcomeSource: "host" };
          report = waitLimitReport(report);
        } else if (
          !expired &&
          !row.timed_out &&
          result.outcomeReason === "still_working" &&
          !row.follow_up &&
          (yield* continueAssignment(row, answerId, sequence, report))
        )
          return;
        yield* telemetry.sweepTerminalRuns({
          messageId: row.message_id,
          answeringRunId: answerId,
          result,
        });
        headline = botFinishHeadline(
          waiting && !stopped
            ? "completed"
            : row.timed_out && status !== "completed"
              ? "timed_out"
              : status,
          result,
        );
      }
    }
    const name = row.definition
      ? yield* decode(row.definition).pipe(
          Effect.map((bot) => bot.name),
          Effect.orElseSucceed(() => row.bot_id),
        )
      : row.bot_id;
    const text = [
      `◇ Bot "${name}" ${headline}. Bot thread: ${row.thread_id}`,
      report?.slice(0, MAX_MCP_RESULT_CHARS) ?? "The Bot's run returned no final answer.",
    ].join("\n\n");
    const commandId = CommandId.make(`bot-mcp-complete:${row.message_id}`);
    if (!(yield* threads.hasReceipt(commandId))) {
      const sent = yield* threads
        .sendToThread({
          projectId: invoker.projectId,
          commandId,
          threadId: row.invoker_thread_id,
          messageId: MessageId.make(`bot-mcp-complete-msg:${row.message_id}`),
          senderThreadId: row.thread_id,
          text,
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      if (sent._tag === "Failure") {
        const tag = (sent.failure as { readonly _tag?: string })._tag;
        const current = yield* threads.getThreadShell(row.invoker_thread_id);
        if (
          tag === "ThreadManagementThreadArchivedError" ||
          tag === "ThreadManagementThreadNotFoundError" ||
          !current ||
          current.deletedAt !== null ||
          current.archivedAt !== null
        )
          return yield* markInvoker(row.message_id, "dropped");
        // Anything else (a question waiting on the user, a busy thread) is retried next tick.
        return;
      }
    }
    yield* markInvoker(row.message_id, "notified");
  });

  /** Sends each finished MCP Bot run's answer to the thread that asked for it. */
  const reconcileMcpCompletions = Effect.fn("UltraBots.reconcileMcpCompletions")(function* () {
    const rows = yield* sql<PendingAssignment>`
      SELECT b.message_id,b.thread_id,b.bot_id,b.invoker_thread_id,b.requested_at,
        r.run_id,r.status AS run_status,u.definition,b.assignment,b.model_choice,b.timed_out,b.limit_minutes,
        json_extract(root.payload_json,'$.startedAt') AS deadline_start, f.run_id AS follow_up,
        CASE WHEN f.created_at IS NULL OR report.recorded_at >= f.created_at
          THEN json_extract(report.payload_json,'$.reason') END AS reported,
        json_extract(terminal.payload_json,'$.answeringRunId') AS checked_run,
        json_extract(terminal.payload_json,'$.outcome') AS checked_status,
        json_extract(terminal.payload_json,'$.outcomeKind') AS checked_kind,
        json_extract(terminal.payload_json,'$.outcomeReason') AS checked_reason
      FROM ultra_bot_runs b
      LEFT JOIN orchestration_v2_projection_messages m ON b.run_id='' AND m.message_id=b.message_id AND m.thread_id=b.thread_id
      LEFT JOIN orchestration_v2_projection_runs root ON root.run_id=COALESCE(NULLIF(b.run_id,''),m.run_id) AND root.thread_id=b.thread_id
      LEFT JOIN orchestration_v2_projection_messages f ON f.message_id='bot-finish:'||b.message_id AND f.thread_id=b.thread_id
      LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=COALESCE(f.run_id,root.run_id) AND r.thread_id=b.thread_id
      LEFT JOIN ultra_bot_telemetry_events report ON report.event_id='bot.outcome.reported:'||b.message_id
      LEFT JOIN ultra_bot_telemetry_events terminal ON terminal.event_id='bot.run.terminal:'||b.message_id
        AND json_extract(terminal.payload_json,'$.assignmentChecked')=1
      LEFT JOIN ultra_bots u ON u.id=b.bot_id
      WHERE b.invoker_status='pending'
      ORDER BY b.requested_at LIMIT 50`;
    if (rows.length === 0) return;
    for (const row of rows) {
      yield* reconcileMcpCompletion(row, DateTime.toEpochMillis(yield* DateTime.now)).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not deliver an MCP Bot result", {
            messageId: row.message_id,
            cause,
          }),
        ),
      );
    }
  });

  const expire = Effect.fn("UltraBots.expire")(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const rows = yield* sql<{
      message_id: MessageId;
      thread_id: ThreadId;
      run_id: RunId;
      status: string;
      limit_minutes: number | null;
      timed_out: number;
      auto_settle: number;
      checking: number;
      original_start: string | null;
    }>`
    SELECT b.message_id,b.thread_id,r.run_id,r.status,b.limit_minutes,b.timed_out,b.auto_settle,(${checkingPending}) AS checking,
      json_extract(root.payload_json,'$.startedAt') AS original_start FROM ultra_bot_runs b
    ${botRunHead}
    WHERE (b.limit_minutes IS NOT NULL AND b.timed_out=0) OR b.auto_settle=1`;
    for (const row of rows) {
      if (TERMINAL_RUN_STATUSES.includes(row.status)) {
        if (row.checking) continue;
        if (row.status === "completed" && row.timed_out === 0 && row.auto_settle === 1) {
          const result = yield* settleCompletedRun(row.thread_id, row.run_id, "bot-auto-settle");
          if (result === "defer") continue;
        }
        yield* sql`UPDATE ultra_bot_runs SET limit_minutes=NULL, auto_settle=0 WHERE message_id=${row.message_id}`;
        continue;
      }
      if (row.limit_minutes === null || row.timed_out !== 0) continue;
      const shell = yield* threads.getThreadShell(row.thread_id);
      if (!shell) continue;
      const {
        runs: [run],
      } = yield* threads.getThreadRecords(row.thread_id, ["runs"], { runIds: [row.run_id] });
      if (!run?.startedAt) continue;
      if (
        run.id !== row.run_id ||
        now -
          (row.original_start
            ? Date.parse(row.original_start)
            : DateTime.toEpochMillis(run.startedAt)) <
          row.limit_minutes * 60000
      )
        continue;
      const result = yield* threads
        .interruptThread({
          commandId: CommandId.make("bot-timeout:" + row.run_id),
          threadId: row.thread_id,
          projectId: shell.projectId,
          runId: row.run_id,
          reason: "Bot maximum run time exceeded.",
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (result?.type === "interrupt_requested")
        yield* sql`UPDATE ultra_bot_runs SET timed_out=1, auto_settle=0 WHERE message_id=${row.message_id}`;
    }
  });

  /**
   * Saves over an existing Bot inside the caller's lock and transaction. Every refusal fails with
   * a cause-less `ScheduledTaskError` before anything is written.
   */
  const saveExisting = Effect.fn("UltraBots.saveExisting")(function* <E>(
    old: { readonly bot: UltraBot; readonly threadId: ThreadId | null },
    bot: UltraBot,
    patchFields: ReadonlySet<BotSavePatchField> | undefined,
    grant: BotCallerGrant | undefined,
    resume: (bot: UltraBot) => Effect.Effect<void, E>,
  ) {
    const effectiveBot = applyBotPatch(old.bot, bot, patchFields, grant?.preserveEnabled === true);
    if (grant) {
      yield* assertGrant(old.bot, grant);
      yield* assertGrant(effectiveBot, grant, { checkTriggers: false });
    }
    const denial = managedRuntimeModeDenial(policy.summary, effectiveBot.runtimeMode);
    if (denial) return yield* error(denial);
    // Only the upgrade is refused, so a Bot that already has both can still save other changes.
    if (old.bot.runtimeMode !== "full-access" && effectiveBot.runtimeMode === "full-access") {
      const [unsigned] = yield* sql<{
        readonly title: string;
      }>`SELECT title FROM scheduled_tasks WHERE bot_id=${effectiveBot.id} AND json_extract(schedule_json,'$.type')='webhook' AND webhook_secret IS NULL ORDER BY created_at, task_id LIMIT 1`;
      if (unsigned) {
        return yield* error(
          `The webhook trigger "${unsigned.title}" is unsigned, so this Bot cannot get full access. First set its schedule.signature with a secretRef from request_secret, or delete the trigger.`,
        );
      }
    }
    if (
      effectiveBot.cloudMode !== undefined &&
      (effectiveBot.enabled || old.bot.cloudMode === undefined)
    ) {
      if (!cloudConfigured) {
        return yield* error("Cloud Bots are not configured on this host.");
      }
      const cloudBotError = UltraBotCloud.validateCloudSyncBot({
        botId: effectiveBot.id,
        name: effectiveBot.name,
        cloudMode: effectiveBot.cloudMode,
      });
      if (cloudBotError !== null) return yield* error(cloudBotError);
    }
    yield* refuseAuto(effectiveBot);
    const definition = yield* encodeBot(effectiveBot);
    const encodedModel = yield* encodeModel(effectiveBot.modelSelection);
    const binding =
      effectiveBot.threadMode === "new_thread" || effectiveBot.projectId !== old.bot.projectId
        ? null
        : old.threadId;
    if (!old.bot.enabled && effectiveBot.enabled) yield* resume(effectiveBot);
    yield* sql`UPDATE ultra_bots SET definition=${definition},thread_id=${binding} WHERE id=${effectiveBot.id}`;
    yield* sql`UPDATE scheduled_tasks SET project_id=${effectiveBot.projectId},model_selection_json=${encodedModel},runtime_mode=${effectiveBot.runtimeMode},interaction_mode=${effectiveBot.interactionMode} WHERE bot_id=${effectiveBot.id}`;
    return effectiveBot;
  });

  /**
   * One installation's revision-guarded change: values and link membership commit together under
   * the Bot's lock, with a durable receipt so a retried operation id never writes twice.
   */
  const patch = Effect.fn("UltraBots.patch")(function* <E>(
    request: BotConfigPatchRequest,
    resolve: BotPatchResolver,
    resume: (bot: UltraBot) => Effect.Effect<void, E>,
  ): Effect.fn.Return<BotConfigPatchResult, ScheduledTaskError> {
    const base = {
      version: BOT_CONFIG_PATCH_VERSION,
      operationId: request.operationId,
      botId: request.botId,
    };
    const applied = sql.withTransaction(
      Effect.gen(function* () {
        const [receipt] = yield* sql<{
          bot_id: string;
          request_digest: string;
          result_json: string;
        }>`SELECT bot_id, request_digest, result_json FROM ultra_bot_patch_receipts
          WHERE operation_id = ${request.operationId}`;
        if (receipt !== undefined) {
          if (receipt.bot_id !== request.botId || receipt.request_digest !== request.requestDigest)
            return yield* new BotPatchRejected({
              reason: "operation_reused",
              message: "This operation id was already used for a different change.",
            });
          return { ...(yield* decodeReceipt(receipt.result_json)), replayed: true };
        }
        if ((yield* sql`SELECT 1 FROM ultra_bots WHERE id = ${request.botId}`).length === 0)
          return yield* new BotPatchRejected({
            reason: "not_found",
            message: "Bot no longer exists.",
          });
        const old = yield* load(request.botId);
        const currentRevision = old.identity.configRevision ?? 1;
        if (currentRevision !== request.expectedRevision)
          return {
            status: "conflict" as const,
            ...base,
            expectedRevision: request.expectedRevision,
            currentRevision,
          };

        // A link-only change writes no definition, so the caller's grant is checked here too.
        if (request.grant) yield* assertGrant(old.bot, request.grant).pipe(deny);
        const set = yield* resolve(old.bot);
        const clear = new Set(request.clear);
        const patchFields = new Set<BotSavePatchField>([
          ...(Object.keys(set) as BotSavePatchField[]),
          ...clear,
        ]);
        const after =
          patchFields.size === 0
            ? old.bot
            : yield* saveExisting(
                old,
                { ...withCleared(old.bot, clear), ...set },
                patchFields,
                request.grant,
                resume,
              ).pipe(deny);

        const currentLinks = new Map(
          (yield* sql<{ field: string; link_group_id: string }>`
            SELECT field, link_group_id FROM ultra_bot_field_links WHERE bot_id = ${request.botId}`).map(
            (row) => [row.field, row.link_group_id] as const,
          ),
        );
        const linkChangedFields: UltraBotLinkableField[] = [];
        for (const change of request.links) {
          if ((currentLinks.get(change.field) ?? null) === change.linkGroupId) continue;
          linkChangedFields.push(change.field);
          if (change.linkGroupId === null)
            yield* sql`DELETE FROM ultra_bot_field_links
              WHERE bot_id = ${request.botId} AND field = ${change.field}`;
          else
            yield* sql`INSERT INTO ultra_bot_field_links (bot_id, field, link_group_id)
              VALUES (${request.botId}, ${change.field}, ${change.linkGroupId})
              ON CONFLICT (bot_id, field) DO UPDATE SET link_group_id = excluded.link_group_id`;
        }
        linkChangedFields.sort();

        // The definition trigger raises the revision for a value change; a link-only change
        // raises it here, so a concurrent editor of either sees one stale revision.
        const readRevision = sql<{ revision: number }>`
          SELECT revision FROM ultra_bot_identities WHERE bot_id = ${request.botId}`.pipe(
          Effect.map(([row]) => row?.revision ?? currentRevision),
        );
        if ((yield* readRevision) === currentRevision && linkChangedFields.length > 0)
          yield* sql`UPDATE ultra_bot_identities SET revision = revision + 1
            WHERE bot_id = ${request.botId}`;
        const revision = yield* readRevision;
        yield* telemetry.configChanged(old.bot, after, linkChangedFields);

        const now = yield* DateTime.now;
        const result = {
          status: "applied" as const,
          ...base,
          revision,
          changedFields: changedBotFields(old.bot, after),
          linkChangedFields,
          appliedAt: DateTime.formatIso(now),
          replayed: false,
        };
        yield* sql`INSERT INTO ultra_bot_patch_receipts
          (operation_id, bot_id, request_digest, result_json, applied_at)
          VALUES (${request.operationId}, ${request.botId}, ${request.requestDigest},
            ${yield* encodeReceipt(result)}, ${result.appliedAt})`;
        const cutoff = DateTime.formatIso(
          DateTime.subtract(now, { days: PATCH_RECEIPT_RETENTION_DAYS }),
        );
        yield* sql`DELETE FROM ultra_bot_patch_receipts WHERE operation_id IN (
          SELECT operation_id FROM ultra_bot_patch_receipts WHERE applied_at < ${cutoff}
          LIMIT ${PATCH_RECEIPT_PRUNE_LIMIT})`;
        return result;
      }),
    );
    return yield* serialized(request.botId, applied).pipe(
      Effect.catchIf(isPatchRejected, (rejection) =>
        Effect.succeed({
          status: "rejected" as const,
          ...base,
          reason: rejection.reason,
          message: rejection.message,
          ...(rejection.field === undefined ? {} : { field: rejection.field }),
        }),
      ),
      Effect.mapError(wrap),
    );
  });

  /** Removes one Bot and its triggers inside the caller's lock and transaction. */
  const deleteLocked = Effect.fnUntraced(function* (id: string, grant: BotCallerGrant | undefined) {
    if (grant) {
      const { bot } = yield* load(id);
      yield* assertGrant(bot, grant);
    }
    // Startup recovery ends runs a restart left active, and a deleted thread's run never
    // finishes, so neither keeps blocking removal.
    const running = yield* sql`
      SELECT 1 FROM ultra_bot_runs b
      ${botRunHead}
      JOIN orchestration_v2_projection_threads t ON t.thread_id=b.thread_id AND t.deleted_at IS NULL
      WHERE b.bot_id=${id} AND r.status IN ${sql.in(ACTIVE_RUN_STATUSES)} LIMIT 1`;
    if (running.length > 0)
      return yield* error("This Bot is running here. Stop its active runs before removing it.");
    yield* sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE bot_id=${id})`;
    yield* sql`DELETE FROM scheduled_tasks WHERE bot_id=${id}`;
    const deleted = yield* sql`DELETE FROM ultra_bots WHERE id=${id} RETURNING id`;
    if (deleted.length > 0) yield* telemetry.configDeleted(id);
  }, Effect.mapError(wrap));

  /** Creates a normalized Bot inside the caller's lock and transaction. Refusals carry no cause. */
  const createLocked = Effect.fnUntraced(function* (
    bot: UltraBot,
    grant: BotCallerGrant | undefined,
  ) {
    if (grant) yield* assertGrant(bot, grant, { checkTriggers: false });
    const denial = managedRuntimeModeDenial(policy.summary, bot.runtimeMode);
    if (denial) return yield* error(denial);
    if (bot.cloudMode !== undefined) {
      if (!cloudConfigured) return yield* error("Cloud Bots are not configured on this host.");
      const cloudBotError = UltraBotCloud.validateCloudSyncBot({
        botId: bot.id,
        name: bot.name,
        cloudMode: bot.cloudMode,
      });
      if (cloudBotError !== null) return yield* error(cloudBotError);
    }
    if ((yield* sql`SELECT 1 FROM ultra_bots WHERE id=${bot.id} LIMIT 1`).length)
      return yield* error("Bot already exists.");
    if ((yield* sql`SELECT 1 FROM ultra_bot_runs WHERE bot_id=${bot.id} LIMIT 1`).length)
      return yield* error("Bot ID already used.");
    yield* refuseAuto(bot);
    const stored = withFallbackModel(bot, bot.fallbackModelSelection);
    const definition = yield* encodeBot(stored);
    yield* sql`INSERT INTO ultra_bots(id,definition) VALUES(${bot.id},${definition})`;
    yield* telemetry.configChanged(undefined, stored);
  }, Effect.mapError(wrap));

  /** A refusal (no cause) ends the step as rejected; anything else stays a failure. */
  const refusedAsRejection = <A>(
    request: BotMutationRequest,
    effect: Effect.Effect<A, ScheduledTaskError>,
  ): Effect.Effect<A, ScheduledTaskError | BotMutationStop> =>
    effect.pipe(
      Effect.mapError((refusal) =>
        refusal.cause === undefined
          ? BotMutationStop.rejected(request, "refused", refusal.message, "bot")
          : refusal,
      ),
    );

  /**
   * Creates or removes one installation as a versioned step. The receipt commits with the write,
   * so a retried operation id replays its result instead of writing again.
   */
  const mutateBot = Effect.fn("UltraBots.mutateBot")(function* (
    request: BotMutationRequest<Extract<BotMutationStep, { type: "createBot" | "deleteBot" }>>,
  ): Effect.fn.Return<BotMutationResult, ScheduledTaskError> {
    const { step } = request;
    const botId = stepBotId(step);
    const refused = <A>(effect: Effect.Effect<A, ScheduledTaskError>) =>
      refusedAsRejection(request, effect);
    const applied = sql.withTransaction(
      Effect.gen(function* () {
        const receipt = yield* findMutationReceipt(request);
        if (receipt !== undefined) return receipt;
        if (step.type === "createBot") {
          if ((yield* sql`SELECT 1 FROM ultra_bots WHERE id=${botId} LIMIT 1`).length)
            return yield* BotMutationStop.rejected(
              request,
              "already_exists",
              "A Bot with this id already exists.",
              "bot",
            );
          if ((yield* sql`SELECT 1 FROM ultra_bot_runs WHERE bot_id=${botId} LIMIT 1`).length)
            return yield* BotMutationStop.rejected(
              request,
              "already_exists",
              "This Bot id was used by a deleted Bot.",
              "bot",
            );
          yield* refused(createLocked(normalizeBot(withoutAvatarFields(step.bot)), request.grant));
          return yield* recordMutationReceipt(request, {
            botRevision: (yield* readBotRevision(botId)) ?? 1,
          });
        }
        const currentRevision = yield* readBotRevision(botId);
        if (currentRevision === undefined)
          return yield* BotMutationStop.rejected(
            request,
            "not_found",
            "Bot no longer exists.",
            "bot",
          );
        if (currentRevision !== step.expectedRevision)
          return yield* BotMutationStop.conflict(
            request,
            "bot",
            step.expectedRevision,
            currentRevision,
          );
        yield* refused(deleteLocked(botId, request.grant));
        return yield* recordMutationReceipt(request, {});
      }),
    );
    return yield* serialized(
      botId,
      applied.pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    ).pipe(
      Effect.catchIf(isBotMutationStop, (stop) => Effect.succeed(stop.result)),
      Effect.mapError(wrap),
    );
  });

  const command = Effect.fn("UltraBots.command")(function* <E>(
    input: BotCommand,
    resume: (bot: UltraBot) => Effect.Effect<void, E>,
    options?: BotCommandOptions,
  ): Effect.fn.Return<BotCommandResult, unknown> {
    if (input.type === "avatar") {
      return yield* serialized(
        input.id,
        sql.withTransaction(
          Effect.gen(function* () {
            const { bot } = yield* load(input.id);
            const next = nextBotAvatar(
              bot,
              options?.avatarChange ?? input.change,
              options?.avatarAssets ?? new Set(),
              options?.expectedAvatarDraft,
            );
            if (typeof next === "string") return yield* error(next);
            const definition = yield* encodeBot(next);
            yield* sql`UPDATE ultra_bots SET definition=${definition} WHERE id=${bot.id}`;
            return { runs: [], releasedAvatarAssets: releasedAvatarAssets(bot, next) };
          }),
        ),
      );
    }
    if (input.type === "history") {
      const rows = yield* sql<Omit<BotRun, "timedOut"> & { timedOut: number }>`
       SELECT b.message_id AS messageId,b.thread_id AS threadId,COALESCE(NULLIF(b.run_id,''),m.run_id) AS runId,b.assignment,b.trigger_name AS triggerName,b.task_id AS taskId,b.requested_at AS requestedAt,b.mode,r.status,b.timed_out AS timedOut,b.origin
       FROM ultra_bot_runs b
       LEFT JOIN orchestration_v2_projection_messages m ON b.run_id='' AND m.message_id=b.message_id AND m.thread_id=b.thread_id
       LEFT JOIN orchestration_v2_projection_runs r ON COALESCE(NULLIF(b.run_id,''),m.run_id)=r.run_id AND r.thread_id=b.thread_id
       WHERE b.bot_id=${input.id} AND (b.run_id<>'' OR m.run_id IS NOT NULL) ORDER BY b.requested_at DESC,b.rowid DESC LIMIT 50 OFFSET ${input.offset}`;
      return { runs: rows.map((row) => ({ ...row, timedOut: row.timedOut === 1 })) };
    }
    if (options?.invoker !== undefined || options?.requireMcpExposed !== undefined) {
      if (
        input.type !== "run" ||
        options.invoker === undefined ||
        options.requireMcpExposed === undefined ||
        options.grant === undefined
      )
        return yield* error("Invalid MCP Bot invocation.");
      const receipt = yield* wakeWithReceipt(input.id, input.assignment, options.grant, {
        invoker: options.invoker,
        requireMcpExposed: options.requireMcpExposed,
        ...(options.invokerTitle === undefined ? {} : { invokerTitle: options.invokerTitle }),
      });
      return { runs: [], threadId: receipt.threadId, receipt };
    }
    if (input.type === "run" || input.type === "message") {
      if (input.type === "message" && !input.text.trim()) {
        return yield* error("Enter a message for this Bot.");
      }
      // A sender's resend of one request maps to the same message, command and chat ids, so the
      // host replays its first delivery instead of running it again.
      const key =
        input.type === "message" && input.requestId !== undefined && options?.sender !== undefined
          ? yield* botMessageRequestKey(options.sender, input)
          : ((input.type === "run" ? options?.runKey : undefined) ?? (yield* random.uuidV4()));
      return {
        runs: [],
        threadId: yield* wake(
          input.id,
          CommandId.make("bot:" + key),
          MessageId.make("bot-message:" + key),
          input.type === "message" ? input.text : input.assignment,
          undefined,
          options?.grant,
          input.type === "message" ? input : undefined,
        ),
      };
    }
    yield* serialized(
      input.type === "save" ? input.bot.id : input.id,
      sql.withTransaction(
        Effect.gen(function* () {
          if (input.type === "delete") return yield* deleteLocked(input.id, options?.grant);
          if (input.type === "setEnabled") {
            const { bot } = yield* load(input.id);
            if (options?.grant) yield* assertGrant(bot, options.grant);
            if (input.enabled) {
              if (bot.cloudMode !== undefined && !cloudConfigured)
                return yield* error("Cloud Bots are not configured on this host.");
              const denial = managedRuntimeModeDenial(policy.summary, bot.runtimeMode);
              if (denial) return yield* error(denial);
            }
            const nextBot = { ...bot, enabled: input.enabled };
            const definition = yield* encodeBot(nextBot);
            if (!bot.enabled && input.enabled) yield* resume(nextBot);
            yield* sql`UPDATE ultra_bots SET definition=${definition} WHERE id=${input.id}`;
            yield* telemetry.configChanged(bot, nextBot);
            return;
          }
          // Avatar files are adopted only through the `avatar` command.
          const bot = normalizeBot(withoutAvatarFields(input.bot));
          if (input.create) {
            yield* createLocked(bot, options?.grant);
          } else {
            const old = yield* load(bot.id);
            const effectiveBot = yield* saveExisting(
              old,
              bot,
              options?.patchFields,
              options?.grant,
              resume,
            );
            yield* telemetry.configChanged(old.bot, effectiveBot);
          }
        }),
      ),
    );
    return { runs: [] };
  }, Effect.mapError(wrap));
  return {
    command,
    patch,
    mutateBot,
    load,
    list,
    authority,
    wake,
    wakeWithReceipt,
    expire,
    reconcileMcpCompletions,
    withBotLock,
    catalog,
    sweepTelemetry: telemetry.sweepTerminalRuns,
  };
});

export type UltraBotStore = Effect.Success<typeof makeBots>;
