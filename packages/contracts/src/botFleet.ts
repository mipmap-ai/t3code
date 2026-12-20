import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  ForwardCompatibleNullable,
  IsoDateTime,
  ProjectId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderOptionSelections } from "./model.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import {
  ScheduledTaskThreadMode,
  UltraBot,
  UltraBotFieldLink,
  UltraBotLinkableField,
  UltraBotLinkGroupId,
  UltraBotMcpTool,
  UltraBotNotificationPolicy,
  UltraBotSkills,
} from "./scheduledTask.ts";

/** The newest Fleet read and configuration patch this contract describes. */
export const BOT_FLEET_VERSION = 1;
export const BOT_CONFIG_PATCH_VERSION = 1;

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const Version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

// ── Fleet read ──────────────────────────────────────────────────────────────

/** `24h` is trailing time in hourly buckets; `7d` and `30d` are calendar days including today. */
export const BotFleetWindow = Schema.Literals(["24h", "7d", "30d"]);
export type BotFleetWindow = typeof BotFleetWindow.Type;

export const BotFleetInput = Schema.Struct({
  version: Version,
  window: BotFleetWindow,
  /** IANA zone for day buckets. Absent or unknown zones use the host's zone, echoed back. */
  timeZone: Schema.optionalKey(TrimmedNonEmptyString),
});
export type BotFleetInput = typeof BotFleetInput.Type;

/**
 * One logical execution counts once, by its terminal outcome. Timeouts are not also failures.
 * Refusals and dispatch failures are trigger decisions, counted apart from executions.
 */
export const BotFleetCounts = Schema.Struct({
  completed: Count,
  failed: Count,
  timedOut: Count,
  interrupted: Count,
  /** Includes rolled-back runs. */
  cancelled: Count,
  neverStarted: Count,
  refused: Count,
  dispatchFailed: Count,
});
export type BotFleetCounts = typeof BotFleetCounts.Type;

/** Only buckets with a count are sent; `index` points into the result's `bucketStarts`. */
export const BotFleetBucket = Schema.Struct({
  index: Count,
  ...BotFleetCounts.fields,
});
export type BotFleetBucket = typeof BotFleetBucket.Type;

export const BotFleetRunOutcome = Schema.Literals([
  "completed",
  "failed",
  "timed_out",
  "interrupted",
  "cancelled",
  "rolled_back",
  "never_started",
]);
export type BotFleetRunOutcome = typeof BotFleetRunOutcome.Type;

/** A recorded execution. `configRevision` is null for runs from before revisions were captured. */
export const BotFleetRunEvidence = Schema.Struct({
  executionId: TrimmedNonEmptyString,
  outcome: BotFleetRunOutcome,
  occurredAt: IsoDateTime,
  triggerId: Schema.NullOr(TrimmedNonEmptyString),
  origin: Schema.String,
  configRevision: Schema.NullOr(Revision),
});
export type BotFleetRunEvidence = typeof BotFleetRunEvidence.Type;

/** A trigger decision that started no execution. `reason` is a closed code, never error text. */
export const BotFleetDispatchEvidence = Schema.Struct({
  kind: Schema.Literals(["refused", "dispatch_failed"]),
  reason: Schema.NullOr(Schema.String),
  executionId: Schema.NullOr(TrimmedNonEmptyString),
  occurredAt: IsoDateTime,
  triggerId: Schema.NullOr(TrimmedNonEmptyString),
});
export type BotFleetDispatchEvidence = typeof BotFleetDispatchEvidence.Type;

export const BotFleetBot = Schema.Struct({
  botId: TrimmedNonEmptyString,
  logicalBotId: TrimmedNonEmptyString,
  revision: Revision,
  enabled: Schema.Boolean,
  /** Live: provider runs in progress, and requests not yet started. Separate from health. */
  active: Count,
  queued: Count,
  totals: BotFleetCounts,
  buckets: ForwardCompatibleArray(BotFleetBucket),
  /**
   * Latest evidence within retention, regardless of window. Null when none is recorded, or when
   * this client cannot read it (a newer outcome or kind); the rest of the Bot still decodes.
   */
  latest: ForwardCompatibleNullable(BotFleetRunEvidence),
  lastCompleted: ForwardCompatibleNullable(BotFleetRunEvidence),
  /** Latest failed, timed-out or never-started execution; interruptions never replace it. */
  lastProblem: ForwardCompatibleNullable(BotFleetRunEvidence),
  /**
   * The newest completed, failed, timed-out or never-started execution of each current enabled
   * trigger within retention, with a null trigger for direct runs. Absent from older hosts, and
   * when a Bot has more enabled triggers than one read carries; the per-Bot slots apply then.
   */
  latestByTrigger: Schema.optionalKey(ForwardCompatibleArray(BotFleetRunEvidence)),
  lastDispatchProblem: ForwardCompatibleNullable(BotFleetDispatchEvidence),
  fieldLinks: ForwardCompatibleArray(UltraBotFieldLink),
});
export type BotFleetBot = typeof BotFleetBot.Type;

export const BotFleetCoverageGap = Schema.Literals([
  /** The window reaches past retained telemetry. */
  "retention",
  /** Finished runs not yet recorded; their outcomes are missing from the counts. */
  "pending_records",
  /** More Bots than one read carries; `bots` holds the first by id. */
  "truncated",
]);
export type BotFleetCoverageGap = typeof BotFleetCoverageGap.Type;

export const BotFleetResult = Schema.Struct({
  version: Version,
  generatedAt: IsoDateTime,
  window: BotFleetWindow,
  timeZone: TrimmedNonEmptyString,
  windowStart: IsoDateTime,
  windowEnd: IsoDateTime,
  bucketStarts: Schema.Array(IsoDateTime),
  coverage: Schema.Struct({
    complete: Schema.Boolean,
    /** The earliest instant the counts fully describe. */
    since: IsoDateTime,
    pendingRecords: Count,
    truncatedBots: Count,
    gaps: ForwardCompatibleArray(BotFleetCoverageGap),
  }),
  /** Every Bot on the host, including those with no runs. */
  bots: ForwardCompatibleArray(BotFleetBot),
});
export type BotFleetResult = typeof BotFleetResult.Type;

// ── Configuration patch ─────────────────────────────────────────────────────

/** Optional fields a patch may clear. `limitMinutes` clears to no limit. */
export const ULTRA_BOT_CLEARABLE_FIELDS = [
  "autoSettle",
  "limitMinutes",
  "skills",
  "notifications",
  "mcpTool",
] as const;
export const UltraBotClearableField = Schema.Literals(ULTRA_BOT_CLEARABLE_FIELDS);
export type UltraBotClearableField = typeof UltraBotClearableField.Type;

/**
 * The model to run. The destination keeps `instanceId` when it has that instance; otherwise it
 * uses its own instance of `driver`, so a linked model never carries another host's instance.
 */
export const BotConfigPatchModelSelection = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: Schema.optionalKey(ProviderDriverKind),
  model: TrimmedNonEmptyString,
  options: Schema.optionalKey(ProviderOptionSelections),
});
export type BotConfigPatchModelSelection = typeof BotConfigPatchModelSelection.Type;

/** Explicit sets. An omitted field is untouched; clearing uses `clear`. */
export const BotConfigPatchSet = Schema.Struct({
  name: Schema.optionalKey(UltraBot.fields.name),
  description: Schema.optionalKey(Schema.String),
  instructions: Schema.optionalKey(UltraBot.fields.instructions),
  projectId: Schema.optionalKey(ProjectId),
  modelSelection: Schema.optionalKey(BotConfigPatchModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  threadMode: Schema.optionalKey(ScheduledTaskThreadMode),
  autoSettle: Schema.optionalKey(Schema.Boolean),
  scheduling: Schema.optionalKey(UltraBot.fields.scheduling),
  limitMinutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  skills: Schema.optionalKey(UltraBotSkills),
  notifications: Schema.optionalKey(UltraBotNotificationPolicy),
  mcpTool: Schema.optionalKey(UltraBotMcpTool),
});
export type BotConfigPatchSet = typeof BotConfigPatchSet.Type;
export type BotConfigPatchField = keyof BotConfigPatchSet;

/** `null` leaves the field's link group; a field not listed keeps its link. */
export const BotConfigLinkChange = Schema.Struct({
  field: UltraBotLinkableField,
  linkGroupId: Schema.NullOr(UltraBotLinkGroupId),
});
export type BotConfigLinkChange = typeof BotConfigLinkChange.Type;

/**
 * One installation's change from the revision the client saw. Retrying with the same
 * `operationId` and request returns the stored receipt instead of writing again.
 */
export const BotConfigPatchInput = Schema.Struct({
  version: Version,
  operationId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  botId: TrimmedNonEmptyString,
  expectedRevision: Revision,
  set: Schema.optionalKey(BotConfigPatchSet),
  clear: Schema.optionalKey(Schema.Array(UltraBotClearableField).check(Schema.isMaxLength(16))),
  links: Schema.optionalKey(Schema.Array(BotConfigLinkChange).check(Schema.isMaxLength(32))),
});
export type BotConfigPatchInput = typeof BotConfigPatchInput.Type;

export const BotConfigPatchRejection = Schema.Literals([
  "unsupported_version",
  "not_found",
  /** The same field set and cleared, a field linked twice, or a value the host cannot store. */
  "invalid",
  "project_missing",
  "model_unavailable",
  /** Refused by this host's policy: caller limits, managed policy or cloud configuration. */
  "denied",
  /** The operation id was already applied with a different request. */
  "operation_reused",
]);
export type BotConfigPatchRejection = typeof BotConfigPatchRejection.Type;

export const BotConfigPatchApplied = Schema.Struct({
  status: Schema.Literal("applied"),
  version: Version,
  operationId: TrimmedNonEmptyString,
  botId: TrimmedNonEmptyString,
  /** The revision after the patch; equal to the expected one when nothing changed. */
  revision: Revision,
  changedFields: ForwardCompatibleArray(TrimmedNonEmptyString),
  linkChangedFields: ForwardCompatibleArray(UltraBotLinkableField),
  appliedAt: IsoDateTime,
  /** True when this is the stored receipt of an earlier identical request. */
  replayed: Schema.Boolean,
});
export type BotConfigPatchApplied = typeof BotConfigPatchApplied.Type;

export const BotConfigPatchConflict = Schema.Struct({
  status: Schema.Literal("conflict"),
  version: Version,
  operationId: TrimmedNonEmptyString,
  botId: TrimmedNonEmptyString,
  expectedRevision: Revision,
  currentRevision: Revision,
});
export type BotConfigPatchConflict = typeof BotConfigPatchConflict.Type;

export const BotConfigPatchRejected = Schema.Struct({
  status: Schema.Literal("rejected"),
  version: Version,
  operationId: TrimmedNonEmptyString,
  botId: TrimmedNonEmptyString,
  reason: BotConfigPatchRejection,
  message: Schema.String,
  field: Schema.optionalKey(TrimmedNonEmptyString),
  supportedVersion: Schema.optionalKey(Version),
});
export type BotConfigPatchRejected = typeof BotConfigPatchRejected.Type;

export const BotConfigPatchResult = Schema.Union([
  BotConfigPatchApplied,
  BotConfigPatchConflict,
  BotConfigPatchRejected,
]);
export type BotConfigPatchResult = typeof BotConfigPatchResult.Type;
