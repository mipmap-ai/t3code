import {
  BOT_CONFIG_PATCH_VERSION,
  BOT_FLEET_VERSION,
  BOT_MUTATION_VERSION,
  type BotCommand,
  type BotConfigPatchResult,
  type BotMutationApplied,
  type BotMutationResult,
  type BotMutationStep,
  type UltraBot,
  CommandId,
  MessageId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  type ProjectId,
  ScheduledTask,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  ScheduledTaskWebhookDeliveryId,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskDeleteResult,
  type ScheduledTaskGetWebhookDeliveryInput,
  type ScheduledTaskGetWebhookDeliveryResult,
  type ScheduledTaskListWebhookDeliveriesInput,
  type ScheduledTaskListWebhookDeliveriesResult,
  type ScheduledTaskRotateWebhookTokenInput,
  type ScheduledTaskWebhookDeliveryOutcome,
  type ScheduledTaskWebhookFilter,
  type ScheduledTaskListResult,
  type ScheduledTaskMutationResult,
  type ScheduledTaskRunNowInput,
  type ScheduledTaskRunNowResult,
  type ScheduledTaskSetEnabledInput,
  type ScheduledTaskThreadMode,
  type ScheduledTaskUpsertInput,
  managedPolicyDeniedMessage,
  scheduledTaskEffectiveSendMode,
  scheduledTaskThreadMode,
  managedRuntimeModeDenial,
} from "@t3tools/contracts";
import {
  makeBots,
  botGrantDenial,
  canManageTrigger,
  taskGrantDenial,
  type BotCallerGrant,
  type BotCommandOptions,
  type BotConfigPatchRequest,
  type BotPatchResolver,
  type BotCommandResult,
  type BotRunGrant,
  type ScheduledTaskDeleteOptions,
  type ScheduledTaskUpsertOptions as UltraBotUpsertOptions,
} from "./UltraBots.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import {
  type BotMutationRequest,
  BotMutationStop,
  findMutationReceipt,
  isBotMutationStop,
  mutationBase,
  readBotRevision,
  recordMutationReceipt,
} from "./botMutations.ts";
import * as UltraBotCloud from "./UltraBotCloud.ts";
import {
  appendEventDetailsToPrompt,
  createEventTriggerGuardStore,
  type UltraBotEventDispatch,
  formatEventDetails,
} from "./UltraEventTriggers.ts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import * as Fiber from "effect/Fiber";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { isUnsignedWebhookTrigger } from "@t3tools/shared/botReadiness";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as Duration from "effect/Duration";
import * as Metric from "effect/Metric";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Metrics from "../observability/Metrics.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorThreadMovedError,
} from "../orchestration-v2/Orchestrator.ts";
import { userFacingDispatchErrorMessage } from "../orchestration-v2/UserFacingErrors.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  nextScheduledRunAt,
} from "./Schedule.ts";
import {
  redactHeaders,
  redactQuery,
  renderWebhookPrompt,
  type WebhookRequest,
} from "./webhookTemplate.ts";
import {
  acceptWebhookDedupe,
  acceptImmediateWebhookDedupe,
  releaseWebhookReplay,
  decodePendingTask,
  encodePendingTask,
  decodePendingRequest,
  dedupeError,
} from "./webhookDedupe.ts";
import { describeFailedWebhookFilter, findFailedWebhookFilter } from "./webhookFilter.ts";
import { constantTimeEquals, verifyWebhookSignature } from "./webhookVerification.ts";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import { routineSpan } from "@t3tools/shared/observability";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

export interface ScheduledTaskUpsertOptions extends UltraBotUpsertOptions {
  /** For updates where the caller omitted `schedule`, preserve live `latestTask.schedule` and stored webhook credentials inside the write transaction. */
  readonly preserveSchedule?: boolean;
}

export type { BotCallerGrant, BotCommandOptions, BotRunGrant, ScheduledTaskDeleteOptions };

/** The task a create carrying this idempotency key writes, and rewrites when the key is replayed. */
/** Checks and receipt that run inside a trigger write's transaction, under the caller's Bot lock. */
interface TriggerWriteGuard {
  readonly beforeWrite: Effect.Effect<void, TriggerWriteGuardError>;
  readonly afterWrite: Effect.Effect<void, TriggerWriteGuardError>;
}
type TriggerWriteGuardError = BotMutationStop | SqlError.SqlError | Schema.SchemaError;

export const scheduledTaskIdForCommand = (commandId: CommandId) =>
  ScheduledTaskId.make(`scheduled-task:${commandId}`);
const directRunFireKey = (taskId: ScheduledTaskId, startedAt: DateTime.DateTime, trigger: string) =>
  `${taskId}:${DateTime.toEpochMillis(startedAt)}:${trigger}`;
const isScheduledTaskError = Schema.is(ScheduledTaskError);
const isOrchestratorDispatchError = Schema.is(OrchestratorDispatchError);
const isThreadLaunchError = Schema.is(ThreadLaunchService.ThreadLaunchError);
const isOrchestratorThreadMovedError = Schema.is(OrchestratorThreadMovedError);
const PROMPT_TOO_LONG = "The filled-in prompt is too long.";
const UNSIGNED_FULL_ACCESS_WEBHOOK =
  "A Bot with full access needs a signed webhook. Set schedule.signature with a secretRef from request_secret, or lower the Bot's runtimeMode.";
const GATE_TIMEOUT = "60 seconds";
const WEBHOOK_DELIVERY_RETENTION = 50;
const WEBHOOK_DEDUPE_DELIVERY_RETENTION = 20;
const WEBHOOK_FILTERED_DELIVERY_RETENTION = 20;
const WEBHOOK_DEDUPE_LOG_PER_MINUTE = 10;
const WEBHOOK_FILTERED_LOG_PER_MINUTE = 10;
const WEBHOOK_DELIVERY_LOG_BODY_LIMIT = 64 * 1024;
const WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT = 64 * 1024;
const loggedWebhookPrompt = (prompt: string) =>
  prompt.slice(
    0,
    splitsSurrogatePair(prompt, WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT)
      ? WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT - 1
      : WEBHOOK_DELIVERY_LOG_PROMPT_LIMIT,
  );
const WEBHOOK_MAX_QUEUED_PER_TASK = 20;
// Enforce the relay's per-task/minute limit here too; tunnel hostnames are public.
const WEBHOOK_RATE_LIMIT_PER_MINUTE = 60;
const LEGACY_DELIVERY_OUTCOMES: ReadonlySet<string> = new Set([
  "accepted",
  "dispatch_failed",
  "rejected_signature",
  "disabled",
  "rate_limited",
  "expired",
]);

interface WebhookOrigin {
  readonly relayHookBaseUrl: string | null;
}

const ENDPOINT_KEY = /^[0-9a-f]{16}$/;

export function relayHookBaseUrl(input: {
  readonly relayUrl: string;
  readonly tunnelName: string | undefined;
}): string | null {
  const endpointKey = input.tunnelName?.split("-").at(-1);
  const relayUrl = input.relayUrl.replace(/\/+$/, "");
  if (relayUrl === "" || endpointKey === undefined || !ENDPOINT_KEY.test(endpointKey)) {
    return null;
  }
  return `${relayUrl}/v1/hooks/${endpointKey}`;
}

export class ScheduledTaskWebhookOrigin extends Context.Reference<Effect.Effect<WebhookOrigin>>(
  "t3/scheduledTasks/ScheduledTaskWebhookOrigin",
  {
    defaultValue: () => Effect.succeed({ relayHookBaseUrl: null }),
  },
) {}

class WebhookDeliverySkipped extends Schema.TaggedError<WebhookDeliverySkipped>()(
  "WebhookDeliverySkipped",
  { reason: Schema.String },
) {}

class CloudDispatchFenced extends Schema.TaggedError<CloudDispatchFenced>()("CloudDispatchFenced", {
  kind: Schema.Literals(["lease_lost", "stale_sync", "ineligible"]),
  reason: Schema.String,
  shouldFailoverNack: Schema.optional(Schema.Boolean),
  ackOutcome: Schema.optional(Schema.Literals(["disabled", "skipped"])),
  cause: Schema.optional(Schema.Defect()),
}) {}

const isCloudDispatchFenced = Schema.is(CloudDispatchFenced);

interface CloudDispatchFence {
  readonly dispatchId: string;
  readonly guardPreLaunch: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | CloudDispatchFenced, R>;
  readonly confirmExecutor: Effect.Effect<void, CloudDispatchFenced>;
  readonly verifyBeforeCommit: Effect.Effect<void, CloudDispatchFenced>;
  readonly verifyInsideAdmissionTx: Effect.Effect<void, CloudDispatchFenced>;
}

interface RateWindow {
  readonly accepted: ReadonlyArray<{ readonly at: number }>;
  readonly rejectedLogged: boolean;
}

export interface WebhookTriggerRequest extends WebhookRequest {
  readonly hookId: string;
  readonly token: string;
  readonly body: Uint8Array;
  readonly relayDeliveryId?: string;
  readonly receivedAt?: string;
}

export type WebhookDeliveryOutcome =
  | "accepted"
  | "duplicate"
  | "coalesced"
  | "prompt_too_long"
  | "queue_full"
  | "rate_limited"
  | "disabled"
  | "rejected_signature"
  | "expired"
  | "filtered"
  | "not_found"
  | "blocked_by_policy"
  | "error";

export type WebhookTriggerResult =
  | {
      readonly _tag: "accepted";
      readonly deliveryId: ScheduledTaskWebhookDeliveryId;
      readonly outcome: "accepted" | "duplicate" | "coalesced" | "prompt_too_long" | "filtered";
    }
  | { readonly _tag: "not_found" }
  | { readonly _tag: "rejected_signature" }
  | { readonly _tag: "disabled" }
  | { readonly _tag: "blocked_by_policy" }
  | {
      readonly _tag: "rate_limited";
      readonly outcome: "rate_limited" | "queue_full";
    }
  | { readonly _tag: "expired" };

const webhookFilters = (filters: ReadonlyArray<ScheduledTaskWebhookFilter> | undefined) =>
  filters?.length ? { filters } : {};

const normalizeWebhookDedupe = (
  dedupe:
    | {
        readonly replayKey?: string | undefined;
        readonly coalesceKey?: string | undefined;
        readonly coalesceWindowSeconds?: number | undefined;
      }
    | undefined,
) =>
  dedupe === undefined ||
  (dedupe.replayKey === undefined &&
    dedupe.coalesceKey === undefined &&
    dedupe.coalesceWindowSeconds === undefined)
    ? {}
    : { dedupe };

const decodeTask = Schema.decodeUnknownEffect(ScheduledTask);
const decodeTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeScheduleJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.schedule),
);
const decodeWorkspaceStrategyJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.workspaceStrategy),
);
const decodeModelSelectionJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ScheduledTask.fields.modelSelection),
);
const HeadersJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const MissingFieldsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeHeadersJson = Schema.decodeUnknownOption(HeadersJson);
const decodeMissingFieldsJson = Schema.decodeUnknownOption(MissingFieldsJson);
const encodeHeadersJson = Schema.encodeSync(HeadersJson);
const encodeMissingFieldsJson = Schema.encodeSync(MissingFieldsJson);

/**
 * Clients that predate thread modes send none, and may send a thread loaded before the first run
 * bound one. An edit keeps the stored mode; binding a thread to a new-thread task continues it.
 */
function resolveThreadMode(
  input: Pick<ScheduledTaskUpsertInput, "threadId" | "threadMode">,
  existing: Pick<ScheduledTask, "threadId" | "threadMode"> | null,
): ScheduledTaskThreadMode {
  if (input.threadMode !== undefined) return input.threadMode;
  const stored = existing === null ? "new_thread" : scheduledTaskThreadMode(existing);
  return stored === "new_thread" && input.threadId != null ? "continue" : stored;
}

interface ScheduledTaskRow {
  readonly task_id: string;
  readonly title: string;
  readonly prompt: string;
  readonly enabled: number;
  readonly schedule_json: string;
  readonly project_id: string;
  readonly thread_id: string | null;
  readonly thread_mode: string;
  readonly send_mode: string;
  readonly workspace_strategy_json: string;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly interaction_mode: string;
  readonly created_by: string;
  readonly creation_source: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly next_run_at: string | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string;
  readonly last_run_error: string | null;
  readonly last_run_queued: number;
  readonly pending_outcome_message_id: MessageId | null;
  readonly run_count: number;
  readonly bot_id: string | null;
  readonly creator_bot_id: string | null;
  readonly gate_script: string | null;
  readonly webhook_token: string | null;
  readonly webhook_secret: string | null;
  /** Selected by list and lookup reads only. */
  readonly revision?: number | null;
}

interface WebhookDeliverySummaryRow {
  readonly delivery_id: string;
  readonly task_id: string;
  readonly received_at: string;
  readonly method: string;
  readonly headers_json: string;
  readonly body_bytes: number;
  readonly outcome: string;
  readonly signature_verified: number;
  readonly missing_fields_json: string;
  readonly pending_window: number;
  readonly error: string | null;
}

interface WebhookDeliveryRow extends WebhookDeliverySummaryRow {
  readonly query: string;
  readonly body: string;
  readonly body_truncated: number;
  readonly rendered_prompt: string | null;
}

export class ScheduledTaskService extends Context.Service<
  ScheduledTaskService,
  {
    readonly botCommand: (
      input: BotCommand,
      options?: BotCommandOptions,
    ) => Effect.Effect<BotCommandResult, ScheduledTaskError>;
    /** A revision-guarded patch of one Bot; see `UltraBots.patch`. */
    readonly patchBot: (
      request: BotConfigPatchRequest,
      resolve: BotPatchResolver,
    ) => Effect.Effect<BotConfigPatchResult, ScheduledTaskError>;
    /** One versioned Bot or trigger step with a durable receipt; see `BotMutationInput`. */
    readonly mutate: (
      request: BotMutationRequest,
    ) => Effect.Effect<BotMutationResult, ScheduledTaskError>;
    readonly botAuthority: (
      threadId: ThreadId,
      task?: ScheduledTask,
    ) => Effect.Effect<UltraBot | undefined, ScheduledTaskError>;
    readonly list: () => Effect.Effect<ScheduledTaskListResult, ScheduledTaskError>;
    readonly find: (id: ScheduledTaskId) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    /** Like `find`, but waits out a run in progress so `nextRunAt` reflects its completion. */
    readonly findSettled: (
      id: ScheduledTaskId,
    ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
    readonly subscribeList: () => Stream.Stream<ScheduledTaskListResult, ScheduledTaskError>;
    readonly upsert: (
      input: ScheduledTaskUpsertInput,
      creatorBotId?: string,
      options?: ScheduledTaskUpsertOptions,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly setEnabled: (
      input: ScheduledTaskSetEnabledInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly delete: (
      input: ScheduledTaskDeleteInput,
      options?: ScheduledTaskDeleteOptions,
    ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
    /** Deletes only tasks that still target this thread, including their webhook deliveries. */
    readonly deleteForThread: (threadId: ThreadId) => Effect.Effect<void, ScheduledTaskError>;
    /** Points tasks bound to these threads at the project the threads moved to. */
    readonly moveThreadTasks: (input: {
      readonly threadIds: ReadonlyArray<ThreadId>;
      readonly projectId: ProjectId;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** Tells list subscribers that tasks followed their threads to another project. */
    readonly announceThreadMoves: Effect.Effect<void>;
    /** The dispatched thread, or null if dispatch failed; leaves the task's binding unchanged. */
    readonly runNow: (
      input: ScheduledTaskRunNowInput,
    ) => Effect.Effect<
      ScheduledTaskRunNowResult & { readonly threadId: ThreadId | null },
      ScheduledTaskError
    >;
    readonly rotateWebhookToken: (
      input: ScheduledTaskRotateWebhookTokenInput,
    ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
    readonly listWebhookDeliveries: (
      input: ScheduledTaskListWebhookDeliveriesInput,
    ) => Effect.Effect<ScheduledTaskListWebhookDeliveriesResult, ScheduledTaskError>;
    readonly getWebhookDelivery: (
      input: ScheduledTaskGetWebhookDeliveryInput,
    ) => Effect.Effect<ScheduledTaskGetWebhookDeliveryResult, ScheduledTaskError>;
    /** Verifies, logs and dispatches; returns after logging while the run continues in the background. */
    readonly triggerWebhook: (
      request: WebhookTriggerRequest,
    ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;
    readonly triggerEvent: (
      dispatch: UltraBotEventDispatch,
    ) => Effect.Effect<{ readonly triggered: number; readonly skipped: number }>;
  }
>()("t3/scheduledTasks/ScheduledTaskService") {}

function taskError(message: string, input?: { taskId?: ScheduledTaskId; cause?: unknown }) {
  return new ScheduledTaskError({
    message,
    ...(input?.taskId === undefined ? {} : { taskId: input.taskId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function iso(value: DateTime.DateTime): string {
  return DateTime.formatIso(DateTime.toUtc(value));
}

const RUN_OUTCOME_WAIT_MS = 24 * 60 * 60 * 1_000;
const HELD_OCCURRENCE_ERROR =
  "A previous occurrence is held in the thread queue. Resume or remove it to run this task again.";
const UNSUCCESSFUL_RUN_ERRORS = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
} as const;
const localNow = DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);

function nextRunAt(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  from: DateTime.DateTime,
  intervalDueAt?: string | null,
): string | null {
  if (!task.enabled) return null;
  // Decoded intervals can overflow DateTime; unrepresentable occurrences have no next run.
  try {
    // An interval keeps the cadence of the slot that was due.
    const dueAt =
      task.schedule.type === "interval" && intervalDueAt != null
        ? Option.getOrUndefined(DateTime.make(intervalDueAt))
        : undefined;
    const next = nextScheduledRunAt(task.schedule, from, dueAt);
    return next !== null && Number.isFinite(DateTime.toEpochMillis(next)) ? iso(next) : null;
  } catch {
    return null;
  }
}

/**
 * Next run after a run that started at `lastRunAt`. A one-time task counts from that
 * start, so a manual run that began before its time does not use it up. The others
 * never count from before it: a wall clock that steps back mid-run (WSL2 does) would
 * otherwise hand out the slot that just fired again.
 */
function nextRunAfterRun(
  task: Pick<ScheduledTask, "enabled" | "schedule" | "lastRunAt">,
  now: DateTime.Zoned,
  intervalDueAt?: string | null,
): string | null {
  const startedAt = task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
  if (Option.isNone(startedAt)) return nextRunAt(task, now, intervalDueAt);
  return nextRunAt(
    task,
    task.schedule.type === "once"
      ? startedAt.value
      : DateTime.max(DateTime.setZone(startedAt.value, now.zone), now),
    intervalDueAt,
  );
}

/** An enabled one-time task with a past time would never run, so saving it is an error. */
function requireFutureOnce(
  task: Pick<ScheduledTask, "enabled" | "schedule">,
  now: DateTime.DateTime,
  taskId: ScheduledTaskId,
) {
  return task.enabled && task.schedule.type === "once" && nextRunAt(task, now) === null
    ? taskError("The run time has passed. Pick a time in the future.", { taskId })
    : Effect.void;
}

function errorMessage(error: unknown): string {
  const failure = Cause.isCause(error) ? Cause.squash(error) : error;
  return failure instanceof Error ? failure.message : String(failure);
}

function dispatchErrorMessage(cause: Cause.Cause<unknown>): string {
  const failure = Cause.squash(cause);
  // Direct orchestration refusals are user-facing; nested defects can contain private data.
  if (isOrchestratorDispatchError(failure) && typeof failure.cause === "string") {
    return userFacingDispatchErrorMessage(failure.cause) ?? errorMessage(failure);
  }
  // A launch's string causes are its own short reasons, such as "Project no longer exists.";
  // its message only names the command id and step.
  if (isThreadLaunchError(failure) && typeof failure.cause === "string") {
    return failure.cause;
  }
  return errorMessage(failure);
}

/** A thread that moved to another environment refuses every later run here too. */
function threadMovedAway(cause: Cause.Cause<unknown>): boolean {
  const failure = Cause.squash(cause);
  return isOrchestratorThreadMovedError(failure) && failure.state === "departed";
}

function webhookPath(taskId: string, token: string): string {
  return `${WEBHOOK_ROUTE_PREFIX}/${encodeURIComponent(taskId)}/${token}`;
}

function webhookEndpoint(
  row: Pick<ScheduledTaskRow, "task_id" | "bot_id" | "webhook_token" | "webhook_secret">,
  origin: WebhookOrigin | null,
  cloudBotIds: ReadonlySet<string> | null = null,
  cloudOrigin: string | null = null,
): ScheduledTask["webhook"] {
  if (row.webhook_token === null) return undefined;
  const isCloudBot = row.bot_id !== null && cloudBotIds !== null && cloudBotIds.has(row.bot_id);
  const base = isCloudBot
    ? cloudOrigin === null
      ? null
      : `${cloudOrigin}/v1/hooks`
    : (origin?.relayHookBaseUrl ?? null);
  return {
    path: webhookPath(row.task_id, row.webhook_token),
    url: base === null ? null : `${base}/${encodeURIComponent(row.task_id)}/${row.webhook_token}`,
    hasSecret: row.webhook_secret !== null,
  };
}

// Runs per task row; list and lookup operations already own the span.
const decodeRow = Effect.fnUntraced(
  function* (
    row: ScheduledTaskRow,
    origin: WebhookOrigin | null = null,
    cloudBotIds: ReadonlySet<string> | null = null,
    cloudOrigin: string | null = null,
  ) {
    const schedule = yield* decodeScheduleJson(row.schedule_json);
    const webhook =
      schedule.type === "webhook"
        ? webhookEndpoint(row, origin, cloudBotIds, cloudOrigin)
        : undefined;
    const workspaceStrategy = yield* decodeWorkspaceStrategyJson(row.workspace_strategy_json);
    const modelSelection = yield* decodeModelSelectionJson(row.model_selection_json);
    return yield* decodeTask({
      id: row.task_id,
      ...(row.bot_id == null ? {} : { botId: row.bot_id }),
      ...(row.creator_bot_id == null ? {} : { creatorBotId: row.creator_bot_id }),
      title: row.title,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      schedule,
      projectId: row.project_id,
      threadId: row.thread_id,
      threadMode: row.thread_mode,
      sendMode: row.send_mode,
      workspaceStrategy,
      modelSelection,
      runtimeMode: row.runtime_mode,
      interactionMode: row.interaction_mode,
      createdBy: row.created_by,
      creationSource: row.creation_source,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      nextRunAt: row.next_run_at,
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status,
      lastRunError: row.last_run_error,
      ...(row.last_run_queued === 1 ? { lastRunQueued: true } : {}),
      ...(row.pending_outcome_message_id === null ? {} : { lastRunInProgress: true }),
      runCount: row.run_count,
      ...(row.gate_script === null ? {} : { gateScript: row.gate_script }),
      ...(webhook === undefined ? {} : { webhook }),
      ...(row.revision == null ? {} : { revision: row.revision }),
    });
  },
  (effect, row, _origin?, _cloudBotIds?, _cloudOrigin?) =>
    effect.pipe(
      Effect.mapError((cause) => {
        const taskId = decodeTaskId(row.task_id);
        return taskError("Could not decode schedule task row.", {
          ...(Option.isSome(taskId) ? { taskId: taskId.value } : {}),
          cause,
        });
      }),
    ),
);

export const listDueTasks = Effect.fn("ScheduledTaskService.listDueTasks")(function* (
  now: DateTime.DateTime,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ScheduledTaskRow>`
    SELECT * FROM scheduled_tasks
    WHERE enabled = 1
      AND (bot_id IS NULL OR bot_id IN (
        SELECT id FROM ultra_bots
        WHERE json_extract(definition,'$.enabled')=1
          AND json_extract(definition,'$.cloudMode') IS NULL
      ))
      AND next_run_at IS NOT NULL
      AND next_run_at <= ${iso(now)} AND last_run_status <> 'running'
    ORDER BY next_run_at ASC, task_id ASC
  `.pipe(NodeSqliteClient.readOnly);
  const tasks: ScheduledTask[] = [];
  for (const row of rows) {
    const decoded = yield* Effect.result(decodeRow(row));
    if (Result.isSuccess(decoded)) {
      const task = decoded.success;
      if (task.nextRunAt === null) continue;
      const dueAt = DateTime.make(task.nextRunAt);
      if (Option.isNone(dueAt)) {
        yield* Effect.logWarning("Skipping schedule task row with invalid next_run_at", {
          taskId: row.task_id,
        });
      } else if (DateTime.isLessThanOrEqualTo(dueAt.value, now)) {
        // Expanded years such as +010000 sort before ordinary ISO dates in SQLite.
        tasks.push(task);
      }
    } else {
      yield* Effect.logWarning("Skipping undecodable schedule task row", {
        taskId: row.task_id,
        cause: decoded.failure,
      });
    }
  }
  return tasks;
});

export const layer = Layer.effect(
  ScheduledTaskService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const random = yield* SecureRandom.SecureRandom;
    const digest = yield* Digest.Digest;
    const mac = yield* Mac.Mac;
    const bots = yield* makeBots;
    const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
    const threadManagement = yield* ThreadManagementService.ThreadManagementService;
    const serviceScope = yield* Effect.scope;
    // Every outcome write names its own run, so a newer run's watch replaces the task's last one.
    // A steering task would otherwise leave one watch per occurrence on a turn that never ends.
    const outcomeWatches = yield* FiberMap.make<ScheduledTaskId>();
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const secretRequests = yield* SecretRequests.SecretRequests;
    const scheduler = yield* Scheduler.Scheduler;
    const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
    const cloud = yield* UltraBotCloud.UltraBotCloud;
    const resources = yield* Effect.serviceOption(HostResources);
    const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
    const processRunner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
    const eventTriggerGuards = createEventTriggerGuardStore();
    const runningEventTaskIds = new Set<ScheduledTaskId>();
    const pendingDelayedEventFibers = new Map<
      ScheduledTaskId,
      { readonly fiber: Fiber.Fiber<void, never>; readonly botId: string | undefined }
    >();

    const cancelPendingEventTrigger = Effect.fnUntraced(function* (
      taskId: ScheduledTaskId,
      clearGuards = false,
    ) {
      const pending = pendingDelayedEventFibers.get(taskId);
      if (pending !== undefined) {
        pendingDelayedEventFibers.delete(taskId);
        yield* Fiber.interrupt(pending.fiber);
      }
      if (clearGuards || pending !== undefined) {
        eventTriggerGuards.clear(taskId);
      }
    });

    const cancelPendingEventTriggersForBot = Effect.fnUntraced(function* (
      botId: string,
      clearGuards = false,
    ) {
      const matching: Array<ScheduledTaskId> = [];
      for (const [taskId, pending] of pendingDelayedEventFibers) {
        if (pending.botId === botId) matching.push(taskId);
      }
      for (const taskId of matching) {
        yield* cancelPendingEventTrigger(taskId, clearGuards);
      }
    });
    // Scratch, and a plain folder holding no repository, cannot hold a worktree; a plain
    // folder that holds repositories gets a task folder, as a hand-started thread does.
    // Checked at fire time too: rows saved before this fallback, or whose folder has
    // since changed, still carry a worktree strategy.
    const resolveWorkspaceStrategy = Effect.fn("ScheduledTaskService.resolveWorkspaceStrategy")(
      function* (projectId: ProjectId, strategy: ScheduledTask["workspaceStrategy"]) {
        if (strategy.type !== "worktree") return strategy;
        if (yield* managedFolders.isScratchProject(projectId)) return { type: "root" } as const;
        if ((strategy.repositories ?? []).length > 0) return strategy;
        if (!(yield* threadLaunch.isNonGitProject(projectId))) return strategy;
        const resolved = yield* threadLaunch
          .resolveClientWorkspaceStrategy({ projectId, workspaceStrategy: strategy })
          .pipe(Effect.orElseSucceed(() => strategy));
        return resolved.type === "root" ? resolved : strategy;
      },
    );
    const webhookPolicyOrganization = ManagedPolicy.deniedBy(managedPolicy, "webhookTasks");
    // Existing webhook tasks stay stored but report why they do not run.
    const webhookPolicyBlock =
      webhookPolicyOrganization === undefined
        ? undefined
        : managedPolicyDeniedMessage(webhookPolicyOrganization, "webhook tasks");
    const withPolicy = (task: ScheduledTask): ScheduledTask =>
      webhookPolicyBlock !== undefined && task.schedule.type === "webhook"
        ? { ...task, blockedByPolicy: webhookPolicyBlock }
        : task;
    const webhookPermits = yield* Ref.make<ReadonlyMap<ScheduledTaskId, Semaphore.Semaphore>>(
      new Map(),
    );
    // Include creation time so late deliveries cannot decrement a recreated task's count.
    const webhookQueued = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
    const webhookRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(new Map());
    const webhookRejectedRateWindows = yield* Ref.make<ReadonlyMap<ScheduledTaskId, RateWindow>>(
      new Map(),
    );
    const webhookDedupeLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const pendingInFlight = yield* Ref.make<ReadonlySet<string>>(new Set());
    const activeCloudWebhookDeliveries = yield* Ref.make<ReadonlySet<string>>(new Set());
    const webhookFilteredLogWindows = yield* Ref.make<
      ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>
    >(new Map());
    const activeRuns = yield* Ref.make<ReadonlySet<ScheduledTaskId>>(new Set());
    // Notifications re-emit the full list; slow subscribers need only the newest dirty signal.
    const changesPubSub = yield* PubSub.sliding<void>(1);
    const dueTasks = DueHint.make();
    const pendingWebhooks = DueHint.make();
    // Every scheduled_tasks write that can change next_run_at, enabled or run state notifies.
    const notifyChanged = dueTasks.invalidate.pipe(
      Effect.andThen(PubSub.publish(changesPubSub, undefined)),
      Effect.asVoid,
    );

    const selectAllRows = () =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        bot_id,creator_bot_id,gate_script,
        webhook_token,
        webhook_secret,
        (SELECT revision FROM scheduled_task_revisions r WHERE r.task_id = scheduled_tasks.task_id) AS revision
      FROM scheduled_tasks
      -- Not updated_at: toggles, runs and edits rewrite it, and clients render
      -- this order as-is, so rows would move under the pointer.
      ORDER BY created_at DESC, task_id ASC
    `.pipe(NodeSqliteClient.readOnly);

    const loadCloudBotIds = () =>
      sql<{ id: string }>`
        SELECT id FROM ultra_bots WHERE json_extract(definition,'$.cloudMode') IS NOT NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => new Set(rows.map((r) => r.id))),
        Effect.mapError((cause) => taskError("Could not load cloud Bots.", { cause })),
      );

    interface CloudRuntimeState {
      readonly lastSyncAtMs: number;
      readonly lastSyncOk: boolean;
      readonly lastSyncedTimeZone: string | null;
      readonly lastPollAtMs: number;
      readonly quarantinedIntentRevisions: ReadonlyMap<string, number>;
    }

    const cloudRuntime = yield* Ref.make<CloudRuntimeState>({
      lastSyncAtMs: 0,
      lastSyncOk: false,
      lastSyncedTimeZone: null,
      lastPollAtMs: 0,
      quarantinedIntentRevisions: new Map(),
    });
    const triggerCloudSyncRef = yield* Ref.make<Effect.Effect<void>>(Effect.void);

    const wakeCloudSync = () =>
      cloud === null ? Effect.void : Effect.flatten(Ref.get(triggerCloudSyncRef));

    const recordCloudSecretChangedIntentInTx = (taskId: string) =>
      sql`
        UPDATE ultra_bot_cloud_sync_meta SET revision = revision + 1 WHERE singleton = 1
      `.pipe(
        Effect.andThen(
          sql`
            INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
            VALUES (
              'task',
              ${taskId},
              'secret_changed',
              (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1)
            )
            ON CONFLICT (entity_type, entity_id, intent)
            DO UPDATE SET revision = excluded.revision
          `,
        ),
        Effect.asVoid,
      );

    const listRows = Effect.fn("ScheduledTaskService.listRows")(function* () {
      const [rows, origin, cloudBotIds] = yield* Effect.all([
        selectAllRows(),
        readWebhookOrigin,
        loadCloudBotIds(),
      ]);
      const cloudOrigin = cloud?.origin ?? null;
      return yield* Effect.forEach(
        rows,
        (row) => decodeRow(row, origin, cloudBotIds, cloudOrigin).pipe(Effect.map(withPolicy)),
        { concurrency: 1 },
      );
    });

    const getRowInTx = (id: ScheduledTaskId) =>
      sql<ScheduledTaskRow>`
      SELECT
        task_id,
        title,
        prompt,
        enabled,
        schedule_json,
        project_id,
        thread_id,
        thread_mode,
        send_mode,
        workspace_strategy_json,
        model_selection_json,
        runtime_mode,
        interaction_mode,
        created_by,
        creation_source,
        created_at,
        updated_at,
        next_run_at,
        last_run_at,
        last_run_status,
        last_run_error,
        last_run_queued,
        pending_outcome_message_id,
        run_count,
        bot_id,creator_bot_id,gate_script,
        webhook_token,
        webhook_secret,
        (SELECT revision FROM scheduled_task_revisions r WHERE r.task_id = scheduled_tasks.task_id) AS revision
      FROM scheduled_tasks
      WHERE task_id = ${id}
    `;

    const getRows = (id: ScheduledTaskId) => getRowInTx(id).pipe(NodeSqliteClient.readOnly);

    const findTaskWithOutcome = Effect.fn("ScheduledTaskService.findTask")(function* (
      id: ScheduledTaskId,
      knownOrigin?: WebhookOrigin | null,
    ) {
      const rows = yield* getRows(id).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );
      const row = rows[0];
      if (row === undefined) return null;
      const [origin, cloudBotIds] = yield* Effect.all([
        knownOrigin === undefined ? readWebhookOrigin : Effect.succeed(knownOrigin),
        row.bot_id === null ? Effect.succeed(null) : loadCloudBotIds(),
      ]);
      return {
        task: withPolicy(yield* decodeRow(row, origin, cloudBotIds, cloud?.origin ?? null)),
        pendingMessageId: row.pending_outcome_message_id,
      };
    });

    const findTask = (id: ScheduledTaskId, origin?: WebhookOrigin | null) =>
      findTaskWithOutcome(id, origin).pipe(Effect.map((found) => found?.task ?? null));

    // A run's turn can finish before runTask records it, so wait for the completion write.
    const findSettled = Effect.fn("ScheduledTaskService.findSettled")(function* (
      id: ScheduledTaskId,
    ) {
      // Subscribe before reading so a write between the read and the wait still wakes it.
      const subscription = yield* PubSub.subscribe(changesPubSub);
      while (true) {
        const task = yield* findTask(id);
        if (task?.lastRunStatus !== "running") return task;
        yield* PubSub.take(subscription);
      }
    }, Effect.scoped);

    const findWebhookCredentials = (id: ScheduledTaskId) =>
      getRows(id).pipe(
        Effect.map((rows) =>
          rows[0] === undefined
            ? null
            : { token: rows[0].webhook_token, secret: rows[0].webhook_secret },
        ),
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: id, cause }),
        ),
      );

    const newWebhookToken = random.randomBytes(32).pipe(
      Effect.map((bytes) => Buffer.from(bytes).toString("base64url")),
      Effect.mapError((cause) => taskError("Could not generate webhook token.", { cause })),
    );

    const loadTask = Effect.fn("ScheduledTaskService.loadTask")(function* (id: ScheduledTaskId) {
      const task = yield* findTask(id);
      if (task === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      return task;
    });

    // Run transitions own run-state columns; settings saves must not overwrite them.
    // Check existence in the write so edits cannot undo concurrent deletion, and
    // requireAbsent creates cannot overwrite a concurrent create with the same id.
    const saveTask = (
      task: ScheduledTask,
      requireExisting: boolean,
      sendMode: ScheduledTaskUpsertInput["sendMode"],
      /** The schedule this save read, when it left the schedule unchanged. */
      keptSchedule: ScheduledTask["schedule"] | null,
      /** The thread this save unbinds; any other stored thread is kept. */
      unboundThreadId: ThreadId | null,
      webhook: {
        readonly token: string | null;
        readonly secret: string | null;
        readonly secretChanged: boolean;
      },
      requireAbsent = false,
    ) =>
      (requireAbsent
        ? sql<{ task_id: string }>`
            INSERT INTO scheduled_tasks (
              task_id,
              title,
              prompt,
              enabled,
              schedule_json,
              project_id,
              thread_id,
              thread_mode,
              send_mode,
              workspace_strategy_json,
              model_selection_json,
              runtime_mode,
              interaction_mode,
              created_by,
              creation_source,
              created_at,
              updated_at,
              next_run_at,
              last_run_at,
              last_run_status,
              last_run_error,
              run_count,
              bot_id,creator_bot_id,gate_script,
              webhook_token,
              webhook_secret
            )
            SELECT
              ${task.id},
              ${task.title},
              ${task.prompt},
              ${task.enabled ? 1 : 0},
              ${JSON.stringify(task.schedule)},
              ${task.projectId},
              ${task.threadId},
              ${scheduledTaskThreadMode(task)},
              ${task.sendMode},
              ${JSON.stringify(task.workspaceStrategy)},
              ${JSON.stringify(task.modelSelection)},
              ${task.runtimeMode},
              ${task.interactionMode},
              ${task.createdBy},
              ${task.creationSource},
              ${task.createdAt},
              ${task.updatedAt},
              ${task.nextRunAt},
              ${task.lastRunAt},
              ${task.lastRunStatus},
              ${task.lastRunError},
              ${task.runCount},
              ${task.botId ?? null},${task.creatorBotId ?? null},${task.gateScript ?? null},
              ${webhook.token},
              ${webhook.secret}
            WHERE NOT EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
            ON CONFLICT (task_id) DO NOTHING
            RETURNING task_id
          `
        : sql<{ task_id: string }>`
            INSERT INTO scheduled_tasks (
              task_id,
              title,
              prompt,
              enabled,
              schedule_json,
              project_id,
              thread_id,
              thread_mode,
              send_mode,
              workspace_strategy_json,
              model_selection_json,
              runtime_mode,
              interaction_mode,
              created_by,
              creation_source,
              created_at,
              updated_at,
              next_run_at,
              last_run_at,
              last_run_status,
              last_run_error,
              run_count,
              bot_id,creator_bot_id,gate_script,
              webhook_token,
              webhook_secret
            )
            SELECT
              ${task.id},
              ${task.title},
              ${task.prompt},
              ${task.enabled ? 1 : 0},
              ${JSON.stringify(task.schedule)},
              ${task.projectId},
              ${task.threadId},
              ${scheduledTaskThreadMode(task)},
              ${task.sendMode},
              ${JSON.stringify(task.workspaceStrategy)},
              ${JSON.stringify(task.modelSelection)},
              ${task.runtimeMode},
              ${task.interactionMode},
              ${task.createdBy},
              ${task.creationSource},
              ${task.createdAt},
              ${task.updatedAt},
              ${task.nextRunAt},
              ${task.lastRunAt},
              ${task.lastRunStatus},
              ${task.lastRunError},
              ${task.runCount},
              ${task.botId ?? null},${task.creatorBotId ?? null},${task.gateScript ?? null},
              ${webhook.token},
              ${webhook.secret}
            WHERE ${requireExisting ? 0 : 1} = 1
               OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${task.id})
            ON CONFLICT (task_id)
            DO UPDATE SET
              title = excluded.title,
              prompt = excluded.prompt,
              enabled = excluded.enabled,
              schedule_json = excluded.schedule_json,
              project_id = excluded.project_id,
              -- A first run may bind the thread while this save is in flight, so a save
              -- without a thread keeps any thread but the one it unbinds.
              thread_id = CASE
                WHEN excluded.thread_mode = 'new_thread' THEN NULL
                WHEN excluded.project_id != scheduled_tasks.project_id THEN excluded.thread_id
                ELSE COALESCE(excluded.thread_id, NULLIF(scheduled_tasks.thread_id, ${unboundThreadId}))
              END,
              thread_mode = excluded.thread_mode,
              send_mode = COALESCE(${sendMode ?? null}, scheduled_tasks.send_mode),
              workspace_strategy_json = excluded.workspace_strategy_json,
              model_selection_json = excluded.model_selection_json,
              runtime_mode = excluded.runtime_mode,
              interaction_mode = excluded.interaction_mode,
              gate_script = excluded.gate_script,
              updated_at = excluded.updated_at,
              -- Keep a next_run_at that a finishing run moved during this save, unless
              -- another edit changed the schedule or enabled state meanwhile.
              next_run_at = CASE
                WHEN ${keptSchedule === null ? 0 : 1} = 1
                  AND scheduled_tasks.schedule_json IN (
                    excluded.schedule_json,
                    ${keptSchedule === null ? null : JSON.stringify(keptSchedule)}
                  )
                  AND scheduled_tasks.enabled = excluded.enabled
                THEN scheduled_tasks.next_run_at
                ELSE excluded.next_run_at
              END,
              -- Only rotate changes a live token, so a save racing a rotation
              -- cannot bring the old URL back.
              webhook_token = CASE
                WHEN excluded.webhook_token IS NULL THEN NULL
                ELSE COALESCE(scheduled_tasks.webhook_token, excluded.webhook_token)
              END,
              webhook_secret = CASE
                WHEN ${webhook.secretChanged ? 1 : 0} = 1 THEN excluded.webhook_secret
                ELSE scheduled_tasks.webhook_secret
              END
            RETURNING task_id
          `
      ).pipe(
        Effect.mapError((cause) =>
          taskError("Could not save schedule task.", { taskId: task.id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0
            ? Effect.void
            : taskError(
                requireAbsent ? "Schedule task already exists." : "Schedule task not found.",
                { taskId: task.id },
              ),
        ),
      );

    const deleteRow = (id: ScheduledTaskId) =>
      sql
        .withTransaction(
          sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM scheduled_tasks WHERE task_id = ${id}`),
          ),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete schedule task.", { taskId: id, cause }),
          ),
        );

    const markRunning = (id: ScheduledTaskId, startedAtIso: string, webhookDeliveryId?: string) =>
      sql<{ task_id: string }>`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_at = ${startedAtIso},
            last_run_webhook_delivery_id = ${webhookDeliveryId ?? null},
            last_run_status = 'running',
            last_run_error = NULL,
            last_run_queued = 0,
            pending_outcome_thread_id = NULL,
            pending_outcome_message_id = NULL
        WHERE task_id = ${id}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not mark schedule task as running.", { taskId: id, cause }),
        ),
        Effect.flatMap((rows) =>
          rows.length > 0 ? Effect.void : taskError("Schedule task not found.", { taskId: id }),
        ),
      );

    const markCompleted = (input: {
      readonly id: ScheduledTaskId;
      readonly completedAtIso: string;
      readonly nextRunAtIso: string | null;
      readonly status: "succeeded" | "failed";
      readonly error: string | null;
      /** The thread accepted the message but its turn has not taken it yet. */
      readonly queued: boolean;
      readonly startedAtIso: string;
      readonly disable: boolean;
      readonly pendingOutcome: {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
      } | null;
    }) =>
      sql`
        UPDATE scheduled_tasks
        SET updated_at = ${input.completedAtIso},
            ${input.disable ? sql`enabled = 0,` : sql``}
            next_run_at = ${input.nextRunAtIso},
            last_run_status = ${input.status},
            last_run_error = ${input.error},
            last_run_queued = ${input.queued ? 1 : 0},
            pending_outcome_thread_id = ${input.pendingOutcome?.threadId ?? null},
            pending_outcome_message_id = ${input.pendingOutcome?.messageId ?? null},
            run_count = run_count + 1
        WHERE task_id = ${input.id}
          AND last_run_status = 'running'
          AND last_run_at = ${input.startedAtIso}
        RETURNING task_id
      `.pipe(
        Effect.map((rows) => rows.length > 0),
        Effect.mapError((cause) =>
          taskError("Could not record schedule task run.", { taskId: input.id, cause }),
        ),
      );

    // Recover a first binding before releasing an unedited launch. The queued snapshot
    // predates the mode chosen at dispatch, and a later edit may have unbound the thread.
    const recoveredWebhookThread = sql`
      CASE WHEN last_run_status = 'running' AND thread_id IS NULL AND thread_mode != 'new_thread'
        AND enabled = 1 AND updated_at = last_run_at AND last_run_webhook_delivery_id IS NOT NULL
      THEN (
        SELECT t.thread_id FROM orchestration_command_receipts r
        JOIN orchestration_v2_projection_threads t ON t.thread_id = r.aggregate_id
        WHERE r.command_id = 'scheduled-task:' || scheduled_tasks.task_id
          || ':webhook:' || scheduled_tasks.last_run_webhook_delivery_id
          AND r.status = 'accepted' AND r.command_type = 'thread.create'
          AND t.project_id = scheduled_tasks.project_id AND t.deleted_at IS NULL
      ) ELSE thread_id END
    `;

    // A failure between markRunning and markCompleted must still write a terminal record:
    // runDueTasks skips 'running' rows forever, and the dispatch may already have gone out,
    // so next_run_at must advance. Pending webhook attempts count only with their completion.
    const releaseStuckRun = Effect.fn("ScheduledTaskService.releaseStuckRun")(
      function* (
        task: ScheduledTask,
        startedAtIso: string,
        message: string,
        keepCadence: boolean,
        pendingDeliveryId?: string,
      ) {
        const now = yield* localNow;
        const reread = yield* Effect.result(findTask(task.id));
        if (Result.isSuccess(reread) && reread.success === null) return;
        const source = Result.isSuccess(reread) && reread.success !== null ? reread.success : task;
        yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed',
              last_run_error = ${message},
              thread_id = ${recoveredWebhookThread},
              next_run_at = ${nextRunAfterRun({ ...source, lastRunAt: startedAtIso }, now, keepCadence ? source.nextRunAt : null)},
              updated_at = ${iso(now)},
              run_count = run_count + CASE WHEN EXISTS (
                SELECT 1 FROM scheduled_task_webhook_pending
                WHERE delivery_id = ${pendingDeliveryId ?? null} AND state = 'running'
              ) THEN 0 ELSE 1 END
          WHERE task_id = ${task.id} AND last_run_status = 'running'
        `;
        yield* notifyChanged;
      },
      (effect, task, _startedAtIso, _message, _keepCadence, _pendingDeliveryId) =>
        effect.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not release stuck schedule task run", {
              taskId: task.id,
              cause,
            }),
          ),
        ),
    );

    // Reads only queued runs (and, for fresh-session tasks, any runs awaiting background work)
    // plus their messages, so the cost per due interval stays bounded regardless of run history.
    const unfinishedOccurrence = Effect.fn("ScheduledTaskService.unfinishedOccurrence")(function* (
      taskId: ScheduledTaskId,
      threadId: ThreadId,
      freshSession: boolean,
    ) {
      const { runs: queuedRuns, providerThreads } = freshSession
        ? yield* threadManagement.getThreadRecords(threadId, ["runs", "providerThreads"], {
            runStatuses: ["queued"],
            providerThreadsWithPendingBackgroundTasksOnly: true,
          })
        : {
            ...(yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runStatuses: ["queued"],
            })),
            providerThreads: [],
          };
      const queued = queuedRuns.filter((run) => run.status === "queued");
      // A fresh session leaves the previous one alive, so an occurrence still waiting on its
      // background work would resume beside the next one.
      const awaitingRunIds = new Set(
        freshSession
          ? providerThreads.flatMap((providerThread) =>
              (providerThread.pendingBackgroundTasks ?? []).flatMap((task) =>
                task.runId !== undefined && backgroundWorkHoldsCompletion([task])
                  ? [task.runId]
                  : [],
              ),
            )
          : [],
      );
      const awaiting =
        awaitingRunIds.size === 0
          ? []
          : (yield* threadManagement.getThreadRecords(threadId, ["runs"], {
              runIds: [...awaitingRunIds],
            })).runs.filter((run) => awaitingRunIds.has(run.id));
      if (queued.length === 0 && awaiting.length === 0) return null;
      const candidateMessageIds = new Set([...queued, ...awaiting].map((run) => run.userMessageId));
      const { messages } = yield* threadManagement.getThreadRecords(threadId, ["messages"], {
        messageIds: [...candidateMessageIds],
      });
      const taskMessages = new Map(
        messages
          .filter((message) => message.scheduledTaskId === taskId)
          .map((message) => [message.id, message] as const),
      );
      const occurrences = queued
        .filter((run) => taskMessages.has(run.userMessageId))
        .toSorted((left, right) => left.ordinal - right.ordinal);
      const [firstQueued] = occurrences;
      const message = firstQueued && taskMessages.get(firstQueued.userMessageId);
      return occurrences.some((run) => run.queueHeld === true)
        ? { state: "held" as const }
        : firstQueued !== undefined && message !== undefined
          ? { state: "queued" as const, runId: firstQueued.id, message }
          : awaiting.some((run) => taskMessages.has(run.userMessageId))
            ? { state: "awaiting" as const }
            : null;
    });

    // The run already started the thread, so a failed write only costs the binding.
    // A thread deleted before the binding landed already ran its task cleanup, so apply that
    // cleanup here; a later deletion finds the binding. An unconfirmed lookup keeps the binding.
    const bindThread = Effect.fn("ScheduledTaskService.bindThread")(
      function* (task: ScheduledTask, threadId: ThreadId) {
        yield* sql`
          UPDATE scheduled_tasks SET thread_id = ${threadId}
          WHERE task_id = ${task.id} AND created_at = ${task.createdAt}
            AND project_id = ${task.projectId}
            AND thread_id IS NULL AND thread_mode != 'new_thread'
        `;
        const shell = yield* threadManagement.getThreadShell(threadId);
        if (shell === null || shell.deletedAt != null) yield* deleteForThread(threadId);
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not bind a scheduled task to its first thread.", cause),
      ),
    );

    // A dispatch is recorded once accepted; the turn can still fail, so follow it (from the
    // pending_outcome columns again after a restart). A one-time task whose turn completed at
    // or after its runAt is spent, so it is removed; its thread stays. A paused task always
    // has a NULL next_run_at, so that alone proves nothing.
    const recordRunOutcome = Effect.fn("ScheduledTaskService.recordRunOutcome")(function* (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) {
      const finished = sql`
        UPDATE scheduled_tasks
        SET pending_outcome_thread_id = NULL, pending_outcome_message_id = NULL
        WHERE task_id = ${taskId} AND pending_outcome_message_id = ${messageId}
        RETURNING task_id
      `.pipe(Effect.flatMap((rows) => (rows.length > 0 ? notifyChanged : Effect.void)));
      const shell = yield* threadManagement.getThreadShell(threadId);
      if (shell === null) return yield* finished;
      const thread = { projectId: shell.projectId, threadId };
      const readMessageRunId = threadManagement
        .getProjectThreadRecords(thread, ["messages"], { messageIds: [messageId] })
        .pipe(
          Effect.map(({ messages }) => messages.find((message) => message.id === messageId)?.runId),
        );
      const clearHeldWarning = Effect.gen(function* () {
        const cleared = yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'succeeded', last_run_error = NULL
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}
          RETURNING task_id
        `;
        return cleared.length > 0;
      });
      // The task reads as queued while its message waits in a queued run, whichever run that is.
      const markQueued = (queued: boolean) =>
        sql`
          UPDATE scheduled_tasks SET last_run_queued = ${queued ? 1 : 0}
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND last_run_queued != ${queued ? 1 : 0}
          RETURNING task_id
        `.pipe(Effect.map((rows) => rows.length > 0));
      // Each wait is bounded, so a message can wait in the queue or a turn for any length of
      // time. A newer run of the task replaces this watch, and a deleted task ends it.
      while (true) {
        const [stillThisRun] = yield* sql`
          SELECT 1 AS present FROM scheduled_tasks
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
        `;
        if (stillThisRun === undefined) return;
        const afterSequence = yield* threadManagement.getThreadEventSequence(threadId);
        const runId = yield* readMessageRunId;
        if (runId == null) {
          if (yield* markQueued(false)) yield* notifyChanged;
          return yield* finished;
        }
        const {
          runs: [current],
        } = yield* threadManagement.getProjectThreadRecords(thread, ["runs"], { runIds: [runId] });
        if (current === undefined) return yield* finished;
        // A declined steer, or one the turn ended without reading, requeues the message as its
        // own run; Send now moves it into the running turn.
        const movedToNewRun = Stream.merge(
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.created",
          }),
          threadManagement.streamStoredEventsFrom({
            threadId,
            afterSequence,
            eventType: "run.updated",
          }),
        ).pipe(
          Stream.filter(
            ({ event }) =>
              (event.type === "run.created" || event.type === "run.updated") &&
              event.payload.userMessageId === messageId &&
              event.payload.id !== runId,
          ),
          Stream.runHead,
          Effect.as(null),
        );
        const queued = current.status === "queued";
        // A run that already ended is recorded below in one write, so it never reads as
        // succeeded with Queued cleared in between.
        if (!ThreadManagementService.isTerminalRunStatus(current.status)) {
          const changed = yield* markQueued(queued);
          if ((!queued && (yield* clearHeldWarning)) || changed) yield* notifyChanged;
        }
        const run = yield* Effect.raceFirst(
          threadManagement
            .waitForThread({
              ...thread,
              runId,
              timeoutMs: RUN_OUTCOME_WAIT_MS,
              untilStarted: queued,
            })
            .pipe(Effect.map(({ run }) => run)),
          movedToNewRun,
        );
        if (run === null || queued || !ThreadManagementService.isTerminalRunStatus(run.status)) {
          continue;
        }
        if ((yield* readMessageRunId) !== runId) continue;
        // A message steered into another run's turn is settled only once its delivery is. A
        // late fallback moves it to its own run, which this watch then follows.
        let undelivered = false;
        if (current.userMessageId !== messageId) {
          yield* threadManagement.awaitActiveSteerDelivery(threadId, { messageId, runId });
          const beforeRead = yield* threadManagement.getThreadEventSequence(threadId);
          // The steer's item stays on the run it was sent to, even after a restart continues it.
          const { turnItems: unread } = yield* threadManagement.getProjectThreadRecords(
            thread,
            ["turnItems"],
            {
              turnItemRunIds: [...new Set([runId, run.id])],
              turnItemTypes: ["user_message"],
              turnItemStatuses: ["pending"],
            },
          );
          // Checked after the read: a requeue that lands during it has already moved the message.
          if ((yield* readMessageRunId) !== runId) continue;
          if (unread.some((item) => item.type === "user_message" && item.messageId === messageId)) {
            const unreadSettled = threadManagement
              .streamStoredEventsFrom({
                threadId,
                afterSequence: beforeRead,
                eventType: "turn-item.updated",
              })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "turn-item.updated" &&
                    event.payload.type === "user_message" &&
                    event.payload.messageId === messageId &&
                    event.payload.status !== "pending",
                ),
                Stream.runHead,
                Effect.as(null),
              );
            // The delivery and checkpoint have settled. Allow the terminal reaction to commit
            // a follow-up without watching an orphaned pending item forever.
            const settled = yield* Effect.raceFirst(movedToNewRun, unreadSettled).pipe(
              Effect.timeoutOption("30 seconds"),
            );
            if (Option.isSome(settled) || (yield* readMessageRunId) !== runId) continue;
            undelivered = true;
          }
        }
        if (run.status === "completed" && !undelivered) {
          const cleared = yield* clearHeldWarning;
          const unqueued = yield* markQueued(false);
          const removed = yield* sql`
            DELETE FROM scheduled_tasks
            WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
              AND pending_outcome_message_id = ${messageId}
              AND last_run_status = 'succeeded' AND next_run_at IS NULL
              AND json_extract(schedule_json, '$.type') = 'once'
              AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
            RETURNING task_id
          `;
          if (cleared || unqueued || removed.length > 0) yield* notifyChanged;
          return yield* finished;
        }
        // A cancelled queued run never delivered its message, so it fails like any other end.
        // Only the run's failed errors feed latestRootProviderFailure; a long-lived task
        // thread holds tens of thousands of items.
        const { turnItems } = yield* threadManagement.getProjectThreadRecords(
          thread,
          ["turnItems"],
          { turnItemRunId: run.id, turnItemTypes: ["error"], turnItemStatuses: ["failed"] },
        );
        const error =
          latestRootProviderFailure(run, turnItems)?.message ??
          (run.status === "completed"
            ? "The turn ended without reading this prompt."
            : UNSUCCESSFUL_RUN_ERRORS[run.status]);
        // Clears Queued in the same write, so no read sees the run as succeeded meanwhile.
        const updated = yield* sql`
          UPDATE scheduled_tasks
          SET last_run_status = 'failed', last_run_error = ${error}, last_run_queued = 0
          WHERE task_id = ${taskId} AND last_run_at = ${startedAtIso}
            AND pending_outcome_message_id = ${messageId}
            AND (last_run_status = 'succeeded'
              OR (last_run_status = 'failed' AND last_run_error = ${HELD_OCCURRENCE_ERROR}))
          RETURNING task_id
        `;
        if (updated.length > 0 || (yield* markQueued(false))) yield* notifyChanged;
        return yield* finished;
      }
    });

    const watchRunOutcome = (
      taskId: ScheduledTaskId,
      startedAtIso: string,
      threadId: ThreadId,
      messageId: MessageId,
    ) =>
      recordRunOutcome(taskId, startedAtIso, threadId, messageId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record scheduled run outcome", { taskId, cause }),
        ),
        FiberMap.run(outcomeWatches, taskId),
        Effect.asVoid,
      );

    // Passed: exit 0. Skipped: any other exit. A string: the command could not finish.
    const checkGate = Effect.fn("ScheduledTaskService.checkGate")(function* (
      task: ScheduledTask,
      script: string,
    ) {
      if (Option.isNone(processRunner)) return "Gate scripts cannot run on this server.";
      // A bound run works in its thread's folder, whatever strategy the task saved.
      const thread =
        task.threadId === null
          ? null
          : yield* threadManagement
              .getThreadShell(ThreadId.make(task.threadId))
              .pipe(Effect.orElseSucceed(() => null));
      if (task.threadId !== null && thread === null) {
        return "Could not find the thread for the gate script.";
      }
      const [project] = yield* sql<{ readonly workspace_root: string }>`
        SELECT workspace_root FROM projection_projects
        WHERE project_id = ${thread?.projectId ?? task.projectId} AND deleted_at IS NULL
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.orElseSucceed(() => []),
      );
      const root = project?.workspace_root;
      const worktreePath =
        thread !== null
          ? thread.worktreePath
          : task.workspaceStrategy.type === "existing_worktree"
            ? task.workspaceStrategy.worktreePath
            : null;
      const cwd = worktreePath ?? root;
      if (cwd === undefined) return "Could not find the project folder for the gate script.";
      const shell = (yield* HostProcess.isWindows) ? "cmd.exe" : "/bin/sh";
      const runIn = (folder: string) =>
        processRunner.value.run({
          command: shell,
          args: [script],
          shell: true,
          cwd: folder,
          timeout: GATE_TIMEOUT,
          timeoutBehavior: "timedOutResult",
          maxOutputBytes: 4096,
          outputMode: "truncate",
        });
      const result = yield* runIn(cwd).pipe(
        // Storage cleanup removes a thread's worktree but keeps its path; only the run recreates it.
        Effect.catchTags({
          ProcessSpawnError: (error) =>
            thread !== null && root !== undefined && root !== cwd
              ? runIn(root)
              : Effect.fail(error),
        }),
        Effect.result,
      );
      if (Result.isFailure(result)) return `Gate script could not run: ${result.failure.message}`;
      if (result.success.timedOut) return `Gate script timed out after ${GATE_TIMEOUT}.`;
      return result.success.code === 0 ? "passed" : "skipped";
    });

    const runTask = Effect.fn("ScheduledTaskService.runTask")(function* (
      task: ScheduledTask,
      trigger: "scheduled" | "manual" | "webhook" | "cloud_scheduled" | "event",
      webhook?: {
        readonly deliveryId: string;
        readonly prompt: string;
        readonly dispatched: Ref.Ref<boolean>;
      },
      slot?: DateTime.DateTime,
      cloudDispatch?: CloudDispatchFence,
      eventDetails?: string,
    ) {
      // Read before reserving: nothing between the reservation and its release may fail.
      const startedAt = yield* localNow;
      const startedAtIso = iso(startedAt);
      let markedRunning = false;
      let persistedWebhook = false;
      interface RunTaskOutcome {
        readonly task: ScheduledTask;
        readonly threadId: ThreadId | null;
        readonly dispatchFailed: boolean;
        readonly skippedReason?: string;
      }
      const run: Effect.Effect<
        RunTaskOutcome,
        ScheduledTaskError | WebhookDeliverySkipped | CloudDispatchFenced
      > = Effect.gen(function* (): Effect.fn.Return<
        RunTaskOutcome,
        ScheduledTaskError | WebhookDeliverySkipped | CloudDispatchFenced
      > {
        // Re-read stale poll snapshots so deleted, paused or postponed tasks cannot fire.
        const found = yield* findTaskWithOutcome(task.id);
        if (found === null) {
          if (webhook !== undefined) {
            return yield* new WebhookDeliverySkipped({
              reason: "The task was deleted before this delivery ran.",
            });
          }
          if (trigger !== "scheduled") {
            return yield* taskError("Schedule task not found.", { taskId: task.id });
          }
          return { task, threadId: null, dispatchFailed: false };
        }
        let active: ScheduledTask = found.task;
        const { pendingMessageId } = found;
        if (
          webhook !== undefined &&
          (yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId} AND state = 'completed'`.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError((cause) =>
              taskError("Could not inspect pending webhook.", { taskId: active.id, cause }),
            ),
          )).length > 0
        )
          return {
            task: { ...active, lastRunStatus: "succeeded" as const },
            threadId: null,
            dispatchFailed: false,
          };
        const parsedNextRunAt =
          active.nextRunAt === null ? Option.none() : DateTime.make(active.nextRunAt);
        if (
          trigger === "scheduled" &&
          (!active.enabled ||
            Option.isNone(parsedNextRunAt) ||
            DateTime.toEpochMillis(parsedNextRunAt.value) > DateTime.toEpochMillis(startedAt) ||
            // The clock can step back after the poll picked a later slot for a missed one.
            (slot !== undefined &&
              DateTime.toEpochMillis(slot) > DateTime.toEpochMillis(startedAt)))
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        const binding = active.botId ? yield* bots.load(active.botId) : undefined;
        // Cloud owns timing for cloud Bots; local timers never fire them.
        if (
          (trigger === "scheduled" || trigger === "event") &&
          binding?.bot.cloudMode !== undefined
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        if (trigger === "cloud_scheduled") {
          if (
            cloudDispatch === undefined ||
            binding?.bot.cloudMode === undefined ||
            !binding.bot.enabled ||
            !active.enabled
          ) {
            return yield* taskError("Cloud Bot trigger is not enabled locally.", {
              taskId: active.id,
            });
          }
        }
        if (binding && !binding.bot.enabled) {
          if (webhook) return yield* new WebhookDeliverySkipped({ reason: "Bot is paused." });
          if (trigger === "manual") return yield* taskError("Bot is paused.");
          return { task: active, threadId: null, dispatchFailed: false };
        }
        const boundId = binding?.threadId ?? active.threadId;
        // A thread that stays busy would otherwise collect one copy of the
        // prompt per interval. A failed read falls through to the normal send.
        const checksQueuedRun =
          (trigger === "scheduled" || trigger === "cloud_scheduled") &&
          active.schedule.type !== "once" &&
          boundId !== null;
        if (checksQueuedRun && boundId !== null) {
          const threadId = ThreadId.make(boundId);
          // A promoted message has left the queue. Check delivery first so a declined steer
          // that moves back to the queue is covered by the lookup below.
          if (
            pendingMessageId !== null &&
            scheduledTaskEffectiveSendMode(active) === "auto" &&
            (yield* threadManagement.hasUnreadSteer(threadId, pendingMessageId).pipe(
              Effect.mapError((cause) =>
                taskError("Could not check scheduled steer delivery.", {
                  taskId: active.id,
                  cause,
                }),
              ),
            ))
          ) {
            yield* rescheduleMissedRun(active, startedAt, "previous steer still unread");
            return { task: active, threadId: null, dispatchFailed: false };
          }
          const occurrenceEffect = unfinishedOccurrence(
            active.id,
            threadId,
            (binding?.bot.threadMode ?? scheduledTaskThreadMode(active)) === "fresh_session",
          ).pipe(Effect.orElseSucceed(() => null));
          const occurrence = yield* cloudDispatch !== undefined
            ? cloudDispatch.guardPreLaunch(occurrenceEffect)
            : occurrenceEffect;
          if (occurrence !== null) {
            const skipReason =
              occurrence.state === "held"
                ? HELD_OCCURRENCE_ERROR
                : occurrence.state === "awaiting"
                  ? "Previous occurrence is still awaiting background work."
                  : "Previous occurrence is still queued.";
            if (trigger === "cloud_scheduled") {
              if (cloudDispatch !== undefined) {
                yield* cloudDispatch.verifyBeforeCommit;
              }
              yield* Effect.logInfo("Skipping schedule task run", {
                taskId: active.id,
                reason:
                  occurrence.state === "awaiting"
                    ? "previous occurrence still awaiting background work"
                    : "previous occurrence still queued",
              });
              if (occurrence.state === "held") {
                const updated = yield* sql`
                  UPDATE scheduled_tasks
                  SET updated_at = ${iso(startedAt)},
                      last_run_status = CASE
                        WHEN last_run_status IS ${active.lastRunStatus}
                          AND last_run_error IS ${active.lastRunError}
                        THEN 'failed' ELSE last_run_status END,
                      last_run_error = CASE
                        WHEN last_run_status IS ${active.lastRunStatus}
                          AND last_run_error IS ${active.lastRunError}
                        THEN ${HELD_OCCURRENCE_ERROR} ELSE last_run_error END
                  WHERE task_id = ${active.id}
                    AND last_run_at IS ${active.lastRunAt}
                  RETURNING task_id
                `.pipe(Effect.orElseSucceed(() => []));
                if (updated.length > 0) yield* notifyChanged;
              }
              return {
                task: active,
                threadId: null,
                dispatchFailed: false,
                skippedReason: skipReason,
              };
            }
            const promotes =
              occurrence.state === "queued" &&
              scheduledTaskThreadMode(active) === "continue" &&
              active.sendMode === "auto" &&
              !isSlashCommand(occurrence.message);
            // A pause or edit during the lookup wins over promoting the waiting copy.
            if (promotes && (yield* findTask(active.id))?.updatedAt !== active.updatedAt) {
              return { task: active, threadId: null, dispatchFailed: false };
            }
            // A steering task sends the waiting copy now instead of adding a second one.
            const steered =
              promotes &&
              (yield* threadManagement
                .steerQueuedRun({
                  threadId,
                  commandId: CommandId.make(
                    `scheduled-task-steer-queued:${occurrence.runId}:${startedAtIso}`,
                  ),
                  queuedRunId: occurrence.runId,
                })
                .pipe(
                  Effect.catch((error) =>
                    Effect.logWarning("Could not steer queued scheduled task", {
                      taskId: active.id,
                      queuedRunId: occurrence.runId,
                      reason: error._tag,
                    }).pipe(Effect.as(false)),
                  ),
                ));
            yield* rescheduleMissedRun(
              active,
              startedAt,
              steered
                ? "previous occurrence steered into the running turn"
                : occurrence.state === "awaiting"
                  ? "previous occurrence still awaiting background work"
                  : "previous occurrence still queued",
              occurrence.state === "held" ? HELD_OCCURRENCE_ERROR : undefined,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // Run now and webhook deliveries are explicit requests, so only timed runs check first.
        if (trigger === "scheduled" && active.gateScript !== undefined) {
          const gate = yield* checkGate(active, active.gateScript);
          if (gate !== "passed") {
            yield* rescheduleMissedRun(
              active,
              // A clock step back during the gate must not offer the skipped slot again.
              DateTime.max(startedAt, yield* localNow),
              "gate script did not pass",
              gate === "skipped" ? undefined : gate,
            );
            return { task: active, threadId: null, dispatchFailed: false };
          }
        }
        // A pause or edit while the checks above awaited wins; the next poll reads the saved task.
        if (trigger === "cloud_scheduled" && checksQueuedRun) {
          const refreshed = yield* findTask(active.id);
          if (refreshed !== null) active = refreshed;
        } else if (
          (checksQueuedRun || (trigger === "scheduled" && active.gateScript !== undefined)) &&
          (yield* findTask(active.id))?.updatedAt !== active.updatedAt
        ) {
          return { task: active, threadId: null, dispatchFailed: false };
        }
        // Reject queued deliveries after pause, same-id recreation, cloud-mode switch, or trigger changes.
        if (webhook !== undefined) {
          const reason =
            active.createdAt !== task.createdAt
              ? "The task was replaced before this delivery ran."
              : active.schedule.type !== "webhook"
                ? "The task's trigger changed before this delivery ran."
                : binding?.bot.cloudMode !== undefined &&
                    !webhook.deliveryId.startsWith("delivery:cloud:")
                  ? "Cloud Bot webhooks only run through the cloud gateway."
                  : webhookPolicyBlock !== undefined
                    ? webhookPolicyBlock
                    : !active.enabled
                      ? "The task was paused before this delivery ran."
                      : null;
          if (reason !== null) return yield* new WebhookDeliverySkipped({ reason });
        }

        const fireKey =
          webhook !== undefined
            ? `${active.id}:webhook:${webhook.deliveryId}`
            : cloudDispatch !== undefined
              ? `${active.id}:cloud:${cloudDispatch.dispatchId}`
              : directRunFireKey(active.id, startedAt, trigger);
        const commandId = CommandId.make(`scheduled-task:${fireKey}`);
        const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);

        // Cloud dispatch retries after a post-wake host crash must not re-wake or double-count.
        if (webhook === undefined && cloudDispatch !== undefined) {
          const [priorRun] = yield* sql<{ thread_id: ThreadId }>`
            SELECT thread_id FROM ultra_bot_runs WHERE message_id = ${messageId} AND run_id <> ''
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.mapError((cause) =>
              taskError("Could not inspect prior cloud Bot run.", { taskId: active.id, cause }),
            ),
          );
          if (priorRun !== undefined) {
            return { task: active, threadId: priorRun.thread_id, dispatchFailed: false };
          }
        }

        // Final cloud dispatch fence at the last safe point before committing to execution.
        if (cloudDispatch !== undefined) {
          yield* cloudDispatch.verifyBeforeCommit;
          yield* cloudDispatch.confirmExecutor;
        }

        if (webhook === undefined) {
          yield* markRunning(active.id, startedAtIso);
          markedRunning = true;
        } else {
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* markRunning(active.id, startedAtIso, webhook.deliveryId);
                // Recovery must distinguish this delivery from other windows waiting on the same task.
                const pending =
                  yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'running'
                  WHERE delivery_id = ${webhook.deliveryId} RETURNING delivery_id`;
                persistedWebhook = pending.length > 0;
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                taskError("Could not start webhook run.", { taskId: task.id, cause }),
              ),
            );
          markedRunning = true;
        }

        yield* notifyChanged;

        const prompt = webhook?.prompt ?? appendEventDetailsToPrompt(active.prompt, eventDetails);
        const threadMode = scheduledTaskThreadMode(active);

        const boundThreadId = active.threadId === null ? null : ThreadId.make(active.threadId);
        // The orchestrator queues a steer-or-start prompt that would not join the running turn as is.
        const boundMode = scheduledTaskEffectiveSendMode(active);

        // A bound thread can move to another project (No project to a project) while
        // this fires. Follow it; one move needs at most two retries. Same ids replay safely.
        const sendBound = (
          threadId: ThreadId,
          projectId: ProjectId,
          retries: number,
        ): ReturnType<typeof threadManagement.sendToThread> =>
          threadManagement
            .sendToThread({
              projectId,
              commandId,
              threadId,
              messageId,
              scheduledTaskId: active.id,
              text: prompt,
              attachments: [],
              mode: boundMode,
              ...(threadMode === "fresh_session" ? { freshContext: true } : {}),
              createdBy: active.createdBy,
              creationSource: active.creationSource,
            })
            .pipe(
              Effect.catchTags({
                ThreadManagementThreadNotFoundError: (error) =>
                  retries === 0
                    ? Effect.fail(error)
                    : threadManagement.getThreadShell(threadId).pipe(
                        Effect.orElseSucceed(() => null),
                        Effect.flatMap((shell) =>
                          shell === null || shell.projectId === projectId
                            ? Effect.fail(error)
                            : sendBound(threadId, shell.projectId, retries - 1),
                        ),
                      ),
              }),
            );

        // Capture defects and interrupts too so dispatch failures still reach markCompleted.
        const dispatch = active.botId
          ? yield* Effect.exit(
              // The outcome watch marks the run queued when the Bot's thread is busy.
              bots
                .wake(active.botId, commandId, messageId, prompt, active)
                .pipe(Effect.map((threadId) => ({ threadId, queued: false }))),
            )
          : boundThreadId === null
            ? yield* Effect.exit(
                resolveWorkspaceStrategy(active.projectId, active.workspaceStrategy).pipe(
                  Effect.flatMap((workspaceStrategy) =>
                    threadLaunch.launch({
                      commandId,
                      projectId: active.projectId,
                      title: active.title,
                      titleRenamed: true,
                      modelSelection: active.modelSelection,
                      runtimeMode: active.runtimeMode,
                      interactionMode: active.interactionMode,
                      workspaceStrategy,
                      initialMessage: {
                        messageId,
                        scheduledTaskId: active.id,
                        text: prompt,
                        attachments: [],
                      },
                      createdBy: active.createdBy,
                      creationSource: active.creationSource,
                    }),
                  ),
                  Effect.map((launched) => launched.threadId),
                  Effect.tap((threadId) =>
                    threadMode === "new_thread" ? Effect.void : bindThread(active, threadId),
                  ),
                  Effect.map((threadId) => ({ threadId, queued: false })),
                ),
              )
            : yield* Effect.exit(
                // The stored selection only seeds fresh threads. A bound run
                // follows the thread's current provider, so it passes none.
                sendBound(boundThreadId, active.projectId, 2).pipe(
                  Effect.map((sent) => ({
                    threadId: boundThreadId,
                    queued: sent.delivery === "queued",
                  })),
                ),
              );

        // A lost reply can hide a committed command. Check on the writer so a reader
        // failure cannot strand an immediate delivery's replay key without a retry window.
        const [receipt] =
          webhook !== undefined && dispatch._tag === "Failure"
            ? yield* sql<{ aggregate_id: ThreadId }>`
                SELECT aggregate_id FROM orchestration_command_receipts
                WHERE command_id = ${commandId} AND status = 'accepted'
              `.pipe(
                Effect.mapError((cause) =>
                  taskError("Could not check whether the webhook run started.", {
                    taskId: active.id,
                    cause,
                  }),
                ),
                Effect.onError(() => Ref.set(webhook.dispatched, true)),
              )
            : [];
        const result =
          receipt === undefined
            ? dispatch
            : Exit.succeed({ threadId: receipt.aggregate_id, queued: false });
        const runSucceeded = result._tag === "Success";
        if (webhook !== undefined && runSucceeded) yield* Ref.set(webhook.dispatched, true);
        const completedAt = yield* localNow;
        const lastRunStatus = runSucceeded ? ("succeeded" as const) : ("failed" as const);
        const lastRunError = runSucceeded ? null : dispatchErrorMessage(result.cause);
        const threadId = runSucceeded ? result.value.threadId : null;
        const lastRunQueued = runSucceeded && result.value.queued;
        const moved = result._tag === "Failure" && threadMovedAway(result.cause);
        // One transaction, so an edit cannot land between reading the schedule and
        // writing the next run computed from it. The origin is read first: it reads
        // files, and the transaction holds SQLite's writer lock.
        const [origin, cloudBotIds] = yield* Effect.all([
          readWebhookOrigin,
          active.botId === undefined ? Effect.succeed(null) : loadCloudBotIds(),
        ]);
        const record = Effect.gen(function* () {
          // Completion replaces the running marker needed to recover a missing first binding.
          if (
            webhook !== undefined &&
            runSucceeded &&
            boundThreadId === null &&
            threadMode !== "new_thread"
          ) {
            yield* sql`UPDATE scheduled_tasks SET thread_id = ${recoveredWebhookThread}
              WHERE task_id = ${task.id} AND thread_id IS NULL
                AND last_run_webhook_delivery_id = ${webhook.deliveryId}`;
          }
          const [row] = yield* getRowInTx(task.id);
          const current =
            row === undefined
              ? null
              : yield* decodeRow(row, origin, cloudBotIds, cloud?.origin ?? null);
          const scheduleSource = current ?? task;
          // An unscheduled run starts a fresh interval, unless an edit during dispatch saved a new slot.
          const keepIntervalSlot =
            trigger === "scheduled" || !isSameSchedule(active.schedule, scheduleSource.schedule);
          // A save that pointed the task at another thread mid-run is not refused by this move.
          const movedOff = moved && scheduleSource.threadId === active.threadId;
          const isCloudOwned =
            scheduleSource.botId !== undefined &&
            cloudBotIds !== null &&
            cloudBotIds.has(scheduleSource.botId);
          // Only the dispatch for this exact one-time slot consumes it. Another
          // run can finish after a user has already scheduled a replacement.
          const consumesCloudSlot =
            trigger === "cloud_scheduled" &&
            scheduleSource.schedule.type === "once" &&
            isSameSchedule(active.schedule, scheduleSource.schedule);
          const completed: ScheduledTask = {
            ...scheduleSource,
            enabled: scheduleSource.enabled && !movedOff,
            updatedAt: iso(completedAt),
            lastRunAt: startedAtIso,
            nextRunAt: movedOff
              ? null
              : isCloudOwned
                ? consumesCloudSlot
                  ? null
                  : scheduleSource.nextRunAt
                : nextRunAfterRun(
                    { ...scheduleSource, lastRunAt: startedAtIso },
                    completedAt,
                    keepIntervalSlot ? scheduleSource.nextRunAt : null,
                  ),
            lastRunStatus,
            lastRunError,
            lastRunQueued,
            lastRunInProgress: threadId !== null,
            runCount: scheduleSource.runCount + 1,
          };
          if (current === null) return { recorded: completed, written: false };
          // startedAtIso in the guard ensures this writes only to the row this
          // run marked as running — a task deleted mid-run and recreated with
          // the same id (idempotent commandId replay) must not be stamped.
          const completion = markCompleted({
            id: task.id,
            completedAtIso: completed.updatedAt,
            nextRunAtIso: completed.nextRunAt,
            status: lastRunStatus,
            error: lastRunError,
            queued: lastRunQueued,
            startedAtIso,
            disable: movedOff,
            pendingOutcome: threadId === null ? null : { threadId, messageId },
          });
          let written = false;
          if (webhook === undefined) written = yield* completion;
          else {
            const pending =
              yield* sql`SELECT 1 FROM scheduled_task_webhook_pending WHERE delivery_id = ${webhook.deliveryId}`;
            if (pending.length === 0) written = yield* completion;
            else {
              const counted =
                yield* sql`UPDATE scheduled_task_webhook_pending SET state = ${runSucceeded ? "completed" : "failed"}
                WHERE delivery_id = ${webhook.deliveryId} AND state NOT IN ('completed', 'failed') RETURNING delivery_id`;
              if (counted.length > 0) written = yield* completion;
            }
          }
          // A row recreated mid-run is not this run's, so report what is stored.
          return { recorded: written ? completed : current, written };
        });
        const { recorded, written } = yield* sql
          .withTransaction(record)
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError(
                    webhook === undefined
                      ? "Could not record schedule task run."
                      : "Could not record webhook completion.",
                    { taskId: task.id, cause },
                  ),
            ),
          );
        if (written) yield* notifyChanged;
        if (written && threadId !== null) {
          yield* watchRunOutcome(active.id, startedAtIso, threadId, messageId);
        }
        // The stored row can belong to a replacement, so report this dispatch separately.
        return { task: recorded, threadId, dispatchFailed: !runSucceeded };
      }).pipe(
        Effect.onError((cause) =>
          // Leave timed runs and persisted webhook windows running on shutdown so
          // startup can recover their receipts and any missing first thread binding.
          !markedRunning ||
          ((trigger === "scheduled" || persistedWebhook) && Cause.hasInterruptsOnly(cause))
            ? Effect.void
            : releaseStuckRun(
                task,
                startedAtIso,
                errorMessage(cause),
                trigger === "scheduled",
                webhook?.deliveryId,
              ),
        ),
      );

      // Reserve and release as one bracket so an interrupt cannot leave the task marked busy.
      return yield* Effect.acquireUseRelease(
        Ref.modify(activeRuns, (active) => {
          if (active.has(task.id)) return [false, active] as const;
          const next = new Set(active);
          next.add(task.id);
          return [true, next] as const;
        }),
        (
          reserved,
        ): Effect.Effect<
          RunTaskOutcome,
          ScheduledTaskError | WebhookDeliverySkipped | CloudDispatchFenced
        > =>
          reserved
            ? run
            : trigger !== "scheduled"
              ? Effect.fail(taskError("Schedule task is already running.", { taskId: task.id }))
              : Effect.succeed<RunTaskOutcome>({ task, threadId: null, dispatchFailed: false }),
        (reserved) =>
          reserved
            ? Ref.update(activeRuns, (active) => {
                const next = new Set(active);
                next.delete(task.id);
                return next;
              })
            : Effect.void,
      );
    });

    const rescheduleMissedRun = Effect.fn("ScheduledTaskService.rescheduleMissedRun")(function* (
      task: ScheduledTask,
      now: DateTime.DateTime,
      reason = "missed",
      runError?: string,
    ) {
      const next = nextRunAt(task, now, task.nextRunAt);
      yield* Effect.logInfo("Skipping schedule task run", {
        taskId: task.id,
        reason,
        missedRunAt: task.nextRunAt,
        rescheduledTo: next,
      });
      // `task` can be a stale batch snapshot; a run or edit since then already moved the row on.
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET next_run_at = ${next},
            updated_at = ${iso(now)}
            ${
              runError === undefined
                ? sql``
                : sql`, last_run_status = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN 'failed' ELSE last_run_status END,
                  last_run_error = CASE
                    WHEN last_run_status IS ${task.lastRunStatus} AND last_run_error IS ${task.lastRunError}
                    THEN ${runError} ELSE last_run_error END`
            }
        WHERE task_id = ${task.id}
          AND next_run_at IS ${task.nextRunAt}
          AND last_run_at IS ${task.lastRunAt}
          AND updated_at = ${task.updatedAt}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not reschedule missed schedule task run.", { taskId: task.id, cause }),
        ),
      );
      if (updated.length > 0) yield* notifyChanged;
    });

    const runDueTasks = Effect.fn("ScheduledTaskService.runDueTasks", { attributes: routineSpan })(
      function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        if (yield* dueTasks.isIdle(nowMs)) return;
        const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), DateTime.zoneMakeLocal());
        const readVersion = yield* dueTasks.version;
        const [next] = yield* sql<{ next_run_at: string | null }>`
        SELECT MIN(next_run_at) AS next_run_at FROM scheduled_tasks
        WHERE enabled = 1
          AND (bot_id IS NULL OR bot_id IN (
            SELECT id FROM ultra_bots
            WHERE json_extract(definition,'$.enabled')=1
              AND json_extract(definition,'$.cloudMode') IS NULL
          ))
          AND next_run_at IS NOT NULL AND last_run_status <> 'running'
      `.pipe(
          NodeSqliteClient.readOnly,
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        // Compare as text like listDueTasks: expanded years (`+011533-…`) sort first but parse far ahead.
        const nextRunAt = next?.next_run_at ?? null;
        if (nextRunAt === null || nextRunAt > iso(now)) {
          const nextDueAt =
            nextRunAt === null
              ? Option.some(Infinity)
              : DateTime.make(nextRunAt).pipe(Option.map(DateTime.toEpochMillis));
          if (Option.isSome(nextDueAt) && nextDueAt.value > nowMs) {
            yield* dueTasks.record(readVersion, nextDueAt.value, nowMs);
          }
          return;
        }
        const tasks = yield* listDueTasks(now).pipe(
          Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
        );
        const due = tasks.flatMap((task) =>
          task.nextRunAt === null ? [] : [{ task, dueAt: DateTime.makeUnsafe(task.nextRunAt) }],
        );
        yield* Effect.forEach(
          due,
          ({ task, dueAt }) =>
            Effect.suspend(() => {
              // A missed slot does not skip a later one the server is back in time for.
              const slot = isMissedFixedTimeRun(task.schedule, dueAt, now)
                ? currentFixedTimeSlot(task.schedule, now)
                : dueAt;
              return slot === null
                ? rescheduleMissedRun(
                    task,
                    now,
                    "missed",
                    "Missed a scheduled run because the server was not running at that time.",
                  )
                : runTask(task, "scheduled", undefined, slot);
            }).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("Scheduled task run failed", { taskId: task.id, cause }),
              ),
              // Not awaited: a dispatch that never returns would hold the scheduler's
              // permit and stop every other task. activeRuns keeps a task to one run.
              Effect.forkIn(serviceScope, { startImmediately: true }),
            ),
          { discard: true },
        );
      },
    );

    // Recover crash-left running rows that the due-task filter would otherwise skip forever.
    yield* Effect.gen(function* () {
      const rows = yield* selectAllRows();
      const stuck = rows.filter((row) => row.last_run_status === "running");
      if (stuck.length === 0) return;
      const now = yield* localNow;
      yield* Effect.forEach(
        stuck,
        (row) =>
          Effect.gen(function* () {
            const decoded = yield* Effect.result(decodeRow(row));
            if (Result.isSuccess(decoded)) {
              const task = decoded.success;
              const startedAt =
                task.lastRunAt === null ? Option.none() : DateTime.make(task.lastRunAt);
              // A clock step back across the interrupted slot must not hide it from the receipt check.
              const recoveryTime = Option.isSome(startedAt)
                ? DateTime.max(DateTime.setZone(startedAt.value, now.zone), now)
                : now;
              const slot = task.enabled ? currentFixedTimeSlot(task.schedule, recoveryTime) : null;
              const scheduledNext =
                task.nextRunAt === null ? Option.none() : DateTime.make(task.nextRunAt);
              // A slot still on time that came after the interrupted run started was never sent,
              // unless an edit or re-enable during the run already saved a later occurrence. A
              // stored time between the two (another host zone's today) still means today's slot.
              const laterOccurrence =
                slot === null ? null : nextScheduledRunAt(task.schedule, slot);
              const next =
                slot !== null &&
                Option.isSome(startedAt) &&
                DateTime.toEpochMillis(startedAt.value) < DateTime.toEpochMillis(slot) &&
                !(
                  laterOccurrence !== null &&
                  Option.isSome(scheduledNext) &&
                  DateTime.toEpochMillis(scheduledNext.value) >=
                    DateTime.toEpochMillis(laterOccurrence)
                )
                  ? iso(slot)
                  : nextRunAfterRun(task, now);
              const hasIntervalSlot =
                task.enabled && task.schedule.type === "interval" && Option.isSome(scheduledNext);
              // A one-time run, a still-due fixed-time slot inside its grace period, or an interval
              // run that was due when it started (not a Run now ahead of it) commits its dispatch
              // with an accepted receipt; without one, run it again.
              const retryAt =
                next === null && task.enabled && task.schedule.type === "once"
                  ? DateTime.make(task.schedule.runAt)
                  : slot !== null &&
                      Option.isSome(startedAt) &&
                      DateTime.toEpochMillis(startedAt.value) >= DateTime.toEpochMillis(slot) &&
                      Option.isSome(scheduledNext) &&
                      DateTime.toEpochMillis(scheduledNext.value) <= DateTime.toEpochMillis(slot)
                    ? Option.some(slot)
                    : hasIntervalSlot &&
                        Option.isSome(startedAt) &&
                        DateTime.toEpochMillis(scheduledNext.value) <=
                          DateTime.toEpochMillis(startedAt.value)
                      ? scheduledNext
                      : Option.none();
              // An edit during dispatch can move the interval slot into the future. Its receipt
              // still determines cadence even though that slot cannot be retried.
              const accepted =
                (Option.isSome(retryAt) || hasIntervalSlot) &&
                Option.isSome(startedAt) &&
                (yield* sql<{ readonly command_id: string }>`
                  SELECT command_id FROM orchestration_command_receipts
                  WHERE status = 'accepted' AND command_id IN ${sql.in(
                    ["scheduled", "manual"].map(
                      (trigger) =>
                        `scheduled-task:${directRunFireKey(task.id, startedAt.value, trigger)}`,
                    ),
                  )}
                `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.map((rows) => rows.map((row) => row.command_id)),
                  Effect.orElseSucceed(() => false as const),
                ));
              const retry = Option.isSome(retryAt) && accepted !== false && accepted.length === 0;
              // A dispatched scheduled run keeps the cadence of its slot, as when it finishes.
              const keepCadence =
                accepted !== false && accepted.some((id) => id.endsWith(":scheduled"));
              yield* sql`
                UPDATE scheduled_tasks
                SET last_run_status = 'failed',
                    last_run_error = 'Run was interrupted by a server restart.',
                    thread_id = ${recoveredWebhookThread},
                    next_run_at = ${retry ? iso(retryAt.value) : keepCadence ? nextRunAfterRun(task, now, task.nextRunAt) : next},
                    updated_at = ${iso(now)},
                    run_count = run_count + CASE WHEN ${retry ? 1 : 0} = 1 THEN 0 WHEN EXISTS (
                      SELECT 1 FROM scheduled_task_webhook_pending
                      WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                    ) THEN 0 ELSE 1 END
                WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
              `;
              return;
            }
            yield* Effect.logWarning(
              "Recovering undecodable schedule task row without rescheduling",
              { taskId: row.task_id, cause: decoded.failure },
            );
            yield* sql`
              UPDATE scheduled_tasks
              SET last_run_status = 'failed',
                  last_run_error = 'Run was interrupted by a server restart.',
                  updated_at = ${iso(now)},
                  run_count = run_count + CASE WHEN EXISTS (
                    SELECT 1 FROM scheduled_task_webhook_pending
                    WHERE task_id IS ${row.task_id} AND state = 'running'
                        AND delivery_id = scheduled_tasks.last_run_webhook_delivery_id
                  ) THEN 0 ELSE 1 END
              WHERE task_id IS ${row.task_id} AND last_run_status = 'running'
            `;
          }),
        { concurrency: 1, discard: true },
      );
      yield* notifyChanged;
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not reset interrupted schedule task runs", { cause }),
      ),
    );

    // Resume outcome watches for turns a restart left unfinished.
    yield* sql<{
      task_id: ScheduledTaskId;
      last_run_at: string;
      pending_outcome_thread_id: ThreadId;
      pending_outcome_message_id: MessageId;
    }>`
      SELECT task_id, last_run_at, pending_outcome_thread_id, pending_outcome_message_id
      FROM scheduled_tasks
      WHERE pending_outcome_message_id IS NOT NULL AND last_run_at IS NOT NULL
    `.pipe(
      Effect.flatMap((rows) =>
        Effect.forEach(
          rows,
          (row) =>
            watchRunOutcome(
              row.task_id,
              row.last_run_at,
              row.pending_outcome_thread_id,
              row.pending_outcome_message_id,
            ),
          { discard: true },
        ),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Could not resume scheduled run outcome watches", { cause }),
      ),
    );

    // One source so the sweep never reads a timed-out run as interrupted before expiry marks it.
    yield* scheduler.register(
      "bot-timeouts",
      bots.expire().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not enforce Bot run time limits", { cause }),
        ),
        Effect.andThen(bots.sweepTelemetry()),
      ),
    );
    yield* scheduler.register("bot-mcp-completions", bots.reconcileMcpCompletions());
    yield* scheduler.register("scheduled-tasks", runDueTasks());

    const list: ScheduledTaskService["Service"]["list"] = () =>
      Effect.all([listRows(), bots.catalog()]).pipe(
        Effect.map(([tasks, { bots: definitions, identities }]) => ({
          tasks,
          ...(definitions.length ? { bots: definitions, botIdentities: identities } : {}),
          botFeatures: {
            skills: true,
            cloud: cloud !== null,
            fleetVersion: BOT_FLEET_VERSION,
            configPatchVersion: BOT_CONFIG_PATCH_VERSION,
            mutationVersion: BOT_MUTATION_VERSION,
            messageRequests: true,
            avatarPrepare: true,
          },
          timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
        })),
        Effect.mapError((cause) => taskError("Could not list schedule tasks.", { cause })),
      );

    const subscribeList: ScheduledTaskService["Service"]["subscribeList"] = () =>
      Stream.unwrap(
        Effect.gen(function* () {
          // Subscribe before reading to buffer concurrent changes.
          const subscription = yield* PubSub.subscribe(changesPubSub);
          return Stream.concat(
            Stream.fromEffect(list()),
            Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => list())),
          );
        }),
      );

    const requireDestinationThread = Effect.fn("ScheduledTaskService.requireDestinationThread")(
      function* (threadId: ThreadId, projectId: ProjectId, taskId: ScheduledTaskId) {
        const thread = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(
            Effect.mapError((cause) =>
              taskError("Could not read the destination thread.", { taskId, cause }),
            ),
          );
        if (thread === null || thread.deletedAt !== null) {
          return yield* taskError("That thread no longer exists.", { taskId });
        }
        if (thread.archivedAt !== null) {
          return yield* taskError(
            "That thread is archived. Unarchive it or pick another destination.",
            { taskId },
          );
        }
        if (thread.projectId !== projectId) {
          return yield* taskError("That thread belongs to a different project.", { taskId });
        }
      },
    );

    const upsertWith = Effect.fn("ScheduledTaskService.upsert")(function* (
      input: ScheduledTaskUpsertInput,
      creatorBotId: string | undefined,
      options: ScheduledTaskUpsertOptions | undefined,
      guard?: TriggerWriteGuard,
    ) {
      const uuid =
        input.commandId === undefined
          ? yield* random
              .uuidV4()
              .pipe(
                Effect.mapError((cause) =>
                  taskError("Could not generate schedule task id.", { cause }),
                ),
              )
          : null;
      const id =
        input.id ??
        (input.commandId
          ? scheduledTaskIdForCommand(input.commandId)
          : ScheduledTaskId.make(`scheduled-task:${uuid}`));

      const initialTask = yield* findTask(id);
      const lockBotId = options?.expectedBotId ?? input.botId ?? initialTask?.botId;
      // An unchanged destination is not validated (it may be archived). Inherit the
      // binding at commit time so a concurrent unbind cannot restore the old thread.
      const requestedThreadId =
        input.threadId === initialTask?.threadId ? null : (input.threadId ?? null);
      // Preserve a concurrent toggle or departure disable on an unrelated edit.
      const keepsEnabled =
        options?.preserveEnabled === true || initialTask?.enabled === input.enabled;

      const executeUpsert = Effect.gen(function* () {
        const now = yield* localNow;
        // Pre-check before any irreversible side effects (like consuming a secretRef) or async IO.
        const preTask = yield* findTask(id);
        if (options?.requireAbsent === true && preTask !== null) {
          return yield* taskError("Schedule task already exists.", { taskId: id });
        }
        if (input.requireExisting === true && preTask === null) {
          return yield* taskError("Schedule task not found.", { taskId: id });
        }
        if (
          preTask &&
          ((input.botId && preTask.botId !== input.botId) ||
            (input.id === undefined &&
              input.commandId !== undefined &&
              preTask.botId !== input.botId))
        ) {
          return yield* taskError("Cannot change a trigger's Bot.");
        }
        const preBotId = preTask?.botId ?? input.botId;
        if (options?.expectedBotId !== undefined && preBotId !== options.expectedBotId) {
          return yield* taskError("Cannot change a trigger's Bot.", { taskId: id });
        }
        const preBot = preBotId ? (yield* bots.load(preBotId)).bot : undefined;
        if (options?.grant !== undefined) {
          if (preBot !== undefined) {
            const denial = botGrantDenial(preBot, options.grant);
            if (denial !== undefined) return yield* taskError(denial, { taskId: id });
          }
          if (preTask !== null) {
            const denial = taskGrantDenial(preTask, options.grant);
            if (denial !== undefined) return yield* taskError(denial, { taskId: id });
          }
        }
        const preserveTitle = options?.preserveTitle === true;
        const preservePrompt = options?.preservePrompt === true;
        const preserveSchedule = options?.preserveSchedule === true;
        const preEnabled = keepsEnabled && preTask !== null ? preTask.enabled : input.enabled;
        const preScheduleType =
          preserveSchedule && preTask !== null ? preTask.schedule.type : input.schedule.type;
        const prePrompt = preservePrompt && preTask !== null ? preTask.prompt : input.prompt;
        if (options?.callingBotId !== undefined) {
          const callingBot = (yield* bots.load(options.callingBotId)).bot;
          if (callingBot.scheduling === "disabled") {
            return yield* taskError("Bot scheduling permission denied.", { taskId: id });
          }
          if (preTask !== null && !canManageTrigger(callingBot, preTask)) {
            return yield* taskError("Bot scheduling permission denied.", { taskId: id });
          }
          if (
            callingBot.scheduling === "self" &&
            (preBotId !== callingBot.id || preScheduleType === "webhook")
          ) {
            return yield* taskError("Bot scheduling permission denied.", { taskId: id });
          }
        }
        if (!preBot && !prePrompt.trim()) {
          return yield* taskError("A scheduled task needs a prompt.");
        }
        if (preBot && input.gateScript) {
          return yield* taskError("Bot triggers cannot run gate scripts.");
        }
        // A webhook task the policy blocks can still be edited while it is off.
        if (preEnabled && preScheduleType === "webhook" && webhookPolicyBlock !== undefined) {
          return yield* taskError(
            webhookPolicyBlock,
            input.id === undefined ? {} : { taskId: input.id },
          );
        }

        const preProjectId = preBot ? preBot.projectId : input.projectId;
        const preRuntimeMode = preBot ? preBot.runtimeMode : input.runtimeMode;
        const preThreadMode = preBot ? ("new_thread" as const) : resolveThreadMode(input, preTask);
        const preKeptThreadId = preBot
          ? null
          : (requestedThreadId ??
            (input.unbindThread === true ? null : (preTask?.threadId ?? null)));
        const preMovedOffThread =
          !preBot &&
          preTask !== null &&
          preTask.projectId !== preProjectId &&
          preKeptThreadId === preTask.threadId;
        const preThreadId =
          preThreadMode === "new_thread" || preMovedOffThread ? null : preKeptThreadId;
        if (preThreadId !== null && preThreadId !== preTask?.threadId) {
          yield* requireDestinationThread(preThreadId, preProjectId, id);
        }
        // Refused on save rather than at run time; checked before consuming any webhook secretRef.
        const preModeDenial =
          preEnabled && preThreadId === null
            ? managedRuntimeModeDenial(managedPolicy.summary, preRuntimeMode)
            : undefined;
        if (preModeDenial !== undefined) return yield* taskError(preModeDenial, { taskId: id });

        const resolvedWorkspaceStrategy = preBot
          ? ({ type: "root" } as const)
          : yield* resolveWorkspaceStrategy(preProjectId, input.workspaceStrategy);

        const generatedWebhookToken =
          preScheduleType === "webhook" || input.schedule.type === "webhook"
            ? yield* newWebhookToken
            : null;

        let consumedSecretFromRef: string | undefined = undefined;
        if (
          !(preserveSchedule && preTask !== null) &&
          input.schedule.type === "webhook" &&
          input.schedule.signature != null &&
          input.schedule.signature.secretRef !== undefined
        ) {
          const existingCreds = preTask === null ? null : yield* findWebhookCredentials(id);
          const replay = input.commandId !== undefined && existingCreds?.secret != null;
          const fromRef = yield* secretRequests
            .consume({ ref: input.schedule.signature.secretRef, projectId: preProjectId })
            .pipe(
              Effect.catch((error) =>
                replay ? Effect.undefined : Effect.fail(taskError(error.message, { taskId: id })),
              ),
            );
          consumedSecretFromRef = fromRef;
        }

        const origin = yield* readWebhookOrigin;

        const commitResult = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (guard !== undefined) yield* guard.beforeWrite;
              const [latestRow] = yield* getRowInTx(id);
              if (options?.requireAbsent === true && latestRow !== undefined) {
                return yield* taskError("Schedule task already exists.", { taskId: id });
              }
              if (input.requireExisting === true && latestRow === undefined) {
                return yield* taskError("Schedule task not found.", { taskId: id });
              }
              const cloudBotIdsInTx =
                latestRow?.bot_id != null
                  ? yield* sql<{ id: string }>`
                      SELECT id FROM ultra_bots WHERE json_extract(definition,'$.cloudMode') IS NOT NULL
                    `.pipe(Effect.map((rows) => new Set(rows.map((r) => r.id))))
                  : null;
              const latestTask =
                latestRow === undefined
                  ? null
                  : yield* decodeRow(latestRow, origin, cloudBotIdsInTx, cloud?.origin ?? null);
              if (
                latestTask &&
                ((input.botId && latestTask.botId !== input.botId) ||
                  (input.id === undefined &&
                    input.commandId !== undefined &&
                    latestTask.botId !== input.botId))
              ) {
                return yield* taskError("Cannot change a trigger's Bot.");
              }
              const botId = latestTask?.botId ?? input.botId;
              if (options?.expectedBotId !== undefined && botId !== options.expectedBotId) {
                return yield* taskError("Cannot change a trigger's Bot.", { taskId: id });
              }
              const bot = botId ? (yield* bots.load(botId)).bot : undefined;
              if (options?.grant !== undefined) {
                if (bot !== undefined) {
                  const denial = botGrantDenial(bot, options.grant);
                  if (denial !== undefined) return yield* taskError(denial, { taskId: id });
                }
                if (latestTask !== null) {
                  const denial = taskGrantDenial(latestTask, options.grant);
                  if (denial !== undefined) return yield* taskError(denial, { taskId: id });
                }
              }
              const preserveLiveSchedule = preserveSchedule && latestTask !== null;
              const effectiveScheduleType = preserveLiveSchedule
                ? latestTask.schedule.type
                : input.schedule.type;
              const effectiveTitle =
                preserveTitle && latestTask !== null ? latestTask.title : input.title;
              const effectivePrompt =
                preservePrompt && latestTask !== null ? latestTask.prompt : input.prompt;
              const effectiveEnabled =
                keepsEnabled && latestTask !== null ? latestTask.enabled : input.enabled;

              if (options?.callingBotId !== undefined) {
                const callingBot = (yield* bots.load(options.callingBotId)).bot;
                if (callingBot.scheduling === "disabled") {
                  return yield* taskError("Bot scheduling permission denied.", { taskId: id });
                }
                if (latestTask !== null && !canManageTrigger(callingBot, latestTask)) {
                  return yield* taskError("Bot scheduling permission denied.", { taskId: id });
                }
                if (
                  callingBot.scheduling === "self" &&
                  (botId !== callingBot.id || effectiveScheduleType === "webhook")
                ) {
                  return yield* taskError("Bot scheduling permission denied.", { taskId: id });
                }
              }
              if (!bot && !effectivePrompt.trim()) {
                return yield* taskError("A scheduled task needs a prompt.");
              }
              if (bot && input.gateScript) {
                return yield* taskError("Bot triggers cannot run gate scripts.");
              }

              const effectiveInput = bot
                ? {
                    ...input,
                    title: effectiveTitle,
                    prompt: effectivePrompt,
                    enabled: effectiveEnabled,
                    projectId: bot.projectId,
                    modelSelection: bot.modelSelection,
                    runtimeMode: bot.runtimeMode,
                    interactionMode: bot.interactionMode,
                    threadId: null,
                    threadMode: "new_thread" as const,
                    // A Bot queues its own runs, so its triggers never steer.
                    sendMode: "queue" as const,
                    workspaceStrategy: { type: "root" as const },
                  }
                : {
                    ...input,
                    title: effectiveTitle,
                    prompt: effectivePrompt,
                    enabled: effectiveEnabled,
                    threadId: requestedThreadId,
                  };

              if (
                effectiveInput.enabled &&
                effectiveScheduleType === "webhook" &&
                webhookPolicyBlock !== undefined
              ) {
                return yield* taskError(
                  webhookPolicyBlock,
                  input.id === undefined ? {} : { taskId: input.id },
                );
              }

              const threadMode = resolveThreadMode(effectiveInput, latestTask);
              const keptThreadId =
                effectiveInput.threadId ??
                (effectiveInput.unbindThread === true ? null : (latestTask?.threadId ?? null));
              const movedOffThread =
                latestTask !== null &&
                latestTask.projectId !== effectiveInput.projectId &&
                keptThreadId === latestTask.threadId;
              const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;

              const modeDenial =
                effectiveInput.enabled && threadId === null
                  ? managedRuntimeModeDenial(managedPolicy.summary, effectiveInput.runtimeMode)
                  : undefined;
              if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });

              // Preserve live schedule (when caller omitted schedule via preserveSchedule) or
              // omitted advanced webhook fields against the LIVE row inside the write lock,
              // while explicit null/[]/{} clear the corresponding field.
              const latestWebhook =
                latestTask?.schedule.type === "webhook" ? latestTask.schedule : null;
              const schedule: ScheduledTask["schedule"] = preserveLiveSchedule
                ? latestTask.schedule
                : effectiveInput.schedule.type === "webhook"
                  ? {
                      type: "webhook",
                      signature:
                        effectiveInput.schedule.signature === undefined
                          ? (latestWebhook?.signature ?? null)
                          : effectiveInput.schedule.signature === null
                            ? null
                            : {
                                header: effectiveInput.schedule.signature.header.toLowerCase(),
                                encoding: effectiveInput.schedule.signature.encoding,
                                prefix: effectiveInput.schedule.signature.prefix,
                              },
                      maxDeliveryAgeMinutes:
                        effectiveInput.schedule.maxDeliveryAgeMinutes === undefined
                          ? (latestWebhook?.maxDeliveryAgeMinutes ?? null)
                          : effectiveInput.schedule.maxDeliveryAgeMinutes,
                      ...(effectiveInput.schedule.dedupe === undefined
                        ? normalizeWebhookDedupe(latestWebhook?.dedupe)
                        : normalizeWebhookDedupe(effectiveInput.schedule.dedupe)),
                      ...webhookFilters(
                        effectiveInput.schedule.filters === undefined
                          ? latestWebhook?.filters
                          : effectiveInput.schedule.filters,
                      ),
                    }
                  : effectiveInput.schedule.type === "once"
                    ? {
                        type: "once",
                        runAt: iso(DateTime.makeUnsafe(effectiveInput.schedule.runAt)),
                      }
                    : effectiveInput.schedule;

              let webhook: {
                readonly token: string | null;
                readonly secret: string | null;
                readonly secretChanged: boolean;
              };
              if (preserveLiveSchedule) {
                if (schedule.type === "webhook") {
                  const token = latestRow?.webhook_token ?? generatedWebhookToken;
                  const secret =
                    schedule.signature == null ? null : (latestRow?.webhook_secret ?? null);
                  if (schedule.signature != null && secret === null) {
                    return yield* taskError("A webhook signature check needs a signing secret.", {
                      taskId: id,
                    });
                  }
                  webhook = { token, secret, secretChanged: false };
                } else {
                  webhook = { token: null, secret: null, secretChanged: false };
                }
              } else if (effectiveInput.schedule.type === "webhook") {
                const token = latestRow?.webhook_token ?? generatedWebhookToken;
                const signatureInput = effectiveInput.schedule.signature;
                const effectiveSignature = schedule.type === "webhook" ? schedule.signature : null;
                const provided =
                  signatureInput?.secretRef === undefined
                    ? signatureInput?.secret
                    : consumedSecretFromRef;
                const secret =
                  effectiveSignature == null
                    ? null
                    : (provided ?? latestRow?.webhook_secret ?? null);
                const secretChanged =
                  signatureInput === null || provided !== undefined || latestRow === undefined;
                if (effectiveSignature != null && secret === null) {
                  return yield* taskError("A webhook signature check needs a signing secret.", {
                    taskId: id,
                  });
                }
                webhook = { token, secret, secretChanged };
              } else {
                webhook = { token: null, secret: null, secretChanged: true };
              }

              // An unsigned webhook saved before this rule can still be edited while it is off.
              const pausesUnsignedWebhook =
                !effectiveInput.enabled &&
                latestTask !== null &&
                isUnsignedWebhookTrigger(latestTask);
              if (
                bot?.runtimeMode === "full-access" &&
                schedule.type === "webhook" &&
                webhook.secret === null &&
                !pausesUnsignedWebhook
              ) {
                return yield* taskError(UNSIGNED_FULL_ACCESS_WEBHOOK, { taskId: id });
              }

              if (bot?.cloudMode !== undefined && (effectiveInput.enabled || latestTask === null)) {
                const localTz = DateTime.zoneToString(DateTime.zoneMakeLocal());
                const cloudValidationError = UltraBotCloud.validateCloudSyncTrigger({
                  taskId: id,
                  botId: bot.id,
                  title: effectiveInput.title,
                  timeZone: UltraBotCloud.isValidCloudTimeZone(localTz) ? localTz : "UTC",
                  schedule,
                  webhookToken: webhook.token,
                  webhookSecret: webhook.secret,
                });
                if (cloudValidationError !== null) {
                  return yield* taskError(cloudValidationError, { taskId: id });
                }
              }

              const scheduleUnchanged =
                latestTask !== null &&
                latestTask.enabled === effectiveInput.enabled &&
                isSameSchedule(latestTask.schedule, schedule);
              if (!scheduleUnchanged) {
                yield* requireFutureOnce({ enabled: effectiveInput.enabled, schedule }, now, id);
              }
              const gateScript =
                effectiveInput.gateScript === undefined
                  ? latestTask?.gateScript
                  : effectiveInput.gateScript;
              const creator = latestTask ? latestTask.creatorBotId : creatorBotId;
              const task: ScheduledTask = {
                id,
                ...(botId ? { botId } : {}),
                ...(creator ? { creatorBotId: creator } : {}),
                title: effectiveInput.title,
                prompt: effectiveInput.prompt,
                enabled: effectiveInput.enabled,
                schedule,
                projectId: effectiveInput.projectId,
                threadId,
                threadMode,
                // Omitted keeps the stored mode, so clients and tools that predate it keep it on re-save.
                sendMode: effectiveInput.sendMode ?? latestTask?.sendMode ?? "queue",
                workspaceStrategy: bot ? { type: "root" } : resolvedWorkspaceStrategy,
                modelSelection: effectiveInput.modelSelection,
                runtimeMode: effectiveInput.runtimeMode,
                interactionMode: effectiveInput.interactionMode,
                createdBy:
                  latestTask?.createdBy ??
                  initialTask?.createdBy ??
                  effectiveInput.createdBy ??
                  "user",
                creationSource:
                  latestTask?.creationSource ?? effectiveInput.creationSource ?? "web",
                createdAt: latestTask?.createdAt ?? iso(now),
                updatedAt: iso(now),
                nextRunAt: scheduleUnchanged
                  ? latestTask.nextRunAt
                  : nextRunAt({ enabled: effectiveInput.enabled, schedule }, now),
                lastRunAt: latestTask?.lastRunAt ?? null,
                lastRunStatus: latestTask?.lastRunStatus ?? "never",
                lastRunError: latestTask?.lastRunError ?? null,
                ...(latestTask?.lastRunQueued === true ? { lastRunQueued: true } : {}),
                ...(latestTask?.lastRunInProgress === true ? { lastRunInProgress: true } : {}),
                runCount: latestTask?.runCount ?? 0,
                ...(gateScript == null ? {} : { gateScript }),
              };
              yield* saveTask(
                task,
                input.requireExisting === true,
                effectiveInput.sendMode,
                scheduleUnchanged ? latestTask.schedule : null,
                threadId === null && effectiveInput.unbindThread === true
                  ? (latestTask?.threadId ?? null)
                  : null,
                webhook,
                options?.requireAbsent === true,
              );
              if (
                bot?.cloudMode !== undefined &&
                webhook.secretChanged &&
                latestRow !== undefined &&
                latestRow.webhook_secret === webhook.secret
              ) {
                yield* recordCloudSecretChangedIntentInTx(id);
              }
              const scheduleChanged =
                latestTask !== null && !isSameSchedule(latestTask.schedule, schedule);
              if (guard !== undefined) yield* guard.afterWrite;
              return {
                task,
                isCloudBot: bot?.cloudMode !== undefined,
                cancelPendingEvent:
                  latestTask !== null && (!effectiveInput.enabled || scheduleChanged),
                clearEventGuards: scheduleChanged,
              };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError("Could not save schedule task.", { taskId: id, cause }),
            ),
          );

        if (commitResult.cancelPendingEvent) {
          yield* cancelPendingEventTrigger(id, commitResult.clearEventGuards);
        }
        if (commitResult.isCloudBot) {
          yield* wakeCloudSync();
        }
        yield* notifyChanged;
        return { task: (yield* findTask(id)) ?? commitResult.task };
      });

      // A guarded write runs inside the caller's hold of the Bot lock.
      return guard === undefined && options !== undefined && lockBotId !== undefined
        ? yield* bots.withBotLock(lockBotId, executeUpsert)
        : yield* executeUpsert;
    });
    const upsert: ScheduledTaskService["Service"]["upsert"] = (input, creatorBotId, options) =>
      upsertWith(input, creatorBotId, options);

    const checkEnable = Effect.fn("ScheduledTaskService.checkEnable")(function* (
      existing: Pick<ScheduledTask, "id" | "schedule" | "runtimeMode" | "threadId"> & {
        readonly webhook: { readonly hasSecret: boolean } | undefined;
      },
      owner: Pick<UltraBot, "runtimeMode"> | null,
    ) {
      if (existing.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(webhookPolicyBlock, { taskId: existing.id });
      }
      if (owner?.runtimeMode === "full-access" && isUnsignedWebhookTrigger(existing)) {
        return yield* taskError(UNSIGNED_FULL_ACCESS_WEBHOOK, { taskId: existing.id });
      }
      const modeDenial =
        existing.threadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
          : undefined;
      if (modeDenial !== undefined) {
        return yield* taskError(modeDenial, { taskId: existing.id });
      }
    });

    const resumeTriggers = Effect.fn("ScheduledTaskService.resumeTriggers")(function* (
      bot: UltraBot,
    ) {
      const now = yield* localNow;
      // Webhooks go last: one caller ignores refusals, and a refused webhook must not leave the
      // Bot's timers unscheduled.
      const rows = yield* sql<
        Pick<ScheduledTaskRow, "task_id" | "schedule_json" | "next_run_at" | "webhook_secret">
      >`SELECT task_id,schedule_json,next_run_at,webhook_secret FROM scheduled_tasks WHERE bot_id=${bot.id} AND enabled=1
        ORDER BY json_extract(schedule_json,'$.type')='webhook', created_at, task_id`;
      for (const row of rows) {
        const id = ScheduledTaskId.make(row.task_id);
        const schedule = yield* decodeScheduleJson(row.schedule_json);
        if (schedule.type === "once" && row.next_run_at === null) continue;
        yield* checkEnable(
          {
            id,
            schedule,
            runtimeMode: bot.runtimeMode,
            threadId: null,
            webhook: { hasSecret: row.webhook_secret !== null },
          },
          bot,
        );
        const task = { enabled: true, schedule };
        yield* requireFutureOnce(task, now, id);
        yield* sql`UPDATE scheduled_tasks SET next_run_at=${nextRunAt(task, now)}, updated_at=${iso(now)} WHERE task_id=${id}`;
      }
    });

    const setEnabledInTx = Effect.fnUntraced(function* (
      input: ScheduledTaskSetEnabledInput,
      origin: WebhookOrigin | null,
    ) {
      const existing = yield* findTask(input.id, origin);
      if (existing === null) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      if (existing.enabled === input.enabled) return { task: existing, changed: false };
      if (input.enabled) {
        const owner = existing.botId === undefined ? null : yield* bots.load(existing.botId);
        yield* checkEnable({ ...existing, webhook: existing.webhook }, owner?.bot ?? null);
      }
      const now = yield* localNow;
      yield* requireFutureOnce(
        { enabled: input.enabled, schedule: existing.schedule },
        now,
        input.id,
      );
      const next = nextRunAt({ enabled: input.enabled, schedule: existing.schedule }, now);
      // RETURNING so a task deleted between the load and this UPDATE is a
      // visible not-found error, not a false success.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET enabled = ${input.enabled ? 1 : 0},
              next_run_at = ${next},
              updated_at = ${iso(now)}
          WHERE task_id = ${input.id}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not update schedule task.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task not found.", { taskId: input.id });
      }
      return {
        task: { ...existing, enabled: input.enabled, nextRunAt: next, updatedAt: iso(now) },
        changed: true,
      };
    });

    const setEnabled: ScheduledTaskService["Service"]["setEnabled"] = Effect.fn(
      "ScheduledTaskService.setEnabled",
    )(function* (input) {
      const origin = yield* readWebhookOrigin;
      const existing = yield* findTask(input.id, origin);
      if (existing !== null && existing.enabled === input.enabled) return { task: existing };
      const result = yield* sql
        .withTransaction(setEnabledInTx(input, origin))
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not update schedule task.", { taskId: input.id, cause }),
          ),
        );
      if (!result.changed) return { task: result.task };
      if (!input.enabled) yield* cancelPendingEventTrigger(input.id);
      if (result.task.botId !== undefined) {
        const owner = yield* bots.load(result.task.botId).pipe(Effect.orElseSucceed(() => null));
        if (owner?.bot.cloudMode !== undefined) yield* wakeCloudSync();
      }
      yield* notifyChanged;
      return { task: result.task };
    });

    const forgetWebhookTask = (id: ScheduledTaskId) =>
      Effect.all(
        [
          Ref.update(webhookRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookRejectedRateWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookDedupeLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookFilteredLogWindows, (windows) => {
            const next = new Map(windows);
            next.delete(id);
            return next;
          }),
          Ref.update(webhookPermits, (permits) => {
            const next = new Map(permits);
            next.delete(id);
            return next;
          }),
        ],
        { discard: true },
      );

    const deleteWith = Effect.fn("ScheduledTaskService.delete")(function* (
      input: ScheduledTaskDeleteInput,
      options: ScheduledTaskDeleteOptions | undefined,
      guard?: TriggerWriteGuard,
    ) {
      const initial = yield* findTask(input.id).pipe(Effect.orElseSucceed(() => null));
      const lockBotId = options?.expectedBotId ?? initial?.botId;

      const executeDelete = Effect.gen(function* () {
        if (options === undefined) {
          const owner =
            initial?.botId !== undefined
              ? yield* bots.load(initial.botId).pipe(Effect.orElseSucceed(() => null))
              : null;
          yield* deleteRow(input.id);
          yield* cancelPendingEventTrigger(input.id, true);
          yield* forgetWebhookTask(input.id);
          if (owner?.bot.cloudMode !== undefined) {
            yield* wakeCloudSync();
          }
          yield* notifyChanged;
          return { id: input.id };
        }

        const origin = yield* readWebhookOrigin;
        const wasCloudBot = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (guard !== undefined) yield* guard.beforeWrite;
              const [latestRow] = yield* getRowInTx(input.id);
              if (latestRow === undefined) return false;
              const cloudBotIdsInTx =
                latestRow.bot_id != null
                  ? yield* sql<{ id: string }>`
                      SELECT id FROM ultra_bots WHERE json_extract(definition,'$.cloudMode') IS NOT NULL
                    `.pipe(Effect.map((rows) => new Set(rows.map((r) => r.id))))
                  : null;
              const latestTask = yield* decodeRow(
                latestRow,
                origin,
                cloudBotIdsInTx,
                cloud?.origin ?? null,
              );
              if (
                options.expectedBotId !== undefined &&
                latestTask.botId !== options.expectedBotId
              ) {
                return yield* taskError("Task does not belong to that Bot.", { taskId: input.id });
              }
              const ownerBot =
                latestTask.botId !== undefined
                  ? (yield* bots.load(latestTask.botId)).bot
                  : undefined;
              if (options.grant !== undefined) {
                const taskDenial = taskGrantDenial(latestTask, options.grant);
                if (taskDenial !== undefined) {
                  return yield* taskError(taskDenial, { taskId: input.id });
                }
                if (ownerBot !== undefined) {
                  const botDenial = botGrantDenial(ownerBot, options.grant);
                  if (botDenial !== undefined) {
                    return yield* taskError(botDenial, { taskId: input.id });
                  }
                }
              }
              if (options.callingBotId !== undefined) {
                const callingBot = (yield* bots.load(options.callingBotId)).bot;
                if (
                  callingBot.scheduling === "disabled" ||
                  !canManageTrigger(callingBot, latestTask)
                ) {
                  return yield* taskError("Bot scheduling permission denied.", {
                    taskId: input.id,
                  });
                }
              }
              yield* sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${input.id}`;
              yield* sql`DELETE FROM scheduled_tasks WHERE task_id = ${input.id}`;
              if (guard !== undefined) yield* guard.afterWrite;
              return ownerBot?.cloudMode !== undefined;
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isScheduledTaskError(cause)
                ? cause
                : taskError("Could not delete schedule task.", { taskId: input.id, cause }),
            ),
          );

        yield* cancelPendingEventTrigger(input.id, true);
        yield* forgetWebhookTask(input.id);
        if (wasCloudBot) yield* wakeCloudSync();
        yield* notifyChanged;
        return { id: input.id };
      });

      return guard === undefined && options !== undefined && lockBotId !== undefined
        ? yield* bots.withBotLock(lockBotId, executeDelete)
        : yield* executeDelete;
    });
    const deleteTask: ScheduledTaskService["Service"]["delete"] = (input, options) =>
      deleteWith(input, options);

    const deleteForThread = Effect.fn("ScheduledTaskService.deleteForThread")(function* (
      threadId: ThreadId,
    ) {
      // Check the current binding in the transaction: an automation may have
      // been unbound or moved since thread deletion queued this cleanup.
      const removed = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`
            DELETE FROM scheduled_task_webhook_deliveries
            WHERE task_id IN (SELECT task_id FROM scheduled_tasks WHERE thread_id = ${threadId})
          `;
            return yield* sql<{ task_id: ScheduledTaskId }>`
            DELETE FROM scheduled_tasks WHERE thread_id = ${threadId} RETURNING task_id
          `;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not delete thread's schedule tasks.", { cause }),
          ),
        );
      yield* Effect.forEach(removed, ({ task_id }) => forgetWebhookTask(task_id), {
        discard: true,
      });
      if (removed.length > 0) yield* notifyChanged;
    });

    const moveThreadTasks: ScheduledTaskService["Service"]["moveThreadTasks"] = Effect.fn(
      "ScheduledTaskService.moveThreadTasks",
    )(function* (input) {
      if (input.threadIds.length === 0) return;
      const moved = yield* sql<{ task_id: ScheduledTaskId }>`
        UPDATE scheduled_tasks SET project_id = ${input.projectId}
        WHERE project_id != ${input.projectId} AND thread_id IN ${sql.in(input.threadIds)}
        RETURNING task_id
      `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not move the thread's schedule tasks.", { cause }),
        ),
      );
      if (moved.length > 0) yield* notifyChanged;
    });

    const runNow: ScheduledTaskService["Service"]["runNow"] = Effect.fn(
      "ScheduledTaskService.runNow",
    )(function* (input: ScheduledTaskRunNowInput) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type === "webhook") {
        return yield* taskError("Webhook tasks run when their URL receives a request.", {
          taskId: input.id,
        });
      }
      return yield* runTask(task, "manual").pipe(
        Effect.mapError((cause) =>
          isScheduledTaskError(cause)
            ? cause
            : taskError("Could not run schedule task.", { taskId: input.id, cause }),
        ),
      );
    });

    const rotateWebhookToken: ScheduledTaskService["Service"]["rotateWebhookToken"] = Effect.fn(
      "ScheduledTaskService.rotateWebhookToken",
    )(function* (input) {
      const task = yield* loadTask(input.id);
      if (task.schedule.type !== "webhook") {
        return yield* taskError("Only webhook tasks have a URL token.", { taskId: input.id });
      }
      const token = yield* newWebhookToken;
      const now = yield* localNow;
      // Matching created_at keeps a rotation from landing on a task deleted
      // and recreated under the same id since it was loaded.
      const updated = yield* sql<{ task_id: string }>`
          UPDATE scheduled_tasks
          SET webhook_token = ${token}, updated_at = ${iso(now)}
          WHERE task_id = ${input.id} AND created_at = ${task.createdAt}
          RETURNING task_id
        `.pipe(
        Effect.mapError((cause) =>
          taskError("Could not rotate webhook token.", { taskId: input.id, cause }),
        ),
      );
      if (updated.length === 0) {
        return yield* taskError("Schedule task was deleted or replaced.", { taskId: input.id });
      }
      if (task.botId !== undefined) {
        const owner = yield* bots.load(task.botId).pipe(Effect.orElseSucceed(() => null));
        if (owner?.bot.cloudMode !== undefined) {
          yield* wakeCloudSync();
        }
      }
      yield* notifyChanged;
      return { task: yield* loadTask(input.id) };
    });

    const deliveryHeaders = (row: WebhookDeliverySummaryRow): Readonly<Record<string, string>> =>
      Option.getOrElse(decodeHeadersJson(row.headers_json), () => ({}));
    const decodeDeliverySummary = (row: WebhookDeliverySummaryRow) => ({
      id: ScheduledTaskWebhookDeliveryId.make(row.delivery_id),
      taskId: ScheduledTaskId.make(row.task_id),
      receivedAt: row.received_at,
      method: row.method,
      contentType: deliveryHeaders(row)["content-type"] ?? null,
      bodyBytes: row.body_bytes,
      outcome: row.outcome as ScheduledTaskWebhookDeliveryOutcome,
      signatureVerified: row.signature_verified === 1,
      pendingWindow: row.outcome === "accepted" && row.pending_window === 1,
      missingFields: Option.getOrElse(decodeMissingFieldsJson(row.missing_fields_json), () => []),
      error: row.error,
    });

    const listWebhookDeliveries: ScheduledTaskService["Service"]["listWebhookDeliveries"] = (
      input,
    ) =>
      sql<WebhookDeliverySummaryRow>`
        SELECT
          d.delivery_id, d.task_id, d.received_at, d.method, d.headers_json,
          d.body_bytes, d.outcome, d.signature_verified, d.missing_fields_json, d.error,
          EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
        FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id}
        ORDER BY received_at DESC, rowid DESC
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.map((rows) => ({
          deliveries: rows
            .filter(
              (row) => input.acceptAnyOutcome === true || LEGACY_DELIVERY_OUTCOMES.has(row.outcome),
            )
            .map(decodeDeliverySummary),
        })),
        Effect.mapError((cause) =>
          taskError("Could not list webhook deliveries.", { taskId: input.id, cause }),
        ),
      );

    const getWebhookDelivery: ScheduledTaskService["Service"]["getWebhookDelivery"] = Effect.fn(
      "ScheduledTaskService.getWebhookDelivery",
    )(function* (input) {
      const rows = yield* sql<WebhookDeliveryRow>`
          SELECT d.*, EXISTS (SELECT 1 FROM scheduled_task_webhook_pending p
            WHERE p.delivery_id = d.delivery_id AND p.state IN ('pending', 'dispatching')) AS pending_window
          FROM scheduled_task_webhook_deliveries d WHERE task_id = ${input.id} AND delivery_id = ${input.deliveryId}
        `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError("Could not load webhook delivery.", { taskId: input.id, cause }),
        ),
      );
      const row = rows[0];
      if (
        row === undefined ||
        (input.acceptAnyOutcome !== true && !LEGACY_DELIVERY_OUTCOMES.has(row.outcome))
      ) {
        return yield* taskError("Webhook delivery not found.", { taskId: input.id });
      }
      return {
        delivery: {
          ...decodeDeliverySummary(row),
          query: row.query,
          headers: deliveryHeaders(row),
          body: row.body,
          bodyTruncated: row.body_truncated === 1,
          renderedPrompt: row.rendered_prompt,
        },
      };
    });

    const deliveryRequestBody = (request: WebhookTriggerRequest) => {
      const truncated = request.body.byteLength > WEBHOOK_DELIVERY_LOG_BODY_LIMIT;
      return {
        truncated,
        // Streaming decode drops a character the byte limit split, instead of ending in U+FFFD.
        body: truncated
          ? new TextDecoder().decode(request.body.subarray(0, WEBHOOK_DELIVERY_LOG_BODY_LIMIT), {
              stream: true,
            })
          : request.bodyText,
      };
    };
    const replaceDeliveryRequest = (deliveryId: string, request: WebhookTriggerRequest) => {
      const logged = deliveryRequestBody(request);
      return sql`UPDATE scheduled_task_webhook_deliveries SET
        method = ${request.method}, query = ${redactQuery(request.query)},
        headers_json = ${encodeHeadersJson(redactHeaders(request.headers))}, body = ${logged.body},
        body_bytes = ${request.body.byteLength}, body_truncated = ${logged.truncated ? 1 : 0}
        WHERE delivery_id = ${deliveryId}`.pipe(Effect.asVoid, Effect.mapError(dedupeError));
    };

    // Each suppression bucket retains its own rows, never real run history.
    const deliveryBucket = (outcome: string, error: string | undefined) =>
      outcome === "filtered"
        ? "filtered"
        : outcome === "duplicate" ||
            outcome === "coalesced" ||
            outcome === "rate_limited" ||
            error === PROMPT_TOO_LONG
          ? "dedupe"
          : "main";
    const pruneDeliveries = (
      taskId: string,
      retentionBucket: ReturnType<typeof deliveryBucket>,
    ) => {
      const rowBucket = sql.literal(`CASE WHEN outcome = 'filtered' THEN 'filtered'
        WHEN outcome IN ('duplicate', 'coalesced', 'rate_limited') OR error = 'The filled-in prompt is too long.' THEN 'dedupe'
        ELSE 'main' END`);
      return sql`
        DELETE FROM scheduled_task_webhook_deliveries
        WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
          AND delivery_id NOT IN (
            SELECT delivery_id FROM scheduled_task_webhook_deliveries
            WHERE task_id = ${taskId} AND ${rowBucket} = ${retentionBucket}
            ORDER BY received_at DESC, rowid DESC
            LIMIT ${retentionBucket === "main" ? WEBHOOK_DELIVERY_RETENTION : retentionBucket === "filtered" ? WEBHOOK_FILTERED_DELIVERY_RETENTION : WEBHOOK_DEDUPE_DELIVERY_RETENTION}
          )
      `;
    };

    const recordDelivery = (input: {
      readonly id: string;
      readonly taskId: ScheduledTaskId;
      readonly receivedAt: string;
      readonly request: WebhookTriggerRequest;
      readonly outcome: ScheduledTaskWebhookDeliveryOutcome;
      readonly signatureVerified: boolean;
      readonly missing: ReadonlyArray<string>;
      readonly renderedPrompt: string | null;
      readonly error?: string;
    }) => {
      const { truncated, body: loggedBody } = deliveryRequestBody(input.request);
      return sql
        .withTransaction(
          Effect.gen(function* () {
            // Require the task to exist so deletes cannot leave deliveries for a recreated task.
            yield* sql`
              INSERT INTO scheduled_task_webhook_deliveries (
                delivery_id, task_id, received_at, method, query, headers_json, body,
                body_bytes, body_truncated, outcome, signature_verified,
                missing_fields_json, rendered_prompt, error
              )
              SELECT
                ${input.id}, ${input.taskId}, ${input.receivedAt}, ${input.request.method},
                ${redactQuery(input.request.query)},
                ${encodeHeadersJson(redactHeaders(input.request.headers))},
                ${loggedBody},
                ${input.request.body.byteLength}, ${truncated ? 1 : 0}, ${input.outcome},
                ${input.signatureVerified ? 1 : 0}, ${encodeMissingFieldsJson(input.missing)},
                ${input.renderedPrompt === null ? null : loggedWebhookPrompt(input.renderedPrompt)},
                ${input.error ?? null}
              WHERE EXISTS (SELECT 1 FROM scheduled_tasks WHERE task_id = ${input.taskId})
              -- A held request retried after a rate limit reuses its relay
              -- delivery id; the newer attempt replaces the logged one.
              ON CONFLICT (delivery_id) DO UPDATE SET
                outcome = excluded.outcome,
                signature_verified = excluded.signature_verified,
                missing_fields_json = excluded.missing_fields_json,
                rendered_prompt = excluded.rendered_prompt,
                error = excluded.error
            `;
            yield* pruneDeliveries(input.taskId, deliveryBucket(input.outcome, input.error));
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            taskError("Could not record webhook delivery.", { taskId: input.taskId, cause }),
          ),
        );
    };

    const markDeliveryFailed = (deliveryId: string, message: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            const [updated] = yield* sql<{ task_id: string }>`
              UPDATE scheduled_task_webhook_deliveries
              SET outcome = 'dispatch_failed', error = ${message}
              WHERE delivery_id = ${deliveryId}
              RETURNING task_id
            `;
            // An oversized prompt moves the row into the suppression bucket.
            if (updated !== undefined)
              yield* pruneDeliveries(updated.task_id, deliveryBucket("dispatch_failed", message));
          }),
        )
        .pipe(Effect.ignore);

    /** Sliding one-minute window for deliveries that can start work. */
    const takeRateSlot = (
      id: ScheduledTaskId,
      nowMs: number,
      rateWindows = webhookRateWindows,
      reservation = { at: nowMs },
    ) =>
      Ref.modify(
        rateWindows,
        (
          windows,
        ): readonly [
          "allowed" | "first_rejected" | "rejected",
          ReadonlyMap<ScheduledTaskId, RateWindow>,
        ] => {
          const current = windows.get(id);
          const recent = (current?.accepted ?? []).filter((entry) => nowMs - entry.at < 60_000);
          if (recent.length >= WEBHOOK_RATE_LIMIT_PER_MINUTE) {
            const first = current?.rejectedLogged !== true;
            return [
              first ? "first_rejected" : "rejected",
              new Map(windows).set(id, { accepted: recent, rejectedLogged: true }),
            ];
          }
          return [
            "allowed",
            new Map(windows).set(id, { accepted: [...recent, reservation], rejectedLogged: false }),
          ];
        },
      );

    const takeDedupeLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(webhookDedupeLogWindows, (windows) => {
        const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
        return recent.length >= WEBHOOK_DEDUPE_LOG_PER_MINUTE
          ? ([false, windows] as const)
          : ([true, new Map(windows).set(id, [...recent, nowMs])] as const);
      });
    const releaseReplay = (deliveryId: string) =>
      releaseWebhookReplay(deliveryId).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(dedupeError),
      );
    /** Sliding one-minute window of filtered requests written to the delivery log. */
    const takeFilteredLogSlot = (id: ScheduledTaskId, nowMs: number) =>
      Ref.modify(
        webhookFilteredLogWindows,
        (windows): readonly [boolean, ReadonlyMap<ScheduledTaskId, ReadonlyArray<number>>] => {
          const recent = (windows.get(id) ?? []).filter((at) => nowMs - at < 60_000);
          return recent.length >= WEBHOOK_FILTERED_LOG_PER_MINUTE
            ? [false, windows]
            : [true, new Map(windows).set(id, [...recent, nowMs])];
        },
      );

    const webhookPermit = Effect.fn("ScheduledTaskService.webhookPermit")(function* (
      id: ScheduledTaskId,
    ) {
      const existing = (yield* Ref.get(webhookPermits)).get(id);
      if (existing !== undefined) return existing;
      const created = yield* Semaphore.make(1);
      return yield* Ref.modify(webhookPermits, (permits) => {
        const raced = permits.get(id);
        return raced === undefined
          ? [created, new Map(permits).set(id, created)]
          : [raced, permits];
      });
    });

    const releaseFailedDelivery = Effect.fn("ScheduledTaskService.releaseFailedDelivery")(
      function* (deliveryId: string) {
        yield* releaseReplay(deliveryId);
        yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
          SELECT substr(value, ${"delivery:relay:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
          WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:relay:%'
        )`.pipe(Effect.mapError(dedupeError));
        yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
          SELECT 'cloud:' || substr(value, ${"delivery:cloud:".length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
          WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:cloud:%'
        )`.pipe(Effect.mapError(dedupeError));
        if (deliveryId.startsWith("delivery:relay:")) {
          yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${deliveryId.slice("delivery:relay:".length)}`.pipe(
            Effect.mapError(dedupeError),
          );
        } else if (deliveryId.startsWith("delivery:cloud:")) {
          yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${`cloud:${deliveryId.slice("delivery:cloud:".length)}`}`.pipe(
            Effect.mapError(dedupeError),
          );
        }
      },
      (effect) => sql.withTransaction(effect).pipe(Effect.mapError(dedupeError)),
    );

    const cleanupFencedCloudWebhook = (deliveryId: string) =>
      Effect.uninterruptible(
        sql
          .withTransaction(
            Effect.gen(function* () {
              yield* releaseReplay(deliveryId);
              if (deliveryId.startsWith("delivery:cloud:")) {
                yield* sql`
                  DELETE FROM scheduled_task_webhook_relay_deliveries
                  WHERE relay_delivery_id = ${`cloud:${deliveryId.slice("delivery:cloud:".length)}`}
                `;
              }
              yield* sql`
                DELETE FROM scheduled_task_webhook_deliveries
                WHERE delivery_id = ${deliveryId}
              `;
            }),
          )
          .pipe(Effect.ignore),
      );

    type WebhookRunResult =
      | {
          readonly completed: boolean;
          readonly status: "started" | "skipped" | "failed" | "busy";
          readonly reason?: string;
        }
      | {
          readonly completed: true;
          readonly status: "fenced";
          readonly fence: CloudDispatchFenced;
        };

    const runWebhookDeliveryOutcome = Effect.fn("ScheduledTaskService.runWebhookDelivery")(
      function* (
        task: ScheduledTask,
        deliveryId: string,
        prompt: string,
        cloudDispatch?: CloudDispatchFence,
      ): Effect.fn.Return<WebhookRunResult, ScheduledTaskError> {
        const runOutcome = (outcome: "started" | "skipped" | "failed") =>
          Effect.all([
            Effect.annotateCurrentSpan({ "scheduled_task.webhook.run_outcome": outcome }),
            Metrics.increment(Metrics.webhookRunsTotal, { outcome }),
          ]);
        const dispatched = yield* Ref.make(false);
        return yield* runTask(
          task,
          "webhook",
          { deliveryId, prompt, dispatched },
          undefined,
          cloudDispatch,
        ).pipe(
          Effect.flatMap(({ dispatchFailed, task: recorded }) =>
            dispatchFailed
              ? runOutcome("failed").pipe(
                  Effect.andThen(markDeliveryFailed(deliveryId, "The run failed to start.")),
                  Effect.andThen(releaseFailedDelivery(deliveryId)),
                  Effect.as<WebhookRunResult>({
                    completed: true,
                    status: "failed",
                    ...(recorded.lastRunError ? { reason: recorded.lastRunError } : {}),
                  }),
                )
              : runOutcome("started").pipe(
                  Effect.as<WebhookRunResult>({ completed: true, status: "started" }),
                ),
          ),
          Effect.catchTags({
            CloudDispatchFenced: (fence) =>
              Effect.succeed<WebhookRunResult>({
                completed: true,
                status: "fenced",
                fence,
              }),
            WebhookDeliverySkipped: (skipped) =>
              runOutcome("skipped").pipe(
                Effect.andThen(markDeliveryFailed(deliveryId, skipped.reason)),
                Effect.andThen(releaseFailedDelivery(deliveryId)),
                Effect.as<WebhookRunResult>({
                  completed: true,
                  status: "skipped",
                  reason: skipped.reason,
                }),
              ),
          }),
          // Dispatch success owns the replay key even if later bookkeeping fails.
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              const started = yield* Ref.get(dispatched);
              const failure = Cause.squash(cause);
              const busy =
                !started &&
                isScheduledTaskError(failure) &&
                failure.message === "Schedule task is already running.";
              yield* Effect.logWarning("Webhook dispatch failed", { taskId: task.id, cause });
              yield* runOutcome(started ? "started" : "failed");
              yield* markDeliveryFailed(
                deliveryId,
                started
                  ? "The run started, but completion could not be recorded."
                  : "The run failed to start.",
              );
              if (!started) {
                yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      const counted =
                        yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'failed'
                WHERE delivery_id = ${deliveryId} AND state = 'running' RETURNING delivery_id`;
                      if (counted.length > 0)
                        yield* sql`UPDATE scheduled_tasks SET run_count = run_count + 1
                WHERE task_id = ${task.id} AND created_at = ${task.createdAt}`;
                    }),
                  )
                  .pipe(Effect.mapError(dedupeError));
                yield* releaseFailedDelivery(deliveryId);
              }
              // Pending windows retry the same command id to finish bookkeeping.
              return {
                completed: !started,
                status: started
                  ? ("started" as const)
                  : busy
                    ? ("busy" as const)
                    : ("failed" as const),
                ...(started ? {} : { reason: dispatchErrorMessage(cause) }),
              };
            }),
          ),
        );
      },
    );

    const runWebhookDelivery = (task: ScheduledTask, deliveryId: string, prompt: string) =>
      runWebhookDeliveryOutcome(task, deliveryId, prompt).pipe(Effect.map((r) => r.completed));

    type CloudWebhookTriggerResult =
      | WebhookTriggerResult
      | { readonly _tag: "busy" }
      | { readonly _tag: "dispatch_skipped"; readonly reason: string }
      | { readonly _tag: "dispatch_failed"; readonly error: string }
      | { readonly _tag: "fenced"; readonly fence: CloudDispatchFenced };

    type WebhookIngress =
      | { readonly _tag: "external" }
      | {
          readonly _tag: "cloud";
          readonly dispatchId: string;
          readonly fence: CloudDispatchFence;
        };

    // Delivery attributes belong to the enclosing triggerWebhook span.
    const observeDelivery = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      outcome: WebhookDeliveryOutcome,
      receivedAt: DateTime.DateTime | undefined,
      now: DateTime.DateTime | undefined,
    ) {
      const source = request.relayDeliveryId === undefined ? "direct" : "relay";
      yield* Effect.annotateCurrentSpan({
        "scheduled_task.webhook.outcome": outcome,
        "scheduled_task.webhook.source": source,
      });
      yield* Metrics.increment(Metrics.webhookDeliveriesTotal, { outcome, source });
      if (request.receivedAt !== undefined && receivedAt !== undefined && now !== undefined) {
        const heldMs = Math.max(
          0,
          DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt),
        );
        yield* Effect.annotateCurrentSpan({ "scheduled_task.webhook.held_ms": heldMs });
        yield* Metric.update(Metrics.webhookHeldDelay, Duration.millis(heldMs));
      }
    });

    const triggerWebhook: ScheduledTaskService["Service"]["triggerWebhook"] = (request) =>
      triggerWebhookUnobserved(request, { _tag: "external" }).pipe(
        // Accepted deliveries may have queued a coalescing window.
        Effect.ensuring(pendingWebhooks.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source":
              request.relayDeliveryId === undefined ? "direct" : "relay",
          },
        }),
      ) as Effect.Effect<WebhookTriggerResult, ScheduledTaskError>;

    const triggerCloudWebhook = (
      request: WebhookTriggerRequest,
      dispatchId: string,
      fence: CloudDispatchFence,
    ): Effect.Effect<CloudWebhookTriggerResult, ScheduledTaskError> =>
      triggerWebhookUnobserved(request, { _tag: "cloud", dispatchId, fence }).pipe(
        Effect.ensuring(pendingWebhooks.invalidate),
        Effect.tapError(() => observeDelivery(request, "error", undefined, undefined)),
        Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
        Effect.withSpan("ScheduledTaskService.triggerCloudWebhook", {
          attributes: {
            "scheduled_task.webhook.method": request.method,
            "scheduled_task.webhook.body_bytes": request.body.byteLength,
            "scheduled_task.webhook.source": "cloud",
          },
        }),
      );

    // triggerWebhook owns the operation span and its task-id annotation.
    const triggerWebhookUnobserved = Effect.fnUntraced(function* (
      request: WebhookTriggerRequest,
      ingress: WebhookIngress,
    ): Effect.fn.Return<CloudWebhookTriggerResult, ScheduledTaskError> {
      // Refused before any lookup or log, so a blocked hook neither runs nor records a delivery.
      if (webhookPolicyBlock !== undefined) {
        return yield* observeDelivery(request, "blocked_by_policy", undefined, undefined).pipe(
          Effect.as({ _tag: "blocked_by_policy" as const }),
        );
      }
      const taskId = decodeTaskId(request.hookId);
      const notFound = observeDelivery(request, "not_found", undefined, undefined).pipe(
        Effect.as({ _tag: "not_found" as const }),
      );
      if (Option.isNone(taskId)) return yield* notFound;
      const rows = yield* getRows(taskId.value).pipe(
        Effect.mapError((cause) =>
          taskError("Could not load schedule task.", { taskId: taskId.value, cause }),
        ),
      );
      const row = rows[0];
      // A wrong token is indistinguishable from an unknown hook, so the URL
      // does not reveal which hooks exist.
      if (
        row === undefined ||
        row.webhook_token === null ||
        !(yield* constantTimeEquals(request.token, row.webhook_token).pipe(
          Effect.provideService(Digest.Digest, digest),
        ))
      ) {
        return yield* notFound;
      }
      const task = yield* decodeRow(row);
      yield* Effect.annotateCurrentSpan({ "scheduled_task.id": task.id });
      const schedule = task.schedule;
      if (schedule.type !== "webhook") return yield* notFound;

      // Enforce strict ingress separation: cloud Bot webhooks ONLY run through the trusted
      // internal cloud Worker path, never via direct local or T3 relay HTTP routes.
      if (task.botId !== undefined) {
        const ownerBot = yield* bots.load(task.botId).pipe(Effect.orElseSucceed(() => null));
        if (ingress._tag === "external" && ownerBot?.bot.cloudMode !== undefined) {
          return yield* notFound;
        }
        if (ingress._tag === "cloud" && ownerBot?.bot.cloudMode === undefined) {
          return yield* notFound;
        }
      } else if (ingress._tag === "cloud") {
        return yield* notFound;
      }

      const now = yield* localNow;
      // Anyone can reach the tunnel directly and set the relay's header, so
      // a receive time is never later than now: a future one would pin the
      // delivery in the log and slip past the task's max age.
      const receivedAt =
        request.receivedAt === undefined
          ? now
          : DateTime.min(
              Option.getOrElse(DateTime.make(request.receivedAt), () => now),
              now,
            );
      const observe = (outcome: WebhookDeliveryOutcome) =>
        observeDelivery(request, outcome, receivedAt, now);
      const claimKey =
        ingress._tag === "cloud" ? `cloud:${ingress.dispatchId}` : request.relayDeliveryId;
      const deliveryId = ScheduledTaskWebhookDeliveryId.make(
        ingress._tag === "cloud"
          ? `delivery:cloud:${ingress.dispatchId}`
          : request.relayDeliveryId === undefined
            ? `delivery:${yield* random
                .uuidV4()
                .pipe(
                  Effect.mapError((cause) =>
                    taskError("Could not generate delivery id.", { cause }),
                  ),
                )}`
            : `delivery:relay:${request.relayDeliveryId}`,
      );
      // Claimed in its own table, kept longer than the relay holds a request,
      // because the delivery log is trimmed. A rate-limited delivery stays
      // held on the relay, so it must give up its claim or the next pass
      // would treat it as already delivered.
      let claimAcquired = false;
      const releaseClaim = <A>(result: A) =>
        !claimAcquired || claimKey === undefined
          ? Effect.succeed(result)
          : sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE relay_delivery_id = ${claimKey}
              `.pipe(Effect.ignore, Effect.as(result));

      type CloudImmediateContinuation = {
        readonly _tag: "run_cloud_immediate";
        readonly prompt: string;
        readonly release: Effect.Effect<void>;
      };

      if (ingress._tag === "cloud") {
        const preAdmission = yield* Effect.result(ingress.fence.verifyBeforeCommit);
        if (Result.isFailure(preAdmission)) {
          return { _tag: "fenced" as const, fence: preAdmission.failure };
        }
      }

      // From the claim until the run is forked (or handed to durable cloud execution) nothing may
      // interrupt: a dropped request in between would leave a claimed delivery that never runs,
      // or a queue slot that is never released.
      const admission = yield* Effect.uninterruptible(
        Effect.gen(function* (): Effect.fn.Return<
          CloudWebhookTriggerResult | CloudImmediateContinuation,
          ScheduledTaskError
        > {
          if (claimKey !== undefined) {
            const insertClaim = () =>
              sql<{ relay_delivery_id: string }>`
                INSERT INTO scheduled_task_webhook_relay_deliveries
                  (relay_delivery_id, task_id, seen_at)
                VALUES (${claimKey}, ${task.id}, ${iso(now)})
                ON CONFLICT (relay_delivery_id) DO NOTHING
                RETURNING relay_delivery_id
              `.pipe(
                Effect.mapError((cause) =>
                  taskError("Could not record webhook delivery.", { taskId: task.id, cause }),
                ),
              );
            const claimed = yield* insertClaim();
            if (claimed.length === 0) {
              if (ingress._tag === "cloud") {
                if ((yield* Ref.get(activeCloudWebhookDeliveries)).has(deliveryId)) {
                  return { _tag: "busy" as const };
                }
                const messageId = MessageId.make(
                  `scheduled-task-message:${task.id}:webhook:${deliveryId}`,
                );
                const [launched] = yield* sql<{ run_id: string }>`
                  SELECT run_id FROM ultra_bot_runs
                  WHERE message_id = ${messageId} AND run_id <> ''
                  LIMIT 1
                `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.mapError((cause) =>
                    taskError("Could not inspect cloud webhook run.", { taskId: task.id, cause }),
                  ),
                );
                const [pendingRow] = yield* sql<{ delivery_id: string }>`
                  SELECT delivery_id FROM scheduled_task_webhook_pending
                  WHERE delivery_id = ${deliveryId}
                     OR EXISTS (
                       SELECT 1 FROM json_each(delivery_ids_json) WHERE value = ${deliveryId}
                     )
                  LIMIT 1
                `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.mapError((cause) =>
                    taskError("Could not inspect pending cloud webhook.", {
                      taskId: task.id,
                      cause,
                    }),
                  ),
                );
                const [resolvedRow] = yield* sql<{ outcome: string }>`
                  SELECT outcome FROM scheduled_task_webhook_deliveries
                  WHERE delivery_id = ${deliveryId}
                    AND outcome IN ('filtered', 'duplicate', 'coalesced', 'disabled', 'expired', 'rejected_signature')
                  LIMIT 1
                `.pipe(
                  NodeSqliteClient.readOnly,
                  Effect.mapError((cause) =>
                    taskError("Could not inspect cloud webhook delivery log.", {
                      taskId: task.id,
                      cause,
                    }),
                  ),
                );
                if (
                  launched !== undefined ||
                  pendingRow !== undefined ||
                  resolvedRow !== undefined
                ) {
                  const outcome =
                    resolvedRow?.outcome === "filtered"
                      ? ("filtered" as const)
                      : ("duplicate" as const);
                  yield* observe(outcome);
                  return { _tag: "accepted" as const, deliveryId, outcome };
                }
                // Prior attempt crashed after claiming but before durably launching or queuing.
                // Clear orphaned claim + replay key and resume cleanly with deterministic ids.
                yield* sql
                  .withTransaction(
                    Effect.gen(function* () {
                      yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${claimKey}`;
                      yield* sql`DELETE FROM scheduled_task_webhook_replay_keys WHERE delivery_id = ${deliveryId}`;
                    }),
                  )
                  .pipe(
                    Effect.mapError((cause) =>
                      taskError("Could not recover orphaned cloud webhook claim.", {
                        taskId: task.id,
                        cause,
                      }),
                    ),
                  );
                const reclaimed = yield* insertClaim();
                if (reclaimed.length === 0) {
                  return { _tag: "busy" as const };
                }
              } else {
                yield* observe("duplicate");
                return { _tag: "accepted" as const, deliveryId, outcome: "duplicate" as const };
              }
            }
            claimAcquired = true;
            yield* sql`
                DELETE FROM scheduled_task_webhook_relay_deliveries
                WHERE seen_at < ${iso(DateTime.subtract(now, { hours: 48 }))}
              `.pipe(Effect.ignore);
          }
          const log = (
            outcome: ScheduledTaskWebhookDeliveryOutcome,
            details: {
              readonly signatureVerified?: boolean;
              readonly missing?: ReadonlyArray<string>;
              readonly renderedPrompt?: string;
              readonly error?: string;
            } = {},
          ) =>
            recordDelivery({
              id: deliveryId,
              taskId: task.id,
              receivedAt: iso(receivedAt),
              request,
              outcome,
              signatureVerified: details.signatureVerified ?? false,
              missing: details.missing ?? [],
              renderedPrompt: details.renderedPrompt ?? null,
              ...(details.error === undefined ? {} : { error: details.error }),
            });

          // Reject floods before signature work or rejection-log writes; valid
          // deliveries give this reservation back once validation succeeds.
          const rejectionReservation = { at: DateTime.toEpochMillis(now) };
          const rejectionSlot = yield* takeRateSlot(
            task.id,
            DateTime.toEpochMillis(now),
            webhookRejectedRateWindows,
            rejectionReservation,
          );
          if (rejectionSlot !== "allowed") {
            if (rejectionSlot === "first_rejected") yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          if (!task.enabled || (task.botId && !(yield* bots.load(task.botId)).bot.enabled)) {
            yield* log("disabled");
            yield* observe("disabled");
            return { _tag: "disabled" as const };
          }
          const signature = schedule.signature;
          if (signature !== null) {
            const verified =
              row.webhook_secret !== null &&
              (yield* verifyWebhookSignature({
                signature,
                secret: row.webhook_secret,
                headers: request.headers,
                body: request.body,
              }).pipe(Effect.provideService(Mac.Mac, mac)));
            if (!verified) {
              yield* log("rejected_signature");
              yield* observe("rejected_signature");
              return { _tag: "rejected_signature" as const };
            }
          }
          const maxAgeMinutes = schedule.maxDeliveryAgeMinutes ?? null;
          if (
            maxAgeMinutes !== null &&
            DateTime.toEpochMillis(now) - DateTime.toEpochMillis(receivedAt) >
              maxAgeMinutes * 60_000
          ) {
            yield* log("expired", { signatureVerified: signature !== null });
            yield* observe("expired");
            return { _tag: "expired" as const };
          }

          const refundRejectionSlot = Ref.update(webhookRejectedRateWindows, (windows) => {
            const current = windows.get(task.id);
            if (current === undefined) return windows;
            return new Map(windows).set(task.id, {
              ...current,
              accepted: current.accepted.filter((entry) => entry !== rejectionReservation),
            });
          });

          const failedFilter = findFailedWebhookFilter(schedule.filters ?? [], request);
          if (failedFilter !== null) {
            if (
              ingress._tag === "cloud" ||
              (yield* takeFilteredLogSlot(task.id, DateTime.toEpochMillis(now)))
            ) {
              yield* log("filtered", {
                signatureVerified: signature !== null,
                error: describeFailedWebhookFilter(failedFilter),
              });
            }
            yield* refundRejectionSlot;
            yield* observe("filtered");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "filtered" as const,
            });
          }

          const runWindow = (yield* Ref.get(webhookRateWindows)).get(task.id);
          if (
            schedule.dedupe === undefined &&
            (runWindow?.accepted.filter((entry) => DateTime.toEpochMillis(now) - entry.at < 60_000)
              .length ?? 0) >= WEBHOOK_RATE_LIMIT_PER_MINUTE
          ) {
            if ((yield* takeRateSlot(task.id, DateTime.toEpochMillis(now))) === "first_rejected")
              yield* log("rate_limited");
            yield* observe("rate_limited");
            return yield* releaseClaim({ _tag: "rate_limited", outcome: "rate_limited" } as const);
          }
          const reserve = takeRateSlot(task.id, DateTime.toEpochMillis(now)).pipe(
            Effect.flatMap((slot) => (slot === "allowed" ? Effect.void : Effect.fail(slot))),
          );
          const queueKey = `${task.id}\u0000${task.createdAt}`;
          const checkCapacity = Effect.gen(function* () {
            const [row] = yield* sql<{
              count: number;
            }>`SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
              WHERE task_id = ${task.id} AND state IN ('pending', 'dispatching', 'running')`;
            if (
              (row?.count ?? 0) + ((yield* Ref.get(webhookQueued)).get(queueKey) ?? 0) >=
              WEBHOOK_MAX_QUEUED_PER_TASK
            )
              return yield* Effect.fail("queue_full" as const);
          }).pipe(
            Effect.mapError((cause) => (cause === "queue_full" ? cause : dedupeError(cause))),
          );
          const admit = <A, E>(effect: Effect.Effect<A, E>) =>
            sql.withTransaction(effect).pipe(
              Effect.catch((cause) =>
                cause === "first_rejected" || cause === "rejected" || cause === "queue_full"
                  ? Effect.succeed({
                      outcome:
                        cause === "queue_full"
                          ? ("queue_full" as const)
                          : ("rate_limited" as const),
                      log: cause === "first_rejected",
                    })
                  : Effect.fail(isScheduledTaskError(cause) ? cause : dedupeError(cause)),
              ),
            );
          if (schedule.dedupe !== undefined && ingress._tag === "cloud") {
            const confirmation = yield* Effect.result(ingress.fence.confirmExecutor);
            if (Result.isFailure(confirmation)) {
              return yield* releaseClaim({ _tag: "fenced" as const, fence: confirmation.failure });
            }
          }
          const deduped =
            schedule.dedupe === undefined
              ? "run"
              : yield* admit(
                  Effect.gen(function* () {
                    if (ingress._tag === "cloud") {
                      const fenced = yield* Effect.result(ingress.fence.verifyInsideAdmissionTx);
                      if (Result.isFailure(fenced)) {
                        return { _tag: "fenced" as const, fence: fenced.failure };
                      }
                    }
                    const outcome = yield* acceptWebhookDedupe(
                      task,
                      request,
                      deliveryId,
                      DateTime.toEpochMillis(now),
                      reserve,
                      ingress._tag === "cloud"
                        ? Effect.succeed(true)
                        : takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)),
                      checkCapacity,
                      (ownerId) => replaceDeliveryRequest(ownerId, request),
                    ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
                    if (
                      outcome === "pending" ||
                      outcome === "coalesced" ||
                      (outcome === "duplicate" &&
                        (ingress._tag === "cloud" ||
                          (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))))
                    )
                      yield* log(outcome === "pending" ? "accepted" : outcome, {
                        signatureVerified: signature !== null,
                      });
                    return outcome;
                  }),
                );
          if (typeof deduped !== "string") {
            yield* refundRejectionSlot;
            if ("_tag" in deduped) {
              return yield* releaseClaim(deduped);
            }
            if (deduped.log) yield* log("rate_limited");
            yield* observe(deduped.outcome);
            return yield* releaseClaim({ _tag: "rate_limited", outcome: deduped.outcome } as const);
          }
          if (deduped !== "run") {
            if (deduped !== "coalesced" && deduped !== "coalesced_unlogged")
              yield* refundRejectionSlot;
            const outcome =
              deduped === "pending"
                ? "accepted"
                : deduped === "coalesced_unlogged"
                  ? "coalesced"
                  : deduped;
            yield* observe(outcome);
            if (deduped === "duplicate")
              return yield* releaseClaim({ _tag: "accepted", deliveryId, outcome } as const);
            claimAcquired = false;
            return { _tag: "accepted", deliveryId, outcome } as const;
          }
          const frameId = yield* random.randomBytes(6).pipe(
            Effect.map((bytes) => Buffer.from(bytes).toString("hex")),
            Effect.mapError((cause) => taskError("Could not generate frame id.", { cause })),
          );
          const rendered = renderWebhookPrompt(task.prompt, request, frameId);
          // Providers trim the prompt before checking, so whitespace around
          // it is free.
          if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
            yield* log("dispatch_failed", {
              signatureVerified: signature !== null,
              missing: rendered.missing,
              renderedPrompt: rendered.prompt,
              error: PROMPT_TOO_LONG,
            });
            yield* releaseReplay(deliveryId);
            yield* observe("prompt_too_long");
            return yield* releaseClaim({
              _tag: "accepted" as const,
              deliveryId,
              outcome: "prompt_too_long" as const,
            });
          }
          // Bound the deliveries one task holds, so steady traffic to a stuck
          // task cannot pile up parked fibers.
          yield* refundRejectionSlot;
          let queueReserved = false;
          const release = Effect.suspend(() => {
            if (!queueReserved) return Effect.void;
            queueReserved = false;
            return Ref.update(webhookQueued, (counts) => {
              const next = new Map(counts);
              const count = (next.get(queueKey) ?? 1) - 1;
              if (count <= 0) next.delete(queueKey);
              else next.set(queueKey, count);
              return next;
            });
          });
          // Serialize immediate reservations with persisted window admission.
          const reserveImmediate = Effect.gen(function* () {
            yield* checkCapacity;
            yield* reserve;
            yield* Ref.update(webhookQueued, (counts) =>
              new Map(counts).set(queueKey, (counts.get(queueKey) ?? 0) + 1),
            );
            queueReserved = true;
          });
          const admitted = yield* admit(
            Effect.gen(function* () {
              if (ingress._tag === "cloud") {
                const fenced = yield* Effect.result(ingress.fence.verifyInsideAdmissionTx);
                if (Result.isFailure(fenced)) {
                  return { _tag: "fenced" as const, fence: fenced.failure };
                }
              }
              const outcome = yield* acceptImmediateWebhookDedupe(
                task,
                request,
                deliveryId,
                DateTime.toEpochMillis(now),
                reserveImmediate,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql));
              if (outcome === "duplicate") {
                if (
                  ingress._tag === "cloud" ||
                  (yield* takeDedupeLogSlot(task.id, DateTime.toEpochMillis(now)))
                )
                  yield* log("duplicate", { signatureVerified: signature !== null });
              } else
                yield* log("accepted", {
                  signatureVerified: signature !== null,
                  missing: rendered.missing,
                  renderedPrompt: rendered.prompt,
                });
              return outcome;
            }),
          ).pipe(Effect.onError(() => release));
          if (typeof admitted !== "string") {
            yield* release;
            if ("_tag" in admitted) {
              return yield* releaseClaim(admitted);
            }
            if (admitted.log) yield* log("rate_limited");
            yield* observe(admitted.outcome);
            return yield* releaseClaim({
              _tag: "rate_limited",
              outcome: admitted.outcome,
            } as const);
          }
          if (admitted === "duplicate") {
            yield* release;
            yield* observe("duplicate");
            return yield* releaseClaim({
              _tag: "accepted",
              deliveryId,
              outcome: "duplicate",
            } as const);
          }
          yield* observe("accepted");
          if (ingress._tag === "cloud") {
            // Hand off to durable awaited execution outside uninterruptible before cloud ACK.
            claimAcquired = false;
            return {
              _tag: "run_cloud_immediate" as const,
              prompt: rendered.prompt,
              release,
            };
          }
          const permit = yield* webhookPermit(task.id);
          yield* runWebhookDelivery(task, deliveryId, rendered.prompt).pipe(
            permit.withPermits(1),
            Effect.ensuring(release),
            // A relay-delivered webhook is traced to the relay; the run it starts is local work
            // whose spans carry workspace paths.
            withLocalTracing,
            Effect.forkIn(serviceScope),
          );
          // Dispatch owns the accepted delivery now; retries must keep its claim.
          claimAcquired = false;
          return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
        }).pipe(
          Effect.onError(() =>
            Effect.all([
              releaseClaim(undefined),
              (claimKey === undefined || claimAcquired
                ? releaseReplay(deliveryId)
                : Effect.void
              ).pipe(Effect.ignore),
            ]),
          ),
        ),
      );

      if (admission._tag !== "run_cloud_immediate" || ingress._tag !== "cloud") {
        return admission as CloudWebhookTriggerResult;
      }

      const permit = yield* webhookPermit(task.id);
      const outcome = yield* Effect.acquireUseRelease(
        Ref.update(activeCloudWebhookDeliveries, (active) => new Set(active).add(deliveryId)),
        () =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const acquired = yield* restore(ingress.fence.guardPreLaunch(permit.take(1))).pipe(
                Effect.as(true as const),
                Effect.catchTags({
                  CloudDispatchFenced: (fence) => Effect.succeed(fence),
                }),
              );
              if (acquired !== true) {
                return {
                  completed: true as const,
                  status: "fenced" as const,
                  fence: acquired,
                } satisfies WebhookRunResult;
              }
              return yield* restore(
                runWebhookDeliveryOutcome(task, deliveryId, admission.prompt, ingress.fence).pipe(
                  withLocalTracing,
                ),
              ).pipe(Effect.ensuring(permit.release(1)));
            }),
          ),
        () =>
          Ref.update(activeCloudWebhookDeliveries, (active) => {
            const next = new Set(active);
            next.delete(deliveryId);
            return next;
          }).pipe(Effect.andThen(admission.release)),
      );
      if (outcome.status === "fenced") {
        yield* cleanupFencedCloudWebhook(deliveryId);
        return { _tag: "fenced" as const, fence: outcome.fence };
      }
      if (outcome.status === "started") {
        return { _tag: "accepted" as const, deliveryId, outcome: "accepted" as const };
      }
      if (outcome.status === "busy") {
        return { _tag: "busy" as const };
      }
      if (outcome.status === "skipped") {
        return { _tag: "dispatch_skipped" as const, reason: outcome.reason ?? "Skipped." };
      }
      return {
        _tag: "dispatch_failed" as const,
        error: outcome.reason ?? "The run failed to start.",
      };
    });

    const dispatchPending = Effect.fn("ScheduledTaskService.dispatchPendingWebhooks", {
      attributes: routineSpan,
    })(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (yield* pendingWebhooks.isIdle(now)) return;
      const readVersion = yield* pendingWebhooks.version;
      yield* sql`UPDATE scheduled_task_webhook_pending SET state = 'dispatching' WHERE state = 'pending' AND due_at <= ${now}`;
      const tasks = yield* sql<{ task_id: ScheduledTaskId }>`
        SELECT DISTINCT task_id FROM scheduled_task_webhook_pending WHERE state IN ('dispatching', 'running', 'completed', 'failed')
      `.pipe(NodeSqliteClient.readOnly);
      // Workers can leave rows behind to retry, so keep polling while any are claimed.
      if (tasks.length === 0) {
        const [next] = yield* sql<{ due_at: number | null }>`
          SELECT MIN(due_at) AS due_at FROM scheduled_task_webhook_pending WHERE state = 'pending'
        `.pipe(NodeSqliteClient.readOnly);
        yield* pendingWebhooks.record(readVersion, next?.due_at ?? Infinity, now);
      }
      yield* Effect.forEach(
        tasks,
        ({ task_id: taskId }) => {
          // One worker per task waits on its permit, then drains persisted rows in order.
          // Other tasks remain independent and ticks never reload an active task's payloads.
          const dispatch = Effect.gen(function* () {
            while (true) {
              const [entry] = yield* sql<{
                delivery_id: string;
                task_json: string;
                request_json: string;
                state: string;
              }>`
              SELECT delivery_id, task_json, request_json, state FROM scheduled_task_webhook_pending
              WHERE task_id = ${taskId} AND state IN ('dispatching', 'running', 'completed', 'failed') ORDER BY due_at, rowid LIMIT 1
            `.pipe(NodeSqliteClient.readOnly);
              if (entry === undefined) return;
              const remove = sql`DELETE FROM scheduled_task_webhook_pending WHERE delivery_id = ${entry.delivery_id}`;
              if (entry.state === "completed" || entry.state === "failed") {
                if (entry.state === "failed") {
                  yield* markDeliveryFailed(entry.delivery_id, "The run failed to start.");
                  yield* releaseFailedDelivery(entry.delivery_id);
                }
                yield* remove;
                continue;
              }
              // An accepted command belongs to its original thread, even if the task was rebound.
              // Finish its bookkeeping before parsing or dispatching the pending request again.
              if (entry.state === "running") {
                const fireKey = `${taskId}:webhook:${entry.delivery_id}`;
                const [receipt] = yield* sql<{ aggregate_id: ThreadId }>`
                  SELECT aggregate_id FROM orchestration_command_receipts
                  WHERE command_id = ${`scheduled-task:${fireKey}`} AND status = 'accepted'
                `.pipe(NodeSqliteClient.readOnly);
                if (receipt !== undefined) {
                  const threadId = receipt.aggregate_id;
                  const messageId = MessageId.make(`scheduled-task-message:${fireKey}`);
                  const [recorded] = yield* sql.withTransaction(
                    Effect.gen(function* () {
                      // Count each running window once, even when a newer run owns the outcome.
                      const counted = yield* sql`
                        UPDATE scheduled_tasks SET run_count = run_count + 1
                        WHERE task_id = ${taskId} AND EXISTS (
                          SELECT 1 FROM scheduled_task_webhook_pending
                          WHERE delivery_id = ${entry.delivery_id} AND state = 'running'
                        ) RETURNING task_id
                      `;
                      if (counted.length === 0) return [];
                      yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL
                      WHERE delivery_id = ${entry.delivery_id}`;
                      const latest = yield* sql<{ last_run_at: string }>`
                        UPDATE scheduled_tasks SET last_run_status = 'succeeded', last_run_error = NULL,
                          thread_id = ${recoveredWebhookThread}, pending_outcome_thread_id = ${threadId},
                          pending_outcome_message_id = ${messageId}
                        WHERE task_id = ${taskId} AND last_run_webhook_delivery_id = ${entry.delivery_id}
                        RETURNING last_run_at
                      `;
                      yield* remove;
                      return latest;
                    }),
                  );
                  yield* notifyChanged;
                  if (recorded !== undefined) {
                    yield* watchRunOutcome(taskId, recorded.last_run_at, threadId, messageId);
                  }
                  continue;
                }
              }
              const prepared = yield* Effect.gen(function* () {
                // A running row was already sent, so recovery keeps the prompt it was sent with.
                const current = entry.state === "dispatching" ? yield* findTask(taskId) : null;
                const snapshot = yield* decodePendingTask(entry.task_json);
                // The snapshot keeps the identity runTask checks; the prompt is the one saved now.
                const task =
                  current?.createdAt === snapshot.createdAt && current.prompt !== snapshot.prompt
                    ? { ...snapshot, prompt: current.prompt }
                    : snapshot;
                const request = yield* decodePendingRequest(entry.request_json);
                const frameId = Buffer.from(yield* random.randomBytes(6)).toString("hex");
                return {
                  task,
                  taskJson: task === snapshot ? null : yield* encodePendingTask(task),
                  rendered: renderWebhookPrompt(task.prompt, request, frameId),
                };
              }).pipe(Effect.exit);
              if (Exit.isFailure(prepared)) {
                if (Cause.hasInterruptsOnly(prepared.cause))
                  return yield* Effect.failCause(prepared.cause);
                yield* markDeliveryFailed(
                  entry.delivery_id,
                  "The pending webhook payload could not be prepared.",
                );
                yield* releaseFailedDelivery(entry.delivery_id);
                yield* remove;
                continue;
              }
              const { task, taskJson, rendered } = prepared.value;
              if (rendered.prompt.trim().length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS) {
                yield* markDeliveryFailed(entry.delivery_id, PROMPT_TOO_LONG);
                yield* releaseFailedDelivery(entry.delivery_id);
              } else {
                if (taskJson !== null)
                  yield* sql`UPDATE scheduled_task_webhook_pending SET task_json = ${taskJson} WHERE delivery_id = ${entry.delivery_id}`;
                yield* sql`UPDATE scheduled_task_webhook_deliveries SET outcome = 'accepted', error = NULL, rendered_prompt = ${loggedWebhookPrompt(rendered.prompt)}, missing_fields_json = ${encodeMissingFieldsJson(rendered.missing)} WHERE delivery_id = ${entry.delivery_id}`;
                if (!(yield* runWebhookDelivery(task, entry.delivery_id, rendered.prompt))) return;
              }
              yield* remove;
            }
          });
          // The worker owns its reservation, so an interrupt anywhere still releases it.
          return Effect.acquireUseRelease(
            Ref.modify(pendingInFlight, (active) =>
              active.has(taskId)
                ? ([false, active] as const)
                : ([true, new Set(active).add(taskId)] as const),
            ),
            (reserved) =>
              reserved
                ? webhookPermit(taskId).pipe(
                    Effect.flatMap((permit) => dispatch.pipe(permit.withPermits(1))),
                    Effect.catch((cause) =>
                      Effect.logWarning("Pending webhook dispatch failed", { cause }),
                    ),
                    Effect.withSpan("ScheduledTaskService.dispatchPendingWebhook", {
                      root: true,
                    }),
                  )
                : Effect.void,
            (reserved) =>
              reserved
                ? Ref.update(pendingInFlight, (active) => {
                    const next = new Set(active);
                    next.delete(taskId);
                    return next;
                  })
                : Effect.void,
          ).pipe(Effect.forkIn(serviceScope));
        },
        { discard: true },
      );
    });
    yield* scheduler.register("webhook-coalescing", dispatchPending());

    if (cloud !== null) {
      const cloudSyncPermit = yield* Semaphore.make(1);
      const CLOUD_RECONCILE_INTERVAL_MS = 60_000;
      const CLOUD_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;
      const CLOUD_SYNC_REJECTED_ERROR =
        "Cloud sync rejected this trigger (ownership conflict or deleted upstream).";
      const CLOUD_SYNC_SKIPPED_PREFIX = "Cloud sync skipped: ";

      interface CloudSyncMetaRow {
        readonly revision: number;
        readonly synced_revision: number;
        readonly last_synced_time_zone: string | null;
      }

      interface CloudSyncIntentRow {
        readonly entity_type: "bot" | "task";
        readonly entity_id: string;
        readonly intent: "delete" | "unlink" | "recreate" | "rotate_token" | "secret_changed";
        readonly revision: number;
      }

      const readCloudSyncMetaAndIntents = () =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const [metaRow] = yield* sql<CloudSyncMetaRow>`
                SELECT revision, synced_revision, last_synced_time_zone
                FROM ultra_bot_cloud_sync_meta
                WHERE singleton = 1
              `;
              const intents = yield* sql<CloudSyncIntentRow>`
                SELECT entity_type, entity_id, intent, revision
                FROM ultra_bot_cloud_sync_intents
                ORDER BY revision ASC, entity_type ASC, entity_id ASC, intent ASC
              `;
              return {
                meta: metaRow ?? { revision: 0, synced_revision: 0, last_synced_time_zone: null },
                intents,
              };
            }),
          )
          .pipe(NodeSqliteClient.readOnly);

      const readCloudSyncSnapshot = () =>
        sql
          .withTransaction(
            Effect.gen(function* () {
              const [metaRow] = yield* sql<CloudSyncMetaRow>`
                SELECT revision, synced_revision, last_synced_time_zone
                FROM ultra_bot_cloud_sync_meta
                WHERE singleton = 1
              `;
              const intents = yield* sql<CloudSyncIntentRow>`
                SELECT entity_type, entity_id, intent, revision
                FROM ultra_bot_cloud_sync_intents
                ORDER BY revision ASC, entity_type ASC, entity_id ASC, intent ASC
              `;
              const allBots = yield* bots.list();
              const allRows = yield* sql<ScheduledTaskRow & { pending_cloud_event: string | null }>`
                SELECT pending_cloud_event,
                  task_id,
                  title,
                  prompt,
                  enabled,
                  schedule_json,
                  project_id,
                  thread_id,
                  thread_mode,
                  workspace_strategy_json,
                  model_selection_json,
                  runtime_mode,
                  interaction_mode,
                  created_by,
                  creation_source,
                  created_at,
                  updated_at,
                  next_run_at,
                  last_run_at,
                  last_run_status,
                  last_run_error,
                  run_count,
                  bot_id,creator_bot_id,gate_script,
                  webhook_token,
                  webhook_secret
                FROM scheduled_tasks
                ORDER BY created_at DESC, task_id ASC
              `;
              return {
                meta: metaRow ?? { revision: 0, synced_revision: 0, last_synced_time_zone: null },
                intents,
                allBots,
                allRows,
              };
            }),
          )
          .pipe(NodeSqliteClient.readOnly);

      const currentCloudTimeZone = () => {
        const localTz = DateTime.zoneToString(DateTime.zoneMakeLocal());
        return UltraBotCloud.isValidCloudTimeZone(localTz) ? localTz : "UTC";
      };

      const cloudSyncIntentKey = (
        intent: Pick<CloudSyncIntentRow, "entity_type" | "entity_id" | "intent">,
      ) => `${intent.entity_type}:${intent.entity_id}:${intent.intent}`;

      const isIntentQuarantined = (
        intent: CloudSyncIntentRow,
        runtime: CloudRuntimeState,
      ): boolean => {
        if (intent.intent === "delete" || intent.intent === "unlink") return false;
        const quarantinedRev = runtime.quarantinedIntentRevisions.get(cloudSyncIntentKey(intent));
        return quarantinedRev !== undefined && intent.revision <= quarantinedRev;
      };

      const isCloudSyncClean = (
        runtime: CloudRuntimeState,
        meta: CloudSyncMetaRow,
        intents: ReadonlyArray<CloudSyncIntentRow>,
        timeZone: string,
      ): boolean =>
        runtime.lastSyncOk &&
        meta.synced_revision >= meta.revision &&
        runtime.lastSyncedTimeZone === timeZone &&
        intents.every((intent) => isIntentQuarantined(intent, runtime));

      const syncCloudState = Effect.fn("ScheduledTaskService.syncCloudState")(
        function* () {
          const snapshot = yield* readCloudSyncSnapshot();
          const cloudBots = snapshot.allBots.filter(
            (bot): bot is UltraBot & { readonly cloudMode: "pinned" | "any" } =>
              bot.cloudMode !== undefined,
          );
          const hasPendingIntents = snapshot.intents.length > 0;
          const isDirty = snapshot.meta.synced_revision < snapshot.meta.revision;
          const runtimeBefore = yield* Ref.get(cloudRuntime);
          if (cloudBots.length === 0 && !hasPendingIntents && !isDirty) {
            if (!runtimeBefore.lastSyncOk || runtimeBefore.quarantinedIntentRevisions.size > 0) {
              const nowMs = DateTime.toEpochMillis(yield* localNow);
              yield* Ref.update(cloudRuntime, (state) => ({
                ...state,
                lastSyncAtMs: nowMs,
                lastSyncOk: true,
                lastSyncedTimeZone: currentCloudTimeZone(),
                quarantinedIntentRevisions: new Map(),
              }));
            }
            return;
          }

          const timeZone = currentCloudTimeZone();

          // Index durable intents by entity/kind while keeping exact revision stamps for safe clearing.
          const recreateBotIntents = new Map<string, CloudSyncIntentRow>();
          const recreateTaskIntents = new Map<string, CloudSyncIntentRow>();
          const rotatedTaskIntents = new Map<string, CloudSyncIntentRow>();
          const secretChangedTaskIntents = new Map<string, CloudSyncIntentRow>();
          const deleteBotIntents: CloudSyncIntentRow[] = [];
          const unlinkBotIntents: CloudSyncIntentRow[] = [];
          const deleteTaskIntents: CloudSyncIntentRow[] = [];
          const dropInvalidIntents: CloudSyncIntentRow[] = [];
          // Recoverable intents for quarantined (invalid/overflow) local entities are preserved
          // in the journal for future recovery without blocking polling of healthy Bots.
          const quarantinedIntents: CloudSyncIntentRow[] = [];

          for (const intent of snapshot.intents) {
            if (intent.entity_type === "bot") {
              if (intent.intent === "recreate") recreateBotIntents.set(intent.entity_id, intent);
              else if (intent.intent === "delete") deleteBotIntents.push(intent);
              else if (intent.intent === "unlink") unlinkBotIntents.push(intent);
            } else {
              if (intent.intent === "recreate") recreateTaskIntents.set(intent.entity_id, intent);
              else if (intent.intent === "rotate_token")
                rotatedTaskIntents.set(intent.entity_id, intent);
              else if (intent.intent === "secret_changed")
                secretChangedTaskIntents.set(intent.entity_id, intent);
              else if (intent.intent === "delete") deleteTaskIntents.push(intent);
            }
          }

          const quarantineTaskIntents = (taskId: string) => {
            const recreateTaskIntent = recreateTaskIntents.get(taskId);
            const rotatedIntent = rotatedTaskIntents.get(taskId);
            const secretChangedIntent = secretChangedTaskIntents.get(taskId);
            if (recreateTaskIntent) quarantinedIntents.push(recreateTaskIntent);
            if (rotatedIntent) quarantinedIntents.push(rotatedIntent);
            if (secretChangedIntent) quarantinedIntents.push(secretChangedIntent);
          };

          // Validate & isolate bots per item so an invalid/legacy long-name bot never poisons inventory.
          const validBots: Array<{
            readonly botId: string;
            readonly name: string;
            readonly enabled: boolean;
            readonly cloudMode: "pinned" | "any";
            readonly recreate?: boolean;
          }> = [];
          const validBotMap = new Map<
            string,
            UltraBot & { readonly cloudMode: "pinned" | "any" }
          >();
          const allCloudBotMap = new Map(cloudBots.map((bot) => [bot.id, bot]));
          const invalidBotReasons = new Map<string, string>();
          const sentIntents: CloudSyncIntentRow[] = [];

          for (const bot of cloudBots) {
            const invalidReason = UltraBotCloud.validateCloudSyncBot({
              botId: bot.id,
              name: bot.name,
              cloudMode: bot.cloudMode,
            });
            if (invalidReason !== null) {
              invalidBotReasons.set(bot.id, invalidReason);
              const recreateIntent = recreateBotIntents.get(bot.id);
              if (recreateIntent) quarantinedIntents.push(recreateIntent);
              continue;
            }
            if (validBots.length >= UltraBotCloud.CLOUD_MAX_BOTS_PER_SYNC) {
              invalidBotReasons.set(
                bot.id,
                `Cloud sync supports at most ${UltraBotCloud.CLOUD_MAX_BOTS_PER_SYNC} Bots per host.`,
              );
              const recreateIntent = recreateBotIntents.get(bot.id);
              if (recreateIntent) quarantinedIntents.push(recreateIntent);
              continue;
            }
            const recreateIntent = recreateBotIntents.get(bot.id);
            if (recreateIntent) sentIntents.push(recreateIntent);
            validBotMap.set(bot.id, bot);
            validBots.push({
              botId: bot.id,
              name: bot.name,
              enabled:
                bot.enabled &&
                managedRuntimeModeDenial(managedPolicy.summary, bot.runtimeMode) === undefined,
              cloudMode: bot.cloudMode,
              ...(recreateIntent !== undefined ? { recreate: true } : {}),
            });
          }

          interface SyncedTaskSnapshot {
            readonly taskId: string;
            readonly botId: string;
            readonly createdAt: string;
            readonly updatedAt: string;
            readonly scheduleJson: string;
            readonly enabled: number;
            readonly botEnabled: boolean;
            readonly botCloudMode: "pinned" | "any";
          }

          const triggers: UltraBotCloud.CloudSyncTrigger[] = [];
          const triggerIntentRows = new Map<string, ReadonlyArray<CloudSyncIntentRow>>();
          const taskSnapshots = new Map<string, SyncedTaskSnapshot>();
          const invalidTaskReasons = new Map<string, string>();

          for (const row of snapshot.allRows) {
            if (row.bot_id === null) continue;
            const ownerBot = allCloudBotMap.get(row.bot_id);
            if (ownerBot === undefined) continue;
            const snap: SyncedTaskSnapshot = {
              taskId: row.task_id,
              botId: row.bot_id,
              createdAt: row.created_at,
              updatedAt: row.updated_at,
              scheduleJson: row.schedule_json,
              enabled: row.enabled,
              botEnabled: ownerBot.enabled,
              botCloudMode: ownerBot.cloudMode,
            };
            taskSnapshots.set(row.task_id, snap);

            const botInvalidReason = invalidBotReasons.get(row.bot_id);
            if (botInvalidReason !== undefined) {
              invalidTaskReasons.set(row.task_id, botInvalidReason);
              quarantineTaskIntents(row.task_id);
              continue;
            }
            const bot = validBotMap.get(row.bot_id);
            if (bot === undefined) {
              quarantineTaskIntents(row.task_id);
              continue;
            }

            const schedule = yield* decodeScheduleJson(row.schedule_json).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (schedule === null) {
              invalidTaskReasons.set(row.task_id, "Trigger schedule could not be decoded.");
              quarantineTaskIntents(row.task_id);
              continue;
            }
            const localAllowed =
              row.enabled === 1 &&
              managedRuntimeModeDenial(managedPolicy.summary, bot.runtimeMode) === undefined &&
              !(schedule.type === "webhook" && webhookPolicyBlock !== undefined);
            const rotatedIntent = rotatedTaskIntents.get(row.task_id);
            const secretChangedIntent = secretChangedTaskIntents.get(row.task_id);
            const recreateTaskIntent = recreateTaskIntents.get(row.task_id);
            const recreate = recreateTaskIntent !== undefined || recreateBotIntents.has(row.bot_id);

            const candidate: UltraBotCloud.CloudSyncTrigger = {
              taskId: row.task_id,
              botId: row.bot_id,
              title: row.title,
              enabled: localAllowed,
              timeZone,
              schedule,
              ...(recreate ? { recreate: true } : {}),
              ...(schedule.type === "webhook"
                ? {
                    ...(row.webhook_token !== null ? { webhookToken: row.webhook_token } : {}),
                    ...(rotatedIntent !== undefined ? { webhookTokenRotated: true } : {}),
                    ...(secretChangedIntent !== undefined
                      ? { webhookSecret: row.webhook_secret, webhookSecretChanged: true }
                      : row.webhook_secret !== null
                        ? { webhookSecret: row.webhook_secret }
                        : {}),
                  }
                : {}),
            };
            const triggerInvalidReason = UltraBotCloud.validateCloudSyncTrigger(candidate);
            if (triggerInvalidReason !== null) {
              invalidTaskReasons.set(row.task_id, triggerInvalidReason);
              quarantineTaskIntents(row.task_id);
              continue;
            }
            if (triggers.length >= UltraBotCloud.CLOUD_MAX_TRIGGERS_PER_SYNC) {
              invalidTaskReasons.set(
                row.task_id,
                `Cloud sync supports at most ${UltraBotCloud.CLOUD_MAX_TRIGGERS_PER_SYNC} triggers per host.`,
              );
              quarantineTaskIntents(row.task_id);
              continue;
            }
            const attachedIntents: CloudSyncIntentRow[] = [];
            if (recreateTaskIntent) attachedIntents.push(recreateTaskIntent);
            if (rotatedIntent) attachedIntents.push(rotatedIntent);
            if (secretChangedIntent) attachedIntents.push(secretChangedIntent);
            triggerIntentRows.set(row.task_id, attachedIntents);
            triggers.push(candidate);
          }

          // Orphaned task/bot intents for entities that no longer exist in cloud inventory.
          for (const [botId, intent] of recreateBotIntents) {
            if (!allCloudBotMap.has(botId)) dropInvalidIntents.push(intent);
          }
          for (const intent of [
            ...recreateTaskIntents.values(),
            ...rotatedTaskIntents.values(),
            ...secretChangedTaskIntents.values(),
          ]) {
            if (!taskSnapshots.has(intent.entity_id)) dropInvalidIntents.push(intent);
          }

          const deletedBotIds: string[] = [];
          const unlinkedBotIds: string[] = [];
          const deletedTaskIds: string[] = [];
          let deferredIntents = false;

          for (const intent of deleteBotIntents) {
            if (!UltraBotCloud.isSafeCloudId(intent.entity_id)) {
              dropInvalidIntents.push(intent);
              continue;
            }
            if (deletedBotIds.length >= UltraBotCloud.CLOUD_MAX_BOTS_PER_SYNC) {
              deferredIntents = true;
              continue;
            }
            deletedBotIds.push(intent.entity_id);
            sentIntents.push(intent);
          }
          for (const intent of unlinkBotIntents) {
            if (!UltraBotCloud.isSafeCloudId(intent.entity_id)) {
              dropInvalidIntents.push(intent);
              continue;
            }
            if (unlinkedBotIds.length >= UltraBotCloud.CLOUD_MAX_BOTS_PER_SYNC) {
              deferredIntents = true;
              continue;
            }
            unlinkedBotIds.push(intent.entity_id);
            sentIntents.push(intent);
          }
          for (const intent of deleteTaskIntents) {
            if (!UltraBotCloud.isSafeCloudId(intent.entity_id)) {
              dropInvalidIntents.push(intent);
              continue;
            }
            if (deletedTaskIds.length >= UltraBotCloud.CLOUD_MAX_TRIGGERS_PER_SYNC) {
              deferredIntents = true;
              continue;
            }
            deletedTaskIds.push(intent.entity_id);
            sentIntents.push(intent);
          }

          const buildSyncPayload = (
            currentTriggers: ReadonlyArray<UltraBotCloud.CloudSyncTrigger>,
          ): UltraBotCloud.CloudSyncRequest => ({
            environmentId: cloud.environmentId,
            timeZone,
            ...(invalidBotReasons.size || invalidTaskReasons.size || deferredIntents
              ? { partialInventory: true }
              : {}),
            bots: validBots,
            triggers: currentTriggers,
            ...(deletedBotIds.length > 0 ? { deletedBotIds } : {}),
            ...(deletedTaskIds.length > 0 ? { deletedTaskIds } : {}),
            ...(unlinkedBotIds.length > 0 ? { unlinkedBotIds } : {}),
          });

          // Enforce the Worker's 256 KiB host API payload budget by quarantining overflow triggers.
          const includedTriggers = [...triggers];
          let payload = buildSyncPayload(includedTriggers);
          while (
            includedTriggers.length > 0 &&
            UltraBotCloud.cloudSyncPayloadByteLength(payload) >
              UltraBotCloud.CLOUD_MAX_HOST_API_BYTES
          ) {
            const dropped = includedTriggers.pop()!;
            invalidTaskReasons.set(
              dropped.taskId,
              "Cloud sync payload exceeded the host size limit.",
            );
            const droppedIntents = triggerIntentRows.get(dropped.taskId);
            if (droppedIntents) {
              for (const row of droppedIntents) quarantinedIntents.push(row);
            }
            triggerIntentRows.delete(dropped.taskId);
            payload = buildSyncPayload(includedTriggers);
          }
          for (const included of includedTriggers) {
            const attached = triggerIntentRows.get(included.taskId);
            if (attached) {
              for (const row of attached) sentIntents.push(row);
            }
          }

          if (invalidBotReasons.size > 0 || invalidTaskReasons.size > 0) {
            yield* Effect.logWarning(
              "Ultra Bot cloud sync quarantined one or more invalid local items",
              {
                invalidBotCount: invalidBotReasons.size,
                invalidTaskCount: invalidTaskReasons.size,
              },
            );
          }

          const response = yield* cloud.sync(payload);

          const rejectedBotSet = new Set(response.rejectedBotIds ?? []);
          const rejectedTaskSet = new Set(response.rejectedTaskIds ?? []);
          if (rejectedBotSet.size > 0 || rejectedTaskSet.size > 0) {
            yield* Effect.logWarning("Ultra Bot cloud sync rejected one or more items", {
              rejectedBotCount: rejectedBotSet.size,
              rejectedTaskCount: rejectedTaskSet.size,
            });
          }

          const intentsToClear = [...sentIntents, ...dropInvalidIntents];
          const updatedRows = yield* sql.withTransaction(
            Effect.gen(function* () {
              // Only clear intents at or below the revision we actually synced so concurrent
              // mutations (second token rotation, delete, unlink, etc.) are never dropped.
              for (const intent of intentsToClear) {
                yield* sql`
                  DELETE FROM ultra_bot_cloud_sync_intents
                  WHERE entity_type = ${intent.entity_type}
                    AND entity_id = ${intent.entity_id}
                    AND intent = ${intent.intent}
                    AND revision <= ${intent.revision}
                `;
              }
              if (!deferredIntents) {
                yield* sql`
                  UPDATE ultra_bot_cloud_sync_meta
                  SET synced_revision = MAX(synced_revision, ${snapshot.meta.revision}),
                      last_synced_time_zone = ${timeZone}
                  WHERE singleton = 1
                `;
              } else {
                yield* sql`
                  UPDATE ultra_bot_cloud_sync_meta
                  SET last_synced_time_zone = ${timeZone}
                  WHERE singleton = 1
                `;
              }

              let changed = false;
              const syncedTriggerIds = new Set(includedTriggers.map((t) => t.taskId));
              for (const item of response.triggers) {
                if (rejectedTaskSet.has(item.taskId) || !syncedTriggerIds.has(item.taskId))
                  continue;
                const snap = taskSnapshots.get(item.taskId);
                if (snap === undefined) continue;
                // Guard sync apply against stale local versions and cloud->local unlinks.
                const updated = yield* sql<{ task_id: string }>`
                  UPDATE scheduled_tasks
                  SET next_run_at = ${item.nextRunAt},
                      last_run_error = CASE
                        WHEN last_run_error = ${CLOUD_SYNC_REJECTED_ERROR}
                          OR last_run_error LIKE ${`${CLOUD_SYNC_SKIPPED_PREFIX}%`}
                        THEN NULL
                        ELSE last_run_error
                      END
                  WHERE task_id = ${item.taskId}
                    AND bot_id = ${snap.botId}
                    AND created_at = ${snap.createdAt}
                    AND updated_at = ${snap.updatedAt}
                    AND schedule_json = ${snap.scheduleJson}
                    AND enabled = ${snap.enabled}
                    AND EXISTS (
                      SELECT 1 FROM ultra_bots
                      WHERE id = scheduled_tasks.bot_id
                        AND json_extract(definition, '$.cloudMode') = ${snap.botCloudMode}
                        AND json_extract(definition, '$.enabled') = ${snap.botEnabled ? 1 : 0}
                    )
                    AND (
                      next_run_at IS NOT ${item.nextRunAt}
                      OR last_run_error = ${CLOUD_SYNC_REJECTED_ERROR}
                      OR last_run_error LIKE ${`${CLOUD_SYNC_SKIPPED_PREFIX}%`}
                    )
                  RETURNING task_id
                `;
                if (updated.length > 0) changed = true;
              }

              for (const trigger of includedTriggers) {
                if (!rejectedTaskSet.has(trigger.taskId) && !rejectedBotSet.has(trigger.botId))
                  continue;
                const snap = taskSnapshots.get(trigger.taskId);
                if (snap === undefined) continue;
                const updated = yield* sql<{ task_id: string }>`
                  UPDATE scheduled_tasks
                  SET next_run_at = NULL,
                      last_run_error = ${CLOUD_SYNC_REJECTED_ERROR}
                  WHERE task_id = ${trigger.taskId}
                    AND bot_id = ${snap.botId}
                    AND created_at = ${snap.createdAt}
                    AND updated_at = ${snap.updatedAt}
                    AND schedule_json = ${snap.scheduleJson}
                    AND enabled = ${snap.enabled}
                    AND last_run_status <> 'running'
                    AND EXISTS (
                      SELECT 1 FROM ultra_bots
                      WHERE id = scheduled_tasks.bot_id
                        AND json_extract(definition, '$.cloudMode') = ${snap.botCloudMode}
                        AND json_extract(definition, '$.enabled') = ${snap.botEnabled ? 1 : 0}
                    )
                    AND (next_run_at IS NOT NULL OR last_run_error IS NOT ${CLOUD_SYNC_REJECTED_ERROR})
                  RETURNING task_id
                `;
                if (updated.length > 0) changed = true;
              }

              for (const [taskId, reason] of invalidTaskReasons) {
                const snap = taskSnapshots.get(taskId);
                if (snap === undefined) continue;
                const message = `${CLOUD_SYNC_SKIPPED_PREFIX}${reason}`;
                const updated = yield* sql<{ task_id: string }>`
                  UPDATE scheduled_tasks
                  SET next_run_at = NULL,
                      last_run_error = ${message}
                  WHERE task_id = ${taskId}
                    AND bot_id = ${snap.botId}
                    AND created_at = ${snap.createdAt}
                    AND updated_at = ${snap.updatedAt}
                    AND schedule_json = ${snap.scheduleJson}
                    AND enabled = ${snap.enabled}
                    AND last_run_status <> 'running'
                    AND EXISTS (
                      SELECT 1 FROM ultra_bots
                      WHERE id = scheduled_tasks.bot_id
                        AND json_extract(definition, '$.cloudMode') = ${snap.botCloudMode}
                        AND json_extract(definition, '$.enabled') = ${snap.botEnabled ? 1 : 0}
                    )
                    AND (next_run_at IS NOT NULL OR last_run_error IS NOT ${message})
                  RETURNING task_id
                `;
                if (updated.length > 0) changed = true;
              }

              return changed;
            }),
          );

          const nextQuarantinedIntentRevisions = new Map<string, number>();
          for (const intent of quarantinedIntents) {
            const key = cloudSyncIntentKey(intent);
            const prev = nextQuarantinedIntentRevisions.get(key) ?? 0;
            if (intent.revision > prev) nextQuarantinedIntentRevisions.set(key, intent.revision);
          }

          const nowMs = DateTime.toEpochMillis(yield* localNow);
          yield* Ref.update(cloudRuntime, (state) => ({
            ...state,
            lastSyncAtMs: nowMs,
            lastSyncOk: true,
            lastSyncedTimeZone: timeZone,
            quarantinedIntentRevisions: nextQuarantinedIntentRevisions,
          }));

          if (updatedRows) yield* notifyChanged;
        },
        cloudSyncPermit.withPermits(1),
        Effect.catch((cause) =>
          Ref.update(cloudRuntime, (state) => ({ ...state, lastSyncOk: false })).pipe(
            Effect.andThen(
              Effect.logWarning(
                UltraBotCloud.isUltraBotCloudError(cause) && cause.status === 400
                  ? "Cloud Bot sync rejected. Check the control plane version and inventory."
                  : "Ultra Bot cloud sync unavailable",
                {
                  operation: "sync",
                  status: UltraBotCloud.isUltraBotCloudError(cause) ? cause.status : undefined,
                },
              ),
            ),
          ),
        ),
      );

      yield* Ref.set(
        triggerCloudSyncRef,
        syncCloudState().pipe(Effect.forkIn(serviceScope), Effect.asVoid),
      );

      interface PolledCloudTaskSnapshot {
        readonly taskId: string;
        readonly botId: string;
        readonly createdAt: string;
        readonly scheduleJson: string;
        readonly title: string;
        readonly webhookToken: string | null;
        readonly webhookSecret: string | null;
        readonly botCloudMode: "pinned" | "any";
      }

      interface CloudDispatchContext {
        readonly pollServerTimeMs: number;
        readonly pollReceivedAtMs: number;
        readonly polledCloudMode: "pinned" | "any" | undefined;
        readonly polledRevision: number;
        readonly polledTimeZone: string;
        readonly polledTaskSnapshot: PolledCloudTaskSnapshot | undefined;
      }

      const revalidateCloudDispatchInTx = Effect.fnUntraced(function* (
        dispatch: UltraBotCloud.CloudPollDispatch,
        ctx: CloudDispatchContext,
      ) {
        const taskIdOption = decodeTaskId(dispatch.taskId);
        if (Option.isNone(taskIdOption)) {
          return {
            status: "ineligible" as const,
            shouldFailoverNack: ctx.polledCloudMode !== "pinned",
            ackOutcome: "skipped" as const,
            reason: "Invalid task ID.",
          };
        }
        const currentTimeZone = currentCloudTimeZone();
        const runtime = yield* Ref.get(cloudRuntime);
        const [metaRow] = yield* sql<CloudSyncMetaRow>`
            SELECT revision, synced_revision, last_synced_time_zone
            FROM ultra_bot_cloud_sync_meta
            WHERE singleton = 1
          `;
        const intents = yield* sql<CloudSyncIntentRow>`
            SELECT entity_type, entity_id, intent, revision
            FROM ultra_bot_cloud_sync_intents
            ORDER BY revision ASC, entity_type ASC, entity_id ASC, intent ASC
          `;
        const [row] = yield* getRowInTx(taskIdOption.value);
        const binding =
          row?.bot_id === dispatch.botId
            ? yield* bots.load(dispatch.botId).pipe(Effect.orElseSucceed(() => null))
            : null;
        const meta: CloudSyncMetaRow = metaRow ?? {
          revision: 0,
          synced_revision: 0,
          last_synced_time_zone: null,
        };

        const effectiveCloudMode = binding?.bot.cloudMode ?? ctx.polledCloudMode;
        const shouldFailoverNack = effectiveCloudMode !== "pinned";

        const runtimeDenial =
          binding === null
            ? "Bot not found locally."
            : managedRuntimeModeDenial(managedPolicy.summary, binding.bot.runtimeMode);

        if (
          row === undefined ||
          binding === null ||
          binding.bot.cloudMode === undefined ||
          !binding.bot.enabled ||
          row.enabled !== 1 ||
          runtimeDenial !== undefined
        ) {
          return {
            status: "ineligible" as const,
            shouldFailoverNack,
            ackOutcome: "disabled" as const,
            reason: runtimeDenial ?? "Host no longer eligible for this dispatch.",
          };
        }

        const botInvalid = UltraBotCloud.validateCloudSyncBot({
          botId: binding.bot.id,
          name: binding.bot.name,
          cloudMode: binding.bot.cloudMode,
        });
        if (botInvalid !== null) {
          return {
            status: "ineligible" as const,
            shouldFailoverNack,
            ackOutcome: "disabled" as const,
            reason: botInvalid,
          };
        }

        const schedule = yield* decodeScheduleJson(row.schedule_json).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (schedule === null) {
          return {
            status: "ineligible" as const,
            shouldFailoverNack,
            ackOutcome: "skipped" as const,
            reason: "Trigger schedule could not be decoded.",
          };
        }

        if (dispatch.kind === "webhook" && webhookPolicyBlock !== undefined) {
          return {
            status: "ineligible" as const,
            shouldFailoverNack,
            ackOutcome: "skipped" as const,
            reason: "Webhook blocked by local host policy.",
          };
        }

        const triggerInvalid = UltraBotCloud.validateCloudSyncTrigger({
          taskId: row.task_id,
          botId: binding.bot.id,
          title: row.title,
          timeZone: currentTimeZone,
          schedule,
          webhookToken: row.webhook_token,
          webhookSecret: row.webhook_secret,
        });
        if (triggerInvalid !== null) {
          return {
            status: "ineligible" as const,
            shouldFailoverNack,
            ackOutcome: "skipped" as const,
            reason: triggerInvalid,
          };
        }

        const polledTask = ctx.polledTaskSnapshot;
        const taskChanged =
          polledTask === undefined ||
          row.bot_id !== polledTask.botId ||
          row.created_at !== polledTask.createdAt ||
          row.schedule_json !== polledTask.scheduleJson ||
          row.title !== polledTask.title ||
          row.webhook_token !== polledTask.webhookToken ||
          row.webhook_secret !== polledTask.webhookSecret ||
          binding.bot.cloudMode !== polledTask.botCloudMode;

        if (
          !taskChanged &&
          ((dispatch.kind === "scheduled" &&
            (schedule.type === "webhook" || schedule.type === "event")) ||
            (dispatch.kind === "event" &&
              (schedule.type !== "event" ||
                dispatch.event?.type !== schedule.event ||
                (dispatch.event.type === "git.remote_ref.updated" &&
                  dispatch.event.ref !== (schedule.ref ?? "HEAD")))) ||
            (dispatch.kind === "webhook" && schedule.type !== "webhook"))
        ) {
          return {
            status: "ineligible" as const,
            shouldFailoverNack: false,
            ackOutcome: "skipped" as const,
            reason:
              dispatch.kind === "webhook"
                ? "Malformed webhook dispatch."
                : "Trigger schedule type mismatch.",
          };
        }

        if (polledTask === undefined) {
          return {
            status: "ineligible" as const,
            shouldFailoverNack,
            ackOutcome: "skipped" as const,
            reason: "Trigger was not eligible in this poll.",
          };
        }

        if (
          !isCloudSyncClean(runtime, meta, intents, currentTimeZone) ||
          currentTimeZone !== ctx.polledTimeZone ||
          meta.revision !== ctx.polledRevision ||
          taskChanged
        ) {
          return {
            status: "stale_sync" as const,
            shouldFailoverNack,
            reason: "Cloud sync state or trigger definition changed since poll.",
          };
        }

        if (dispatch.kind === "scheduled" && schedule.type === "once") {
          const scheduledForMs = Date.parse(dispatch.scheduledFor);
          const runAtMs = Date.parse(schedule.runAt);
          if (
            Number.isFinite(scheduledForMs) &&
            Number.isFinite(runAtMs) &&
            scheduledForMs < runAtMs
          ) {
            return {
              status: "stale_sync" as const,
              shouldFailoverNack,
              reason: "Dispatch predates the trigger's updated one-time schedule.",
            };
          }
        }

        return {
          status: "ok" as const,
          row,
          binding,
          schedule,
          shouldFailoverNack,
        };
      });

      const revalidateCloudDispatch = Effect.fn("ScheduledTaskService.revalidateCloudDispatch")(
        function* (dispatch: UltraBotCloud.CloudPollDispatch, ctx: CloudDispatchContext) {
          const origin = yield* readWebhookOrigin;
          const result = yield* sql
            .withTransaction(revalidateCloudDispatchInTx(dispatch, ctx))
            .pipe(NodeSqliteClient.readOnly);
          if (result.status !== "ok") return result;
          const task = yield* decodeRow(
            result.row,
            origin,
            new Set([result.binding.bot.id]),
            cloud.origin,
          );
          return {
            status: "ok" as const,
            task,
            binding: result.binding,
            schedule: result.schedule,
            shouldFailoverNack: result.shouldFailoverNack,
          };
        },
      );

      const executeCloudDispatch = Effect.fn("ScheduledTaskService.executeCloudDispatch")(
        function* (dispatch: UltraBotCloud.CloudPollDispatch, ctx: CloudDispatchContext) {
          const initialLeaseExpiresMs = Date.parse(dispatch.leaseExpiresAt);
          const estimatedServerNowMs = () =>
            localNow.pipe(
              Effect.map(
                (now) =>
                  ctx.pollServerTimeMs +
                  Math.max(0, DateTime.toEpochMillis(now) - ctx.pollReceivedAtMs),
              ),
            );

          interface CloudLeaseState {
            readonly expiresAtServerMs: number;
            readonly lost: boolean;
            readonly lostReason: string | null;
            readonly consecutiveRenewFailures: number;
          }

          const leaseStateRef = yield* Ref.make<CloudLeaseState>({
            expiresAtServerMs: initialLeaseExpiresMs,
            lost: !Number.isFinite(initialLeaseExpiresMs),
            lostReason: Number.isFinite(initialLeaseExpiresMs)
              ? null
              : "Invalid cloud lease expiry.",
            consecutiveRenewFailures: 0,
          });
          const leaseLostDeferred = yield* Deferred.make<string>();
          const renewPermit = yield* Semaphore.make(1);

          const markLeaseLost = (reason: string) =>
            Ref.update(leaseStateRef, (state) =>
              state.lost ? state : { ...state, lost: true, lostReason: reason },
            ).pipe(Effect.andThen(Deferred.succeed(leaseLostDeferred, reason)), Effect.asVoid);

          const checkLeaseLocally = Effect.gen(function* () {
            const serverNowMs = yield* estimatedServerNowMs();
            const state = yield* Ref.get(leaseStateRef);
            if (state.lost) {
              return {
                valid: false as const,
                reason: state.lostReason ?? "Cloud dispatch lease lost.",
              };
            }
            if (
              !Number.isFinite(state.expiresAtServerMs) ||
              serverNowMs >= state.expiresAtServerMs
            ) {
              const reason = "Cloud dispatch lease expired.";
              yield* markLeaseLost(reason);
              return { valid: false as const, reason };
            }
            return {
              valid: true as const,
              state,
              serverNowMs,
              remainingMs: state.expiresAtServerMs - serverNowMs,
            };
          });

          const renewLease = (commit: boolean) =>
            renewPermit.withPermits(1)(
              Effect.gen(function* () {
                const local = yield* checkLeaseLocally;
                if (!local.valid) return false;
                const renewStartedAtServerMs = local.serverNowMs;
                const renewResult = yield* Effect.raceFirst(
                  Effect.result(
                    cloud.renew({
                      ...(commit ? { commit: true } : {}),
                      dispatchId: dispatch.dispatchId,
                      leaseToken: dispatch.leaseToken,
                      leaseMs: cloud.leaseMs,
                    }),
                  ),
                  Effect.sleep(Duration.millis(Math.max(1, local.remainingMs))).pipe(
                    Effect.as("expired" as const),
                  ),
                );
                if (renewResult === "expired") {
                  yield* Effect.logWarning("Cloud dispatch lease expired while renewing", {
                    dispatchId: dispatch.dispatchId,
                    taskId: dispatch.taskId,
                  });
                  yield* markLeaseLost("Cloud dispatch lease expired.");
                  return false;
                }
                if (Result.isSuccess(renewResult)) {
                  const renewedExpiresAt = renewStartedAtServerMs + cloud.leaseMs;
                  yield* Ref.update(leaseStateRef, (state) =>
                    state.lost
                      ? state
                      : {
                          ...state,
                          expiresAtServerMs: renewedExpiresAt,
                          consecutiveRenewFailures: 0,
                        },
                  );
                  return !(yield* Ref.get(leaseStateRef)).lost;
                }
                const cause = renewResult.failure;
                yield* Effect.logWarning("Cloud dispatch lease renewal failed", {
                  dispatchId: dispatch.dispatchId,
                  taskId: dispatch.taskId,
                  status: cause.status,
                });
                const afterNowMs = yield* estimatedServerNowMs();
                if (UltraBotCloud.isAuthoritativeLeaseRejection(cause)) {
                  yield* markLeaseLost("Cloud dispatch lease rejected by Worker.");
                } else if (afterNowMs >= local.state.expiresAtServerMs) {
                  yield* markLeaseLost("Cloud dispatch lease expired during renewal.");
                } else {
                  yield* Ref.update(leaseStateRef, (state) =>
                    state.lost
                      ? state
                      : {
                          ...state,
                          consecutiveRenewFailures: state.consecutiveRenewFailures + 1,
                        },
                  );
                }
                return false;
              }),
            );

          const renewLeaseNow = renewLease(false);
          const ensureLeaseValidForAck = Effect.gen(function* () {
            const local = yield* checkLeaseLocally;
            if (!local.valid) return false;
            if (local.state.consecutiveRenewFailures > 0) {
              return yield* renewLeaseNow;
            }
            return true;
          });

          const nackForFailover = Effect.fnUntraced(function* (
            error: string,
            retryAfterMs = 5_000,
          ) {
            const lease = yield* checkLeaseLocally;
            if (!lease.valid) {
              yield* Effect.logWarning("Skipping cloud dispatch NACK after lease loss or expiry", {
                dispatchId: dispatch.dispatchId,
                taskId: dispatch.taskId,
                reason: lease.reason,
              });
              return;
            }
            yield* cloud
              .nack({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                retryable: true,
                retryAfterMs,
                error,
              })
              .pipe(Effect.ignore);
          });

          const sendAckIfLeaseValid = Effect.fnUntraced(function* (
            ackPayload: UltraBotCloud.CloudAckRequest,
          ) {
            const valid = yield* ensureLeaseValidForAck;
            if (!valid) {
              yield* Effect.logWarning("Refusing cloud dispatch ACK after lease loss or expiry", {
                dispatchId: dispatch.dispatchId,
                taskId: dispatch.taskId,
                outcome: ackPayload.outcome,
              });
              return;
            }
            const first = yield* Effect.result(cloud.ack(ackPayload));
            if (
              Result.isSuccess(first) ||
              UltraBotCloud.isAuthoritativeLeaseRejection(first.failure)
            )
              return;
            if (yield* ensureLeaseValidForAck) {
              yield* cloud.ack(ackPayload).pipe(
                Effect.catch((cause) =>
                  Effect.logWarning("Cloud Bot acknowledgement failed after retry", {
                    dispatchId: dispatch.dispatchId,
                    status: cause.status,
                  }),
                ),
              );
            }
          });

          const handleFencedDispatch = Effect.fnUntraced(function* (fence: CloudDispatchFenced) {
            if (fence.kind === "lease_lost") {
              yield* Effect.logWarning("Fenced cloud dispatch after lease loss or expiry", {
                dispatchId: dispatch.dispatchId,
                taskId: dispatch.taskId,
                reason: fence.reason,
              });
              return;
            }
            const lease = yield* checkLeaseLocally;
            if (!lease.valid) {
              yield* Effect.logWarning("Skipping fenced cloud dispatch response after lease loss", {
                dispatchId: dispatch.dispatchId,
                taskId: dispatch.taskId,
                reason: lease.reason,
              });
              return;
            }
            if (fence.kind === "stale_sync") {
              yield* Effect.logWarning(
                "Fenced cloud dispatch due to stale sync or local mutation",
                {
                  dispatchId: dispatch.dispatchId,
                  taskId: dispatch.taskId,
                  reason: fence.reason,
                },
              );
              yield* nackForFailover(UltraBotCloud.sanitizeCloudErrorMessage(fence.reason));
              yield* wakeCloudSync();
              return;
            }
            if (fence.shouldFailoverNack) {
              yield* nackForFailover(UltraBotCloud.sanitizeCloudErrorMessage(fence.reason));
            } else {
              const outcome = fence.ackOutcome ?? "disabled";
              yield* sendAckIfLeaseValid({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                outcome,
                ...(outcome === "skipped"
                  ? { error: UltraBotCloud.sanitizeCloudErrorMessage(fence.reason) }
                  : {}),
              });
            }
          });

          // Fail closed immediately on already-expired leases without contacting the Worker.
          const initialLease = yield* checkLeaseLocally;
          if (!initialLease.valid) {
            yield* Effect.logWarning("Refusing cloud dispatch with expired lease", {
              dispatchId: dispatch.dispatchId,
              taskId: dispatch.taskId,
            });
            return;
          }

          // Revalidate monotonic cloud journal revision, sync eligibility, live task, and Bot
          // authority immediately after poll returns.
          const claimCheck = yield* revalidateCloudDispatch(dispatch, ctx);
          if (claimCheck.status === "stale_sync") {
            yield* handleFencedDispatch(
              new CloudDispatchFenced({
                kind: "stale_sync",
                reason: claimCheck.reason,
                shouldFailoverNack: claimCheck.shouldFailoverNack,
              }),
            );
            return;
          }
          if (claimCheck.status === "ineligible") {
            yield* handleFencedDispatch(
              new CloudDispatchFenced({
                kind: "ineligible",
                reason: claimCheck.reason,
                shouldFailoverNack: claimCheck.shouldFailoverNack,
                ackOutcome: claimCheck.ackOutcome,
              }),
            );
            return;
          }

          const { task, shouldFailoverNack } = claimCheck;

          // Validate a fresh lease locally AND with the Worker immediately before launching
          // so expired or revoked grants always fail closed.
          const validateAndRenewLease = renewLeaseNow;

          const withLeaseHeartbeat = <A, E, R>(work: Effect.Effect<A, E, R>) => {
            const renewIntervalMs = Math.max(5_000, Math.floor(cloud.leaseMs / 3));
            const heartbeatLoop = Effect.gen(function* () {
              while (true) {
                const local = yield* checkLeaseLocally;
                if (!local.valid) return;
                const sleepMs = Math.min(renewIntervalMs, Math.max(1, local.remainingMs));
                yield* Effect.sleep(Duration.millis(sleepMs));
                const afterSleep = yield* checkLeaseLocally;
                if (!afterSleep.valid) return;
                yield* renewLeaseNow;
              }
            });
            return Effect.acquireUseRelease(
              Effect.forkIn(heartbeatLoop, serviceScope),
              () => work,
              (fiber) => Fiber.interrupt(fiber),
            );
          };

          // The heartbeat can reject the lease while host configuration or SQLite is
          // being read. Check again after those awaits, without doing I/O in the transaction.
          const ensureCurrentLease = Effect.gen(function* () {
            const lease = yield* checkLeaseLocally;
            if (!lease.valid) {
              return yield* new CloudDispatchFenced({
                kind: "lease_lost",
                reason: lease.reason,
              });
            }
            if (lease.state.consecutiveRenewFailures > 0) {
              return yield* new CloudDispatchFenced({
                kind: "lease_lost",
                reason: "Cloud dispatch lease renewal failed before dispatch commitment.",
              });
            }
          });

          let committed = false;
          const cloudDispatchFence: CloudDispatchFence = {
            dispatchId: dispatch.dispatchId,
            guardPreLaunch: <A, E, R>(
              effect: Effect.Effect<A, E, R>,
            ): Effect.Effect<A, E | CloudDispatchFenced, R> =>
              Effect.raceFirst(
                effect,
                Deferred.await(leaseLostDeferred).pipe(
                  Effect.flatMap((reason) =>
                    Effect.fail(new CloudDispatchFenced({ kind: "lease_lost", reason })),
                  ),
                ),
              ),
            confirmExecutor: Effect.gen(function* () {
              // A retry after a lost ACK must reach the host that owns the durable message receipt.
              if (ctx.polledCloudMode === "any" && !committed) {
                if (!(yield* renewLease(true))) {
                  return yield* new CloudDispatchFenced({
                    kind: "lease_lost",
                    reason: "Could not confirm the executing host.",
                  });
                }
                committed = true;
              }
              yield* ensureCurrentLease;
            }),
            verifyBeforeCommit: Effect.gen(function* () {
              const lease = yield* checkLeaseLocally;
              if (!lease.valid) {
                return yield* new CloudDispatchFenced({
                  kind: "lease_lost",
                  reason: lease.reason,
                });
              }
              if (lease.state.consecutiveRenewFailures > 0) {
                const renewed = yield* renewLeaseNow;
                if (!renewed) {
                  const after = yield* Ref.get(leaseStateRef);
                  return yield* new CloudDispatchFenced({
                    kind: "lease_lost",
                    reason:
                      after.lostReason ?? "Cloud dispatch lease renewal failed before launch.",
                  });
                }
              }
              const recheck = yield* revalidateCloudDispatch(dispatch, ctx).pipe(
                Effect.mapError(
                  (cause) =>
                    new CloudDispatchFenced({
                      kind: "stale_sync",
                      reason: "Could not revalidate cloud dispatch state before launch.",
                      shouldFailoverNack,
                      cause,
                    }),
                ),
              );
              if (recheck.status === "stale_sync") {
                return yield* new CloudDispatchFenced({
                  kind: "stale_sync",
                  reason: recheck.reason,
                  shouldFailoverNack: recheck.shouldFailoverNack,
                });
              }
              if (recheck.status === "ineligible") {
                return yield* new CloudDispatchFenced({
                  kind: "ineligible",
                  reason: recheck.reason,
                  shouldFailoverNack: recheck.shouldFailoverNack,
                  ackOutcome: recheck.ackOutcome,
                });
              }
              yield* ensureCurrentLease;
            }),
            verifyInsideAdmissionTx: Effect.gen(function* () {
              yield* ensureCurrentLease;
              const recheck = yield* revalidateCloudDispatchInTx(dispatch, ctx).pipe(
                Effect.mapError(
                  (cause) =>
                    new CloudDispatchFenced({
                      kind: "stale_sync",
                      reason: "Could not revalidate cloud dispatch state during webhook admission.",
                      shouldFailoverNack,
                      cause,
                    }),
                ),
              );
              if (recheck.status === "stale_sync") {
                return yield* new CloudDispatchFenced({
                  kind: "stale_sync",
                  reason: recheck.reason,
                  shouldFailoverNack: recheck.shouldFailoverNack,
                });
              }
              if (recheck.status === "ineligible") {
                return yield* new CloudDispatchFenced({
                  kind: "ineligible",
                  reason: recheck.reason,
                  shouldFailoverNack: recheck.shouldFailoverNack,
                  ackOutcome: recheck.ackOutcome,
                });
              }
              yield* ensureCurrentLease;
            }),
          };

          if (dispatch.kind === "scheduled" || dispatch.kind === "event") {
            if (!(yield* validateAndRenewLease)) return;
            const runExit = yield* Effect.exit(
              withLeaseHeartbeat(
                runTask(
                  task,
                  "cloud_scheduled",
                  undefined,
                  undefined,
                  cloudDispatchFence,
                  dispatch.kind === "event" && dispatch.event
                    ? formatEventDetails(dispatch.event)
                    : undefined,
                ),
              ),
            );
            if (Exit.isFailure(runExit)) {
              const failure = Cause.squash(runExit.cause);
              if (isCloudDispatchFenced(failure)) {
                yield* handleFencedDispatch(failure);
                return;
              }
              const busy =
                isScheduledTaskError(failure) &&
                failure.message === "Schedule task is already running.";
              if (busy) {
                yield* nackForFailover("Task already running on host.", 10_000);
                return;
              }
              const eligibilityLost =
                isScheduledTaskError(failure) &&
                (failure.message === "Cloud Bot trigger is not enabled locally." ||
                  failure.message === "Bot is paused." ||
                  failure.message === "Schedule task not found." ||
                  failure.message === "Bot no longer exists." ||
                  failure.message === "Bot trigger no longer exists.");
              if (eligibilityLost) {
                if (shouldFailoverNack) {
                  yield* nackForFailover("Host no longer eligible for this dispatch.");
                } else {
                  yield* sendAckIfLeaseValid({
                    dispatchId: dispatch.dispatchId,
                    leaseToken: dispatch.leaseToken,
                    outcome: "disabled",
                  });
                }
                return;
              }
              yield* sendAckIfLeaseValid({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                outcome: "failed",
                error: UltraBotCloud.sanitizeCloudErrorMessage(dispatchErrorMessage(runExit.cause)),
              });
              return;
            }
            if ("skippedReason" in runExit.value && runExit.value.skippedReason !== undefined) {
              yield* sendAckIfLeaseValid({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                outcome: "skipped",
                error: UltraBotCloud.sanitizeCloudErrorMessage(runExit.value.skippedReason),
              });
              return;
            }
            if (runExit.value.dispatchFailed) {
              yield* sendAckIfLeaseValid({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                outcome: "failed",
                error: UltraBotCloud.sanitizeCloudErrorMessage(
                  runExit.value.task.lastRunError ?? "Bot run failed.",
                ),
              });
            } else {
              yield* sendAckIfLeaseValid({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                outcome: "succeeded",
              });
            }
            return;
          }

          // Webhook dispatch: untrusted body stays strictly data framed by triggerCloudWebhook + renderWebhookPrompt.
          const payload = dispatch.webhook;
          if (payload === undefined || task.schedule.type !== "webhook") {
            yield* sendAckIfLeaseValid({
              dispatchId: dispatch.dispatchId,
              leaseToken: dispatch.leaseToken,
              outcome: "skipped",
              error: "Malformed webhook dispatch.",
            });
            return;
          }
          const creds = yield* findWebhookCredentials(task.id).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (creds?.token == null) {
            if (shouldFailoverNack) {
              yield* nackForFailover("Webhook trigger not configured locally.");
            } else {
              yield* sendAckIfLeaseValid({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                outcome: "skipped",
                error: "Webhook trigger not configured locally.",
              });
            }
            return;
          }
          if (Buffer.byteLength(payload.bodyBase64, "base64") > CLOUD_WEBHOOK_MAX_BODY_BYTES) {
            yield* sendAckIfLeaseValid({
              dispatchId: dispatch.dispatchId,
              leaseToken: dispatch.leaseToken,
              outcome: "failed",
              error: "Webhook body exceeds host size cap.",
            });
            return;
          }
          if (!(yield* validateAndRenewLease)) return;
          const bodyBytes = new Uint8Array(Buffer.from(payload.bodyBase64, "base64"));
          const webhookResult = yield* withLeaseHeartbeat(
            triggerCloudWebhook(
              {
                hookId: task.id,
                token: creds.token,
                method: payload.method,
                path: payload.path,
                query: payload.query,
                headers: payload.headers,
                body: bodyBytes,
                bodyText: new TextDecoder().decode(bodyBytes),
                receivedAt: payload.receivedAt,
              },
              dispatch.dispatchId,
              cloudDispatchFence,
            ),
          ).pipe(Effect.exit);

          if (Exit.isFailure(webhookResult)) {
            yield* nackForFailover("Local webhook dispatch error.", 15_000);
            return;
          }
          switch (webhookResult.value._tag) {
            case "fenced":
              yield* handleFencedDispatch(webhookResult.value.fence);
              break;
            case "accepted": {
              const outcome: UltraBotCloud.CloudAckOutcome =
                webhookResult.value.outcome === "filtered"
                  ? "filtered"
                  : webhookResult.value.outcome === "duplicate"
                    ? "duplicate"
                    : webhookResult.value.outcome === "prompt_too_long"
                      ? "failed"
                      : "succeeded";
              yield* sendAckIfLeaseValid({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                outcome,
                ...(outcome === "failed" ? { error: PROMPT_TOO_LONG } : {}),
              });
              break;
            }
            case "busy":
              yield* nackForFailover("Task already running on host.", 10_000);
              break;
            case "dispatch_skipped":
              if (shouldFailoverNack) {
                yield* nackForFailover("Host no longer eligible for this dispatch.");
              } else {
                yield* sendAckIfLeaseValid({
                  dispatchId: dispatch.dispatchId,
                  leaseToken: dispatch.leaseToken,
                  outcome: "disabled",
                  error: UltraBotCloud.sanitizeCloudErrorMessage(webhookResult.value.reason),
                });
              }
              break;
            case "dispatch_failed":
              yield* sendAckIfLeaseValid({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                outcome: "failed",
                error: UltraBotCloud.sanitizeCloudErrorMessage(webhookResult.value.error),
              });
              break;
            case "rate_limited":
              yield* nackForFailover("Host webhook rate limited.", 30_000);
              break;
            case "disabled":
              if (shouldFailoverNack) {
                yield* nackForFailover("Host no longer eligible for this dispatch.");
              } else {
                yield* sendAckIfLeaseValid({
                  dispatchId: dispatch.dispatchId,
                  leaseToken: dispatch.leaseToken,
                  outcome: "disabled",
                });
              }
              break;
            case "expired":
              yield* sendAckIfLeaseValid({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                outcome: "expired",
              });
              break;
            case "rejected_signature":
              yield* sendAckIfLeaseValid({
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                outcome: "failed",
                error: "Host webhook signature verification failed.",
              });
              break;
            case "blocked_by_policy":
            case "not_found":
              if (shouldFailoverNack) {
                yield* nackForFailover("Host no longer eligible for this dispatch.");
              } else {
                yield* sendAckIfLeaseValid({
                  dispatchId: dispatch.dispatchId,
                  leaseToken: dispatch.leaseToken,
                  outcome: "skipped",
                });
              }
              break;
          }
        },
      );

      let nextReportIndex = 0;
      const runCloudTick = Effect.fn("ScheduledTaskService.runCloudTick", {
        attributes: routineSpan,
      })(function* () {
        const nowMs = DateTime.toEpochMillis(yield* localNow);
        const runtime = yield* Ref.get(cloudRuntime);
        const { meta, intents } = yield* readCloudSyncMetaAndIntents();
        const allBots: ReadonlyArray<UltraBot> = yield* bots
          .list()
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<UltraBot>));
        const cloudBots = allBots.filter(
          (bot): bot is Omit<UltraBot, "cloudMode"> & { readonly cloudMode: "pinned" | "any" } =>
            bot.cloudMode !== undefined,
        );
        const hasPendingIntents =
          cloudBots.length === 0
            ? intents.length > 0
            : intents.some((intent) => !isIntentQuarantined(intent, runtime));
        const isDirty = meta.synced_revision < meta.revision;

        const currentTimeZone = currentCloudTimeZone();
        const timeZoneChanged =
          cloudBots.length > 0 &&
          runtime.lastSyncedTimeZone !== null &&
          runtime.lastSyncedTimeZone !== currentTimeZone;

        if (cloudBots.length === 0 && !isDirty && !hasPendingIntents) return;

        if (
          !runtime.lastSyncOk ||
          isDirty ||
          hasPendingIntents ||
          timeZoneChanged ||
          (cloudBots.length > 0 && nowMs - runtime.lastSyncAtMs >= CLOUD_RECONCILE_INTERVAL_MS)
        ) {
          yield* syncCloudState();
        }

        // Never poll obsolete jobs after a failed sync or while local state remains dirty.
        const pollTimeZone = currentCloudTimeZone();
        const afterRuntime = yield* Ref.get(cloudRuntime);
        const afterSnapshot = yield* readCloudSyncSnapshot();
        const cleanToPoll = isCloudSyncClean(
          afterRuntime,
          afterSnapshot.meta,
          afterSnapshot.intents,
          pollTimeZone,
        );
        if (!cleanToPoll) return;

        const afterCloudBots = afterSnapshot.allBots.filter(
          (bot): bot is Omit<UltraBot, "cloudMode"> & { readonly cloudMode: "pinned" | "any" } =>
            bot.cloudMode !== undefined,
        );
        if (afterCloudBots.length === 0) return;

        const pollNowMs = DateTime.toEpochMillis(yield* localNow);
        if (
          afterRuntime.lastPollAtMs > 0 &&
          pollNowMs - afterRuntime.lastPollAtMs < cloud.pollIntervalMs
        ) {
          return;
        }
        yield* Ref.update(cloudRuntime, (state) => ({ ...state, lastPollAtMs: pollNowMs }));

        const polledRevision = afterSnapshot.meta.revision;
        const eligibleBots = afterCloudBots
          .filter(
            (bot) =>
              bot.enabled &&
              managedRuntimeModeDenial(managedPolicy.summary, bot.runtimeMode) === undefined &&
              UltraBotCloud.validateCloudSyncBot({
                botId: bot.id,
                name: bot.name,
                cloudMode: bot.cloudMode,
              }) === null,
          )
          .slice(0, UltraBotCloud.CLOUD_MAX_BOTS_PER_SYNC);
        if (eligibleBots.length === 0) return;

        const eligibleBotSet = new Set(eligibleBots.map((bot) => bot.id));
        const polledBotModes = new Map(eligibleBots.map((bot) => [bot.id, bot.cloudMode]));
        const eligibleTaskIds: string[] = [];
        const polledTaskSnapshots = new Map<string, PolledCloudTaskSnapshot>();
        for (const row of afterSnapshot.allRows) {
          if (row.bot_id === null || !eligibleBotSet.has(row.bot_id) || row.enabled !== 1) continue;
          const schedule = yield* decodeScheduleJson(row.schedule_json).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (schedule === null) continue;
          if (schedule.type === "webhook" && webhookPolicyBlock !== undefined) continue;
          if (
            UltraBotCloud.validateCloudSyncTrigger({
              taskId: row.task_id,
              botId: row.bot_id,
              title: row.title,
              timeZone: pollTimeZone,
              schedule,
              webhookToken: row.webhook_token,
              webhookSecret: row.webhook_secret,
            }) !== null
          ) {
            continue;
          }
          const botCloudMode = polledBotModes.get(row.bot_id);
          if (botCloudMode === undefined) continue;
          eligibleTaskIds.push(row.task_id);
          polledTaskSnapshots.set(row.task_id, {
            taskId: row.task_id,
            botId: row.bot_id,
            createdAt: row.created_at,
            scheduleJson: row.schedule_json,
            title: row.title,
            webhookToken: row.webhook_token,
            webhookSecret: row.webhook_secret,
            botCloudMode,
          });
          if (eligibleTaskIds.length >= UltraBotCloud.CLOUD_MAX_TRIGGERS_PER_SYNC) break;
        }
        if (eligibleTaskIds.length === 0) return;

        const reports: Array<{ raw: string; report: UltraBotCloud.CloudEventReport }> = [];
        // Rotate through the inventory so deferred observations cannot starve later triggers.
        const rows = afterSnapshot.allRows;
        for (let offset = 0; offset < rows.length; offset++) {
          const index = (nextReportIndex + offset) % rows.length;
          const row = rows[index]!;
          if (
            !row.pending_cloud_event ||
            !row.bot_id ||
            !polledTaskSnapshots.has(row.task_id) ||
            row.last_run_error === CLOUD_SYNC_REJECTED_ERROR ||
            row.last_run_error?.startsWith(CLOUD_SYNC_SKIPPED_PREFIX)
          )
            continue;
          const pending = UltraBotCloud.decodePendingEvent(row.pending_cloud_event);
          if (Option.isNone(pending) || nowMs - pending.value.observedAt > 86_400_000) {
            yield* sql`UPDATE scheduled_tasks SET pending_cloud_event = NULL
              WHERE task_id = ${row.task_id} AND pending_cloud_event = ${row.pending_cloud_event}`.pipe(
              Effect.ignore,
            );
            continue;
          }
          reports.push({
            raw: row.pending_cloud_event,
            report: { taskId: row.task_id, botId: row.bot_id, event: pending.value.event },
          });
          if (reports.length === 32) {
            nextReportIndex = index + 1;
            break;
          }
        }
        const pressure = Option.isSome(resources) ? yield* resources.value.readPressure : undefined;
        const polled = yield* cloud
          .poll({
            environmentId: cloud.environmentId,
            timeZone: pollTimeZone,
            eligibleBotIds: [...eligibleBotSet],
            ...(pressure &&
            [pressure.cpu, pressure.memory, pressure.io, pressure.disk].some(
              (level) => level !== "none",
            )
              ? { underPressure: true }
              : {}),
            eventReports: reports.map(({ report }) => report),
            eligibleTaskIds,
            maxClaims: 1,
            leaseMs: cloud.leaseMs,
          })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                cause.status === 400
                  ? "Cloud Bot poll rejected. Check the control plane version."
                  : "Ultra Bot cloud poll unavailable",
                {
                  operation: "poll",
                  status: cause.status,
                },
              ).pipe(Effect.as(null)),
            ),
          );
        if (polled === null) return;
        for (const [index, { raw, report }] of reports.entries()) {
          if (polled.deferredReports?.includes(index)) continue;
          yield* sql`UPDATE scheduled_tasks SET pending_cloud_event = NULL
            WHERE task_id = ${report.taskId} AND pending_cloud_event = ${raw}`.pipe(Effect.ignore);
        }
        if (polled.dispatches.length === 0) return;

        const pollReceivedAtMs = DateTime.toEpochMillis(yield* localNow);
        yield* Effect.forEach(
          polled.dispatches,
          (dispatch) =>
            executeCloudDispatch(dispatch, {
              pollServerTimeMs: polled.serverTimeMs,
              pollReceivedAtMs,
              polledCloudMode: polledBotModes.get(dispatch.botId),
              polledRevision,
              polledTimeZone: pollTimeZone,
              polledTaskSnapshot: polledTaskSnapshots.get(dispatch.taskId),
            }),
          {
            concurrency: 1,
            discard: true,
          },
        );
      });

      yield* scheduler.register("ultra-bot-cloud", runCloudTick());
    }

    const botCommand: ScheduledTaskService["Service"]["botCommand"] = Effect.fn(
      "ScheduledTaskService.botCommand",
    )(function* (input: BotCommand, options?: BotCommandOptions) {
      const previous =
        input.type === "delete" || input.type === "setEnabled"
          ? yield* bots.load(input.id).pipe(Effect.orElseSucceed(() => null))
          : input.type === "save" && !input.create
            ? yield* bots.load(input.bot.id).pipe(Effect.orElseSucceed(() => null))
            : null;

      const result = yield* bots.command(input, resumeTriggers, options);

      if (input.type === "delete") {
        yield* cancelPendingEventTriggersForBot(input.id, true);
      } else if (input.type === "setEnabled" && !input.enabled) {
        yield* cancelPendingEventTriggersForBot(input.id);
      }

      let cloudRelevant = false;
      if (input.type === "delete" && previous?.bot.cloudMode !== undefined) {
        cloudRelevant = true;
      } else if (input.type === "setEnabled" && previous?.bot.cloudMode !== undefined) {
        cloudRelevant = true;
      } else if (input.type === "save") {
        // Reload the committed Bot so concurrent cloudMode/enabled edits preserved under lock are observed.
        const saved = yield* bots.load(input.bot.id).pipe(Effect.orElseSucceed(() => null));
        const unlinkedFromCloud =
          saved?.bot.cloudMode === undefined &&
          (previous?.bot.cloudMode !== undefined ||
            (options?.patchFields?.has("cloudMode") === true && input.bot.cloudMode === undefined));
        if (unlinkedFromCloud) {
          if (saved?.bot.enabled === true) {
            yield* resumeTriggers(saved.bot).pipe(Effect.ignore);
          }
          cloudRelevant = true;
        } else if (saved?.bot.cloudMode !== undefined || input.bot.cloudMode !== undefined) {
          cloudRelevant = true;
        }
      }

      if (cloudRelevant) {
        yield* wakeCloudSync();
      }
      if (input.type !== "history") yield* notifyChanged;
      return result;
    });

    const patchBot: ScheduledTaskService["Service"]["patchBot"] = Effect.fn(
      "ScheduledTaskService.patchBot",
    )(function* (request, resolve) {
      const result = yield* bots.patch(request, resolve, resumeTriggers);
      if (result.status !== "applied") return result;
      // A replay re-announces the live catalog: the first attempt may have been interrupted
      // after commit but before notifying, and subscribers would otherwise stay stale.
      if (result.revision !== request.expectedRevision) yield* notifyChanged;
      if (result.replayed) return result;
      if (result.changedFields.length > 0) {
        const saved = yield* bots.load(request.botId).pipe(Effect.orElseSucceed(() => null));
        if (saved?.bot.cloudMode !== undefined) yield* wakeCloudSync();
      }
      return result;
    });

    type TriggerStep = Extract<BotMutationStep, { type: "upsertTrigger" | "deleteTrigger" }>;

    /**
     * One trigger step under the Bot's lock. The target is checked before any secret is spent and
     * again inside the write, where the receipt commits with it.
     */
    const mutateTrigger = Effect.fn("ScheduledTaskService.mutateTrigger")(function* (
      request: BotMutationRequest<TriggerStep>,
    ) {
      const { step } = request;
      const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        Effect.provideService(effect, SqlClient.SqlClient, sql);
      const checkTarget = withSql(
        Effect.gen(function* () {
          const botRevision = yield* readBotRevision(step.botId);
          if (botRevision === undefined)
            return yield* BotMutationStop.rejected(
              request,
              "not_found",
              "Bot no longer exists.",
              "bot",
            );
          if (step.expectedBotRevision !== undefined && botRevision !== step.expectedBotRevision)
            return yield* BotMutationStop.conflict(
              request,
              "bot",
              step.expectedBotRevision,
              botRevision,
            );
          const [task] = yield* sql<{ bot_id: string | null; revision: number | null }>`
            SELECT t.bot_id, r.revision FROM scheduled_tasks t
            LEFT JOIN scheduled_task_revisions r ON r.task_id = t.task_id
            WHERE t.task_id = ${step.triggerId}`;
          const expected = step.expectedTriggerRevision;
          if (task === undefined) {
            if (expected === null) return;
            return yield* BotMutationStop.rejected(
              request,
              "not_found",
              "Trigger no longer exists.",
              "trigger",
            );
          }
          if (task.bot_id !== step.botId)
            return yield* BotMutationStop.rejected(
              request,
              "foreign",
              "That trigger belongs to something else.",
              "trigger",
            );
          const current = task.revision ?? 1;
          if (expected !== current)
            return yield* BotMutationStop.conflict(request, "trigger", expected, current);
        }),
      );
      let applied: BotMutationApplied | undefined;
      const guard: TriggerWriteGuard = {
        beforeWrite: checkTarget,
        afterWrite: withSql(
          Effect.gen(function* () {
            const botRevision = yield* readBotRevision(step.botId);
            const [task] = yield* sql<{ revision: number }>`
              SELECT revision FROM scheduled_task_revisions WHERE task_id = ${step.triggerId}`;
            applied = yield* recordMutationReceipt(request, {
              ...(botRevision === undefined ? {} : { botRevision }),
              ...(step.type === "upsertTrigger" && task !== undefined
                ? { triggerRevision: task.revision }
                : {}),
            });
          }),
        ),
      };

      const run = Effect.gen(function* () {
        const receipt = yield* sql.withTransaction(withSql(findMutationReceipt(request)));
        if (receipt !== undefined) {
          // The first attempt may have committed without announcing it.
          const owner = yield* bots.load(step.botId).pipe(Effect.orElseSucceed(() => null));
          if (owner?.bot.cloudMode !== undefined) yield* wakeCloudSync();
          yield* notifyChanged;
          return receipt;
        }
        yield* checkTarget;
        const options = {
          expectedBotId: step.botId,
          ...(request.grant === undefined ? {} : { grant: request.grant }),
        };
        if (step.type === "deleteTrigger") {
          yield* deleteWith({ id: step.triggerId }, options, guard);
        } else {
          const { bot } = yield* bots.load(step.botId);
          yield* upsertWith(
            {
              botId: step.botId,
              id: step.triggerId,
              requireExisting: step.expectedTriggerRevision !== null,
              ...step.trigger,
              projectId: bot.projectId,
              workspaceStrategy: { type: "root" },
              modelSelection: bot.modelSelection,
              runtimeMode: bot.runtimeMode,
              interactionMode: bot.interactionMode,
            },
            undefined,
            { ...options, requireAbsent: step.expectedTriggerRevision === null },
            guard,
          );
        }
        if (applied === undefined)
          return yield* taskError("The trigger change committed without a receipt.", {
            taskId: step.triggerId,
          });
        return applied;
      });

      return yield* bots.withBotLock(step.botId, run).pipe(
        Effect.catch((failure): Effect.Effect<BotMutationResult, ScheduledTaskError> => {
          if (isBotMutationStop(failure)) return Effect.succeed(failure.result);
          if (!isScheduledTaskError(failure))
            return Effect.fail(
              taskError("Could not apply the trigger change.", {
                taskId: step.triggerId,
                cause: failure,
              }),
            );
          if (isBotMutationStop(failure.cause)) return Effect.succeed(failure.cause.result);
          // Refusals carry no cause; anything else leaves the outcome unknown to the caller.
          if (failure.cause !== undefined) return Effect.fail(failure);
          return Effect.succeed({
            status: "rejected" as const,
            ...mutationBase(request),
            reason: "refused" as const,
            message: failure.message,
            target: "trigger" as const,
          });
        }),
      );
    });

    const mutate: ScheduledTaskService["Service"]["mutate"] = Effect.fn(
      "ScheduledTaskService.mutate",
    )(function* (request) {
      const { step } = request;
      if (step.type === "upsertTrigger" || step.type === "deleteTrigger")
        return yield* mutateTrigger({ ...request, step });
      const previous =
        step.type === "deleteBot"
          ? yield* bots.load(step.botId).pipe(Effect.orElseSucceed(() => null))
          : null;
      const result = yield* bots.mutateBot({ ...request, step });
      if (result.status !== "applied") return result;
      if (step.type === "deleteBot" && !result.replayed)
        yield* cancelPendingEventTriggersForBot(step.botId, true);
      // A replay has no previous row to tell us whether a deletion still needs syncing.
      const cloudRelevant =
        step.type === "createBot"
          ? step.bot.cloudMode !== undefined
          : result.replayed || previous?.bot.cloudMode !== undefined;
      if (cloudRelevant) yield* wakeCloudSync();
      yield* notifyChanged;
      return result;
    });

    const triggerEvent: ScheduledTaskService["Service"]["triggerEvent"] = Effect.fn(
      "ScheduledTaskService.triggerEvent",
    )(function* (dispatch) {
      const nowMs = DateTime.toEpochMillis(yield* localNow);
      const rows = yield* listRows().pipe(Effect.catchCause(() => Effect.succeed([])));
      let triggered = 0;
      let skipped = 0;
      for (const task of rows) {
        if (
          !task.enabled ||
          task.schedule.type !== "event" ||
          task.schedule.event !== dispatch.event
        ) {
          continue;
        }
        if (dispatch.projectId !== undefined && task.projectId !== dispatch.projectId) {
          continue;
        }
        if (dispatch.ref !== undefined && (task.schedule.ref ?? "HEAD") !== dispatch.ref) {
          continue;
        }
        if (task.botId !== undefined) {
          const binding = yield* bots.load(task.botId).pipe(Effect.orElseSucceed(() => null));
          if (!binding?.bot.enabled) {
            skipped += 1;
            continue;
          }
          if (binding.bot.cloudMode !== undefined) {
            if (!cloud || !dispatch.observation) {
              skipped += 1;
              continue;
            }
            // Persist only the latest observation while offline. A poll may finish after a newer event arrives.
            const pending = UltraBotCloud.encodePendingEvent({
              event: dispatch.observation,
              observedAt: nowMs,
            });
            const updated = yield* sql`UPDATE scheduled_tasks SET pending_cloud_event = ${pending}
              WHERE task_id = ${task.id} AND bot_id = ${task.botId} AND created_at = ${task.createdAt}
                AND updated_at = ${task.updatedAt} AND enabled = 1 AND EXISTS (
                  SELECT 1 FROM ultra_bots WHERE id = ${task.botId}
                  AND json_extract(definition, '$.enabled') = 1
                  AND json_extract(definition, '$.cloudMode') = ${binding.bot.cloudMode}
                ) RETURNING task_id`.pipe(Effect.orElseSucceed(() => []));
            if (updated.length) triggered += 1;
            else skipped += 1;
            continue;
          }
        }
        const decision = eventTriggerGuards.check({
          taskId: task.id,
          schedule: task.schedule,
          episodeKey: dispatch.episodeKey,
          isRunning:
            task.lastRunStatus === "running" ||
            runningEventTaskIds.has(task.id) ||
            pendingDelayedEventFibers.has(task.id),
          nowMs,
        });
        if (!decision.allow) {
          skipped += 1;
          continue;
        }
        eventTriggerGuards.recordDispatched(task.id, dispatch.episodeKey, nowMs);
        triggered += 1;
        const delaySeconds = task.schedule.delaySeconds ?? 0;
        if (delaySeconds <= 0) {
          runningEventTaskIds.add(task.id);
          yield* runTask(task, "event", undefined, undefined, undefined, dispatch.details).pipe(
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(
              Effect.sync(() => {
                runningEventTaskIds.delete(task.id);
              }),
            ),
            Effect.forkIn(serviceScope),
          );
          continue;
        }
        // Pending event delays live in memory and are cancelled on server shutdown/restart.
        const delayedTaskId = task.id;
        let delayedFiber: Fiber.Fiber<void, never> | undefined;
        const delayedRun = Effect.gen(function* () {
          yield* Effect.sleep(Duration.seconds(delaySeconds));
          const latest = yield* findTask(delayedTaskId).pipe(
            Effect.catchCause(() => Effect.succeed(null)),
          );
          if (
            latest === null ||
            !latest.enabled ||
            latest.schedule.type !== "event" ||
            latest.schedule.event !== dispatch.event ||
            (dispatch.projectId !== undefined && latest.projectId !== dispatch.projectId) ||
            (dispatch.ref !== undefined && (latest.schedule.ref ?? "HEAD") !== dispatch.ref) ||
            latest.lastRunStatus === "running" ||
            runningEventTaskIds.has(delayedTaskId)
          ) {
            return;
          }
          // Release pending-wait handle before runTask starts so pause/edit/delete
          // cannot interrupt an already-started run mid-send.
          if (pendingDelayedEventFibers.get(delayedTaskId)?.fiber === delayedFiber) {
            pendingDelayedEventFibers.delete(delayedTaskId);
          }
          const fireNowMs = DateTime.toEpochMillis(yield* localNow);
          eventTriggerGuards.recordDispatched(delayedTaskId, dispatch.episodeKey, fireNowMs);
          runningEventTaskIds.add(delayedTaskId);
          yield* runTask(latest, "event", undefined, undefined, undefined, dispatch.details).pipe(
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(
              Effect.sync(() => {
                runningEventTaskIds.delete(delayedTaskId);
              }),
            ),
          );
        });
        delayedFiber = yield* delayedRun.pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (pendingDelayedEventFibers.get(delayedTaskId)?.fiber === delayedFiber) {
                pendingDelayedEventFibers.delete(delayedTaskId);
              }
            }),
          ),
          Effect.forkIn(serviceScope),
        );
        pendingDelayedEventFibers.set(delayedTaskId, {
          fiber: delayedFiber,
          botId: task.botId,
        });
      }
      return { triggered, skipped };
    });

    return ScheduledTaskService.of({
      botCommand,
      patchBot,
      mutate,
      botAuthority: bots.authority,
      list,
      find: findTask,
      findSettled,
      subscribeList,
      upsert,
      setEnabled,
      delete: deleteTask,
      deleteForThread,
      moveThreadTasks,
      announceThreadMoves: notifyChanged,
      runNow,
      rotateWebhookToken,
      listWebhookDeliveries,
      getWebhookDelivery,
      triggerWebhook,
      triggerEvent,
    });
  }),
);
