import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const MODEL_ROUTING_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_OFFLINE_POLICY_AGE_MS = 24 * 60 * 60 * 1000;
export const MODEL_ROUTING_SYNC_INTERVAL_MS = 15 * 60 * 1000;
export const MODEL_ROUTING_UNKNOWN = "unknown" as const;

export const ModelRoutingAccessMode = Schema.Literals(["read_only", "worktree_write"]);
export type ModelRoutingAccessMode = typeof ModelRoutingAccessMode.Type;

const hasUniqueStrings = (values: ReadonlyArray<string>): boolean =>
  new Set(values).size === values.length;

export const ModelRoutingHarnessCapabilities = Schema.Struct({
  access: Schema.Array(ModelRoutingAccessMode).check(
    Schema.makeFilter(hasUniqueStrings, {
      expected: "a duplicate-free list of access modes",
    }),
  ),
  structuredOutput: Schema.Boolean,
});
export type ModelRoutingHarnessCapabilities = typeof ModelRoutingHarnessCapabilities.Type;

export const ModelRoutingCatalogEntry = Schema.Struct({
  driverKind: TrimmedNonEmptyString,
  providerModelId: TrimmedNonEmptyString,
  canonicalModel: TrimmedNonEmptyString,
  family: TrimmedNonEmptyString,
  harnessCapabilities: ModelRoutingHarnessCapabilities,
  rawModelIds: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
  datedSuffixPrefix: Schema.optionalKey(TrimmedNonEmptyString),
});
export type ModelRoutingCatalogEntry = typeof ModelRoutingCatalogEntry.Type;

export const ModelRoutingCatalogAdditionsFile = Schema.Struct({
  additions: Schema.Array(ModelRoutingCatalogEntry),
});
export type ModelRoutingCatalogAdditionsFile = typeof ModelRoutingCatalogAdditionsFile.Type;

export const ModelRoutingResolvedProviderModel = Schema.Union([
  Schema.Struct({
    mapped: Schema.Literal(true),
    canonicalModel: TrimmedNonEmptyString,
    family: TrimmedNonEmptyString,
    harnessCapabilities: ModelRoutingHarnessCapabilities,
  }),
  Schema.Struct({
    mapped: Schema.Literal(false),
    canonicalModel: Schema.Literal(MODEL_ROUTING_UNKNOWN),
    family: Schema.Literal(MODEL_ROUTING_UNKNOWN),
  }),
]);
export type ModelRoutingResolvedProviderModel = typeof ModelRoutingResolvedProviderModel.Type;

export const ModelRoutingResolvedServedModel = Schema.Struct({
  mapped: Schema.Boolean,
  canonicalModel: Schema.String,
  family: Schema.String,
});
export type ModelRoutingResolvedServedModel = typeof ModelRoutingResolvedServedModel.Type;

export const ModelRoutingHarnessProfileVersion = Schema.Literals([
  "claudeAgent:v1",
  "codex:v1",
  "antigravity:v1",
]);
export type ModelRoutingHarnessProfileVersion = typeof ModelRoutingHarnessProfileVersion.Type;

export const ModelRoutingSubagentPinningContract = Schema.Struct({
  supported: Schema.Boolean,
  rule: TrimmedNonEmptyString,
});
export type ModelRoutingSubagentPinningContract = typeof ModelRoutingSubagentPinningContract.Type;

export const ModelRoutingStructuredOutputContract = Schema.Struct({
  supported: Schema.Boolean,
  mechanism: TrimmedNonEmptyString,
});
export type ModelRoutingStructuredOutputContract = typeof ModelRoutingStructuredOutputContract.Type;

export const ModelRoutingHarnessProfile = Schema.Struct({
  harnessProfileVersion: ModelRoutingHarnessProfileVersion,
  driverKind: TrimmedNonEmptyString,
  toolset: Schema.Array(TrimmedNonEmptyString),
  structuredOutputContract: ModelRoutingStructuredOutputContract,
  subagentPinningContract: ModelRoutingSubagentPinningContract,
  smallFastPinningContract: ModelRoutingSubagentPinningContract,
  auxiliaryAllowlist: Schema.Array(TrimmedNonEmptyString),
  evidenceComplete: Schema.Boolean,
});
export type ModelRoutingHarnessProfile = typeof ModelRoutingHarnessProfile.Type;

export const ModelRoutingOptionValue = Schema.Union([Schema.String, Schema.Boolean]);
export type ModelRoutingOptionValue = typeof ModelRoutingOptionValue.Type;

export const ModelRoutingOptions = Schema.Record(Schema.String, ModelRoutingOptionValue);
export type ModelRoutingOptions = typeof ModelRoutingOptions.Type;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export const Sha256Hex = Schema.String.check(
  Schema.isPattern(SHA256_HEX_PATTERN, {
    expected: "a 64-character lowercase hexadecimal SHA-256 digest",
  }),
);
export type Sha256Hex = typeof Sha256Hex.Type;

export function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  let maxDay = 31;
  if (month === 4 || month === 6 || month === 9 || month === 11) {
    maxDay = 30;
  } else if (month === 2) {
    maxDay = isLeap ? 29 : 28;
  }
  return day <= maxDay;
}

const UTC_ISO_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;
const OFFSET_ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

function isValidUtcIsoDateTime(value: string): boolean {
  const match = UTC_ISO_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  return (
    isValidGregorianDate(year, month, day) &&
    hour >= 0 &&
    hour <= 23 &&
    minute >= 0 &&
    minute <= 59 &&
    second >= 0 &&
    second <= 59
  );
}

function isValidIsoDateTime(value: string): boolean {
  const match = OFFSET_ISO_PATTERN.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    !isValidGregorianDate(year, month, day) ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return false;
  }
  if (match[8] === "Z") return true;
  const tzHour = Number(match[10]);
  const tzMinute = Number(match[11]);
  return tzHour >= 0 && tzHour <= 23 && tzMinute >= 0 && tzMinute <= 59;
}

export const StrictUtcIsoDateTime = Schema.String.check(
  Schema.makeFilter(isValidUtcIsoDateTime, {
    expected: "a valid UTC ISO-8601 date-time string",
  }),
);
export type StrictUtcIsoDateTime = typeof StrictUtcIsoDateTime.Type;

export const StrictIsoDateTime = Schema.String.check(
  Schema.makeFilter(isValidIsoDateTime, {
    expected: "a valid ISO-8601 date-time string",
  }),
);
export type StrictIsoDateTime = typeof StrictIsoDateTime.Type;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PlainJsonObject = Schema.Record(Schema.String, Schema.Unknown).check(
  Schema.makeFilter((value) => isPlainObject(value), {
    expected: "a plain JSON object",
  }),
);

export function isSafeLedgerRelativePath(value: string): boolean {
  if (value.length === 0) return false;
  if (
    value.startsWith("/") ||
    value.startsWith("\\") ||
    value.includes("\\") ||
    value.includes("\0")
  ) {
    return false;
  }
  if (/^[A-Za-z]:/.test(value)) return false;
  const segments = value.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return false;
    }
  }
  return true;
}

const SafeLedgerRelativePath = Schema.String.check(
  Schema.makeFilter(isSafeLedgerRelativePath, {
    expected: "a ledger-relative path without '..' or leading slash",
  }),
);

const NonEmptyString = Schema.String.check(Schema.isMinLength(1));

export const ModelRoutingGraderConfig = Schema.Struct({
  driverKind: NonEmptyString,
  canonicalModel: NonEmptyString,
  options: PlainJsonObject,
});
export type ModelRoutingGraderConfig = typeof ModelRoutingGraderConfig.Type;

const PassBar = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(1),
);

export const ModelRoutingEvalDefinition = Schema.Struct({
  evalId: NonEmptyString,
  evalVersion: PositiveInt,
  name: NonEmptyString,
  command: Schema.Array(NonEmptyString).check(Schema.isMinLength(1)),
  inputs: Schema.Array(SafeLedgerRelativePath).check(Schema.isMinLength(1)),
  passBar: PassBar,
  harnessAccess: ModelRoutingAccessMode,
  requiresStructuredOutput: Schema.Boolean,
  timeoutMs: Schema.optionalKey(PositiveInt),
  turnTimeoutMs: Schema.optionalKey(PositiveInt),
  maxConcurrentRuns: Schema.optionalKey(PositiveInt),
  maxConsecutiveTurnFailures: Schema.optionalKey(PositiveInt),
  grader: Schema.optionalKey(ModelRoutingGraderConfig),
});
export type ModelRoutingEvalDefinition = typeof ModelRoutingEvalDefinition.Type;

export const ModelRoutingEvalsFile = Schema.Struct({
  defaultOptionTargets: Schema.Array(PlainJsonObject),
  evals: Schema.Array(ModelRoutingEvalDefinition).check(
    Schema.makeFilter((evals) => hasUniqueStrings(evals.map((entry) => entry.evalId)), {
      expected: "unique evalId values across eval definitions",
    }),
  ),
});
export type ModelRoutingEvalsFile = typeof ModelRoutingEvalsFile.Type;

export const ModelRoutingBan = Schema.Struct({
  driverKind: Schema.optionalKey(Schema.String),
  canonicalModel: NonEmptyString,
  reason: Schema.String,
  since: StrictIsoDateTime,
});
export type ModelRoutingBan = typeof ModelRoutingBan.Type;

export const ModelRoutingOverridesFile = Schema.Struct({
  bans: Schema.Array(ModelRoutingBan),
});
export type ModelRoutingOverridesFile = typeof ModelRoutingOverridesFile.Type;

export const ModelRoutingRecordStatus = Schema.Literals(["passed", "failed", "skipped"]);
export type ModelRoutingRecordStatus = typeof ModelRoutingRecordStatus.Type;

function isStrictlySortedUnique(values: ReadonlyArray<string>): boolean {
  for (let i = 1; i < values.length; i += 1) {
    const prev = values[i - 1];
    const curr = values[i];
    if (prev === undefined || curr === undefined || !(prev < curr)) {
      return false;
    }
  }
  return true;
}

const ModelRoutingRecordRaw = Schema.Struct({
  schemaVersion: Schema.Literal(MODEL_ROUTING_SCHEMA_VERSION),
  driverKind: NonEmptyString,
  harnessProfileVersion: NonEmptyString,
  canonicalModel: NonEmptyString,
  family: NonEmptyString,
  options: ModelRoutingOptions,
  optionsHash: Sha256Hex,
  evalId: NonEmptyString,
  evalVersion: PositiveInt,
  evalDigest: Sha256Hex,
  status: ModelRoutingRecordStatus,
  score: Schema.NullOr(PassBar),
  sampleCount: NonNegativeInt,
  servedModelIds: Schema.Array(NonEmptyString),
  evaluatedAt: StrictUtcIsoDateTime,
  evaluatedOnMachine: NonEmptyString,
  meanInputTokens: Schema.optionalKey(Schema.Finite),
  meanOutputTokens: Schema.optionalKey(Schema.Finite),
  meanCachedInputTokens: Schema.optionalKey(Schema.Finite),
  meanCostUsd: Schema.optionalKey(Schema.Finite),
});

export const ModelRoutingRecord = ModelRoutingRecordRaw.check(
  Schema.makeFilter(
    (record) => {
      if (record.status === "skipped") {
        return (
          record.score === null && record.sampleCount === 0 && record.servedModelIds.length === 0
        );
      }
      return (
        record.score !== null &&
        record.sampleCount >= 1 &&
        record.servedModelIds.length >= 1 &&
        isStrictlySortedUnique(record.servedModelIds)
      );
    },
    {
      expected: "valid outcome or skipped record invariants",
    },
  ),
);
export type ModelRoutingRecord = typeof ModelRoutingRecord.Type;

export const ModelRoutingConfig = Schema.Struct({
  ledgerRemoteUrl: Schema.optionalKey(TrimmedNonEmptyString),
  maxOfflinePolicyAgeMs: Schema.optionalKey(PositiveInt),
  failClosedOnSnapshotDrift: Schema.optionalKey(Schema.Boolean),
});
export type ModelRoutingConfig = typeof ModelRoutingConfig.Type;

export const ModelRoutingSetupStatus = Schema.Literals(["configured", "ledger_not_configured"]);
export type ModelRoutingSetupStatus = typeof ModelRoutingSetupStatus.Type;

export interface ModelRoutingPolicySnapshot {
  readonly headCommit: string;
  readonly policyDigest: Sha256Hex;
  readonly evals: ModelRoutingEvalsFile;
  readonly catalogAdditions: ModelRoutingCatalogAdditionsFile;
  readonly overrides: ModelRoutingOverridesFile;
  readonly records: Readonly<Record<string, ModelRoutingRecord>>;
}

export interface ModelRoutingLedgerStatus {
  readonly setupStatus: ModelRoutingSetupStatus;
  readonly policyAvailable: boolean;
  readonly lastPulledAt: string | null;
  readonly unpushedCount: number;
  readonly lastSyncError: string | null;
  readonly policyStale: boolean;
  readonly policyDigest: Sha256Hex | null;
  readonly headCommit: string | null;
  readonly maxOfflinePolicyAgeMs: number;
  readonly failClosedOnSnapshotDrift: boolean;
}

export const MODEL_ROUTING_ECPA_DEFAULT_POOL = "ecpa-default" as const;
export const MODEL_ROUTING_DIRECT_DEFAULT_POOL = "default" as const;
export const MODEL_ROUTING_HEALTH_TTL_MS = 60_000;
export const MODEL_ROUTING_EXHAUSTED_BELOW_PERCENT = 2;
export const MODEL_ROUTING_DEGRADED_BELOW_PERCENT = 30;
export const MODEL_ROUTING_LOW_POOL_BELOW_PERCENT = 50;
export const MODEL_ROUTING_FAILOVER_SCORE_DROP_WARNING = 0.05;
export const MODEL_ROUTING_SCORE_COST_BAND = 0.02;
export const MODEL_ROUTING_DEFAULT_MAX_CONCURRENT_EVALS = 3 as const;
export const MODEL_ROUTING_DEFAULT_TURN_TIMEOUT_MS = 300_000 as const;
export const MODEL_ROUTING_DEFAULT_MAX_CONSECUTIVE_TURN_FAILURES = 3 as const;

export const ModelRoutingAttestation = Schema.Literals(["attested", "unattested"]);
export type ModelRoutingAttestation = typeof ModelRoutingAttestation.Type;

export const ModelRoutingRouteId = Schema.Struct({
  environmentId: NonEmptyString,
  providerInstanceId: NonEmptyString,
  model: NonEmptyString,
  accountPoolId: NonEmptyString,
});
export type ModelRoutingRouteId = typeof ModelRoutingRouteId.Type;

export const ModelRoutingRouteAttestationEntry = Schema.Struct({
  environmentId: Schema.optionalKey(NonEmptyString),
  providerInstanceId: NonEmptyString,
  model: Schema.optionalKey(NonEmptyString),
  accountPoolId: Schema.optionalKey(NonEmptyString),
  attestedNoCrossFamilyFallback: Schema.Boolean,
  attestedNoSameFamilyDowngrade: Schema.Boolean,
  attestedOptionsPassthrough: Schema.Boolean,
});
export type ModelRoutingRouteAttestationEntry = typeof ModelRoutingRouteAttestationEntry.Type;

export const ModelRoutingRoutesFile = Schema.Struct({
  routes: Schema.Array(ModelRoutingRouteAttestationEntry),
});
export type ModelRoutingRoutesFile = typeof ModelRoutingRoutesFile.Type;

export const ModelRoutingRoute = Schema.Struct({
  ...ModelRoutingRouteId.fields,
  driverKind: NonEmptyString,
  canonicalModel: NonEmptyString,
  family: NonEmptyString,
  attestation: ModelRoutingAttestation,
  access: Schema.Array(ModelRoutingAccessMode),
  structuredOutput: Schema.Boolean,
});
export type ModelRoutingRoute = typeof ModelRoutingRoute.Type;

const Percent = Schema.Finite.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(100),
);

export const ModelRoutingQuotaWindow = Schema.Struct({
  remainingPercent: Percent,
  resetsAt: Schema.NullOr(StrictIsoDateTime),
});
export type ModelRoutingQuotaWindow = typeof ModelRoutingQuotaWindow.Type;

export const ModelRoutingHealthErrorClass = Schema.Literals([
  "quota_exhausted",
  "rate_limited",
  "auth_failed",
  "provider_error",
  "served_model_mismatch",
  "served_model_uncataloged",
]);
export type ModelRoutingHealthErrorClass = typeof ModelRoutingHealthErrorClass.Type;

export const ModelRoutingHealthReport = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("measured"),
    window5h: ModelRoutingQuotaWindow,
    windowWeekly: ModelRoutingQuotaWindow,
  }),
  Schema.Struct({
    state: Schema.Literal("tripped"),
    errorClass: ModelRoutingHealthErrorClass,
    until: Schema.NullOr(StrictIsoDateTime),
    uncatalogedRawModelId: Schema.optionalKey(NonEmptyString),
    reason: Schema.String,
  }),
  Schema.Struct({ state: Schema.Literal("unknown") }),
]);
export type ModelRoutingHealthReport = typeof ModelRoutingHealthReport.Type;

export const ModelRoutingHealthTier = Schema.Literals([
  "healthy",
  "unknown",
  "degraded",
  "exhausted",
  "tripped",
]);
export type ModelRoutingHealthTier = typeof ModelRoutingHealthTier.Type;

export const ModelRoutingEffectiveHealth = Schema.Struct({
  tier: ModelRoutingHealthTier,
  usable: Schema.Boolean,
  headroomPercent: Schema.NullOr(Percent),
  recoversAt: Schema.NullOr(Schema.String),
  quotaRecovery: Schema.Boolean,
  reason: Schema.optionalKey(Schema.String),
});
export type ModelRoutingEffectiveHealth = typeof ModelRoutingEffectiveHealth.Type;

export const ModelRoutingRequestRole = Schema.Literals(["primary", "subagent", "auxiliary"]);
export type ModelRoutingRequestRole = typeof ModelRoutingRequestRole.Type;

export const ModelRoutingRequestEvidence = Schema.Struct({
  requestId: NonEmptyString,
  role: ModelRoutingRequestRole,
  rawModelId: Schema.NullOr(Schema.String),
  canonicalModel: Schema.String,
  family: Schema.String,
  executedOptions: Schema.optionalKey(ModelRoutingOptions),
  outboundOptions: Schema.optionalKey(ModelRoutingOptions),
  t3Sidecar: Schema.optionalKey(Schema.Boolean),
});
export type ModelRoutingRequestEvidence = typeof ModelRoutingRequestEvidence.Type;

export const ModelRoutingTurnFailureCode = Schema.Literals([
  "no_primary_request",
  "missing_raw_model_id",
  "served_model_uncataloged",
  "served_model_mismatch",
  "auxiliary_not_allowed",
  "options_unproven",
  "options_mismatch",
]);
export type ModelRoutingTurnFailureCode = typeof ModelRoutingTurnFailureCode.Type;

export const ModelRoutingTurnFailure = Schema.Struct({
  code: ModelRoutingTurnFailureCode,
  requestId: Schema.optionalKey(Schema.String),
  detail: Schema.String,
});
export type ModelRoutingTurnFailure = typeof ModelRoutingTurnFailure.Type;

export const ModelRoutingTurnTokenUsage = Schema.Struct({
  inputTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  reportedCostUsd: Schema.NullOr(Schema.Finite),
});
export type ModelRoutingTurnTokenUsage = typeof ModelRoutingTurnTokenUsage.Type;

export const ModelRoutingRunRecord = Schema.Struct({
  runId: NonEmptyString,
  threadId: Schema.optionalKey(Schema.String),
  route: ModelRoutingRouteId,
  driverKind: NonEmptyString,
  canonicalModel: NonEmptyString,
  family: NonEmptyString,
  options: ModelRoutingOptions,
  attestation: ModelRoutingAttestation,
  effectiveAccess: ModelRoutingAccessMode,
  structuredOutput: Schema.Boolean,
  requestEvidence: Schema.Array(ModelRoutingRequestEvidence),
  tokenUsage: Schema.optionalKey(ModelRoutingTurnTokenUsage),
});
export type ModelRoutingRunRecord = typeof ModelRoutingRunRecord.Type;

export const ModelRoutingSlotWeight = Schema.Literals(["heavy", "normal", "conditional"]);
export type ModelRoutingSlotWeight = typeof ModelRoutingSlotWeight.Type;

export const ModelRoutingCandidateRef = Schema.Struct({
  ...ModelRoutingRouteId.fields,
  driverKind: NonEmptyString,
  canonicalModel: NonEmptyString,
  options: ModelRoutingOptions,
});
export type ModelRoutingCandidateRef = typeof ModelRoutingCandidateRef.Type;

export const ModelRoutingSlotPin = Schema.Struct({
  state: Schema.Literals(["finished", "in_flight"]),
  candidate: ModelRoutingCandidateRef,
  family: NonEmptyString,
});
export type ModelRoutingSlotPin = typeof ModelRoutingSlotPin.Type;

export const ModelRoutingSlot = Schema.Struct({
  slot: NonEmptyString,
  access: ModelRoutingAccessMode,
  structuredOutput: Schema.Boolean,
  weight: ModelRoutingSlotWeight,
  requiresEvals: Schema.Array(NonEmptyString),
  preferredRoute: Schema.optionalKey(ModelRoutingRouteId),
  pinned: Schema.optionalKey(ModelRoutingSlotPin),
});
export type ModelRoutingSlot = typeof ModelRoutingSlot.Type;

export const ModelRoutingConstraint = Schema.Struct({
  slots: Schema.Tuple([NonEmptyString, NonEmptyString]),
  kind: Schema.Literals(["different_family", "same_family"]),
});
export type ModelRoutingConstraint = typeof ModelRoutingConstraint.Type;

export const ModelRoutingResolveInput = Schema.Struct({
  slots: Schema.Array(ModelRoutingSlot).check(Schema.isMinLength(1)),
  constraints: Schema.optionalKey(Schema.Array(ModelRoutingConstraint)),
  historicalFamilies: Schema.optionalKey(Schema.Array(NonEmptyString)),
});
export type ModelRoutingResolveInput = typeof ModelRoutingResolveInput.Type;

export const ModelRoutingBackupCandidate = Schema.Struct({
  candidate: ModelRoutingCandidateRef,
  family: NonEmptyString,
  optionsHash: Sha256Hex,
  attestation: ModelRoutingAttestation,
  healthTier: ModelRoutingHealthTier,
  score: Schema.Finite,
  estimatedCostUsd: Schema.NullOr(Schema.Finite),
});
export type ModelRoutingBackupCandidate = typeof ModelRoutingBackupCandidate.Type;

export const ModelRoutingAssignment = Schema.Struct({
  slot: NonEmptyString,
  candidate: ModelRoutingCandidateRef,
  family: NonEmptyString,
  optionsHash: Sha256Hex,
  attestation: ModelRoutingAttestation,
  healthTier: ModelRoutingHealthTier,
  score: Schema.Finite,
  pinned: Schema.Boolean,
  estimatedCostUsd: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  backups: Schema.optionalKey(Schema.Array(ModelRoutingBackupCandidate)),
});
export type ModelRoutingAssignment = typeof ModelRoutingAssignment.Type;

export const ModelRoutingSolverWarning = Schema.Struct({
  code: Schema.Literals(["failover_score_drop"]),
  detail: Schema.String,
});
export type ModelRoutingSolverWarning = typeof ModelRoutingSolverWarning.Type;

export const ModelRoutingResolveResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
    assignments: Schema.Array(ModelRoutingAssignment),
    objective: Schema.Array(Schema.Finite),
    warnings: Schema.Array(ModelRoutingSolverWarning),
    /**
     * Present when the search hit its work limit: the assignments are valid, but better ones may exist.
     * A key and not a warning code, because an older linked server refuses a code it does not know.
     */
    provenOptimal: Schema.optionalKey(Schema.Literal(false)),
  }),
  Schema.Struct({
    status: Schema.Literal("infeasible"),
    reason: Schema.String,
    earliestResetAt: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    status: Schema.Literal("invalid"),
    errors: Schema.Array(Schema.String),
  }),
]);
export type ModelRoutingResolveResult = typeof ModelRoutingResolveResult.Type;

export const ModelRoutingValidateInput = Schema.Struct({
  ...ModelRoutingResolveInput.fields,
  assignments: Schema.Array(
    Schema.Struct({ slot: NonEmptyString, candidate: ModelRoutingCandidateRef }),
  ),
});
export type ModelRoutingValidateInput = typeof ModelRoutingValidateInput.Type;

export const ModelRoutingValidateResult = Schema.Struct({
  valid: Schema.Boolean,
  violations: Schema.Array(Schema.String),
});
export type ModelRoutingValidateResult = typeof ModelRoutingValidateResult.Type;

export const ModelRoutingReportHealthInput = Schema.Struct({
  ...ModelRoutingRouteId.fields,
  driverKind: NonEmptyString,
  report: ModelRoutingHealthReport,
});
export type ModelRoutingReportHealthInput = typeof ModelRoutingReportHealthInput.Type;

export const ModelRoutingReportHealthResult = Schema.Struct({
  key: Schema.String,
  canonicalModel: Schema.String,
  health: ModelRoutingEffectiveHealth,
});
export type ModelRoutingReportHealthResult = typeof ModelRoutingReportHealthResult.Type;

export const ModelRoutingEvalGrant = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("production") }),
  Schema.Struct({ kind: Schema.Literal("eval_target"), token: NonEmptyString }),
  Schema.Struct({ kind: Schema.Literal("eval_grader"), token: NonEmptyString }),
]);
export type ModelRoutingEvalGrant = typeof ModelRoutingEvalGrant.Type;

export const ModelRoutingEvalReport = Schema.Struct({
  runIds: Schema.Array(NonEmptyString),
  sampleCount: NonNegativeInt,
  score: PassBar,
});
export type ModelRoutingEvalReport = typeof ModelRoutingEvalReport.Type;

export const ModelRoutingDiscoveryModel = Schema.Struct({
  driverKind: NonEmptyString,
  providerModelId: NonEmptyString,
  canonicalModel: Schema.String,
  family: Schema.String,
});
export type ModelRoutingDiscoveryModel = typeof ModelRoutingDiscoveryModel.Type;

/** One cataloged model at one schema-filtered default options target, with the evals it lacks. */
export const ModelRoutingUnevaluatedTarget = Schema.Struct({
  ...ModelRoutingDiscoveryModel.fields,
  options: ModelRoutingOptions,
  optionsHash: Sha256Hex,
  missingEvalIds: Schema.Array(NonEmptyString),
});
export type ModelRoutingUnevaluatedTarget = typeof ModelRoutingUnevaluatedTarget.Type;

export const ModelRoutingSnapshotItem = Schema.Struct({
  rawModelId: NonEmptyString,
  canonicalModel: Schema.String,
  family: Schema.String,
});
export type ModelRoutingSnapshotItem = typeof ModelRoutingSnapshotItem.Type;

export const ModelRoutingDiscovery = Schema.Struct({
  uncatalogedModels: Schema.Array(ModelRoutingDiscoveryModel),
  unevaluatedModels: Schema.Array(ModelRoutingUnevaluatedTarget),
  snapshotDrifts: Schema.Array(ModelRoutingSnapshotItem),
  uncatalogedSnapshots: Schema.Array(ModelRoutingSnapshotItem),
});
export type ModelRoutingDiscovery = typeof ModelRoutingDiscovery.Type;

export const ModelRoutingRunStepStatus = Schema.Literals([
  "pending",
  "running",
  "passed",
  "failed",
  "gate_failed",
  "error",
]);
export type ModelRoutingRunStepStatus = typeof ModelRoutingRunStepStatus.Type;

export const ModelRoutingRunStep = Schema.Struct({
  evalId: NonEmptyString,
  status: ModelRoutingRunStepStatus,
  detail: Schema.optionalKey(Schema.String),
});
export type ModelRoutingRunStep = typeof ModelRoutingRunStep.Type;

export const ModelRoutingActiveRunTarget = Schema.Struct({
  canonicalModel: NonEmptyString,
  driverKind: NonEmptyString,
  optionsSummary: Schema.String,
  evalId: NonEmptyString,
  stepIndex: PositiveInt,
  totalSteps: PositiveInt,
  status: Schema.Literals(["pending", "running"]),
});
export type ModelRoutingActiveRunTarget = typeof ModelRoutingActiveRunTarget.Type;

export const ModelRoutingActiveRunCompleted = Schema.Struct({
  canonicalModel: NonEmptyString,
  driverKind: NonEmptyString,
  optionsSummary: Schema.String,
  evalId: NonEmptyString,
  score: Schema.NullOr(PassBar),
  passBar: PassBar,
  passed: Schema.Boolean,
  status: ModelRoutingRunStepStatus,
  detail: Schema.optionalKey(Schema.String),
});
export type ModelRoutingActiveRunCompleted = typeof ModelRoutingActiveRunCompleted.Type;

export const ModelRoutingActiveRun = Schema.Struct({
  running: Schema.Boolean,
  targetLabel: Schema.optionalKey(Schema.String),
  evalId: Schema.optionalKey(NonEmptyString),
  passBar: Schema.optionalKey(PassBar),
  steps: Schema.Array(ModelRoutingRunStep),
  runningTargets: Schema.optionalKey(Schema.Array(ModelRoutingActiveRunTarget)),
  completedTargets: Schema.optionalKey(Schema.Array(ModelRoutingActiveRunCompleted)),
});
export type ModelRoutingActiveRun = typeof ModelRoutingActiveRun.Type;

export const ModelRoutingStatusResponse = Schema.Struct({
  setupStatus: ModelRoutingSetupStatus,
  discovery: ModelRoutingDiscovery,
  sync: Schema.Struct({
    lastPulledAt: Schema.NullOr(Schema.String),
    unpushedCount: NonNegativeInt,
    lastSyncError: Schema.NullOr(Schema.String),
  }),
  activeRun: ModelRoutingActiveRun,
});
export type ModelRoutingStatusResponse = typeof ModelRoutingStatusResponse.Type;

export const ModelRoutingRunTarget = Schema.Struct({
  driverKind: NonEmptyString,
  providerModelId: NonEmptyString,
  canonicalModel: NonEmptyString,
  options: ModelRoutingOptions,
});
export type ModelRoutingRunTarget = typeof ModelRoutingRunTarget.Type;

export const ModelRoutingRunRequest = Schema.Struct({
  driverKind: NonEmptyString,
  providerModelId: NonEmptyString,
  canonicalModel: NonEmptyString,
  options: ModelRoutingOptions,
  evalIds: Schema.optionalKey(Schema.Array(NonEmptyString)),
  additionalTargets: Schema.optionalKey(Schema.Array(ModelRoutingRunTarget)),
});
export type ModelRoutingRunRequest = typeof ModelRoutingRunRequest.Type;

export const ModelRoutingSkipRequest = Schema.Struct({
  driverKind: NonEmptyString,
  canonicalModel: NonEmptyString,
  options: ModelRoutingOptions,
  evalIds: Schema.Array(NonEmptyString).check(Schema.isMinLength(1)),
});
export type ModelRoutingSkipRequest = typeof ModelRoutingSkipRequest.Type;

export const ModelRoutingRunResponse = Schema.Union([
  Schema.Struct({ status: Schema.Literal("started"), targetLabel: Schema.String }),
  Schema.Struct({ status: Schema.Literal("busy"), targetLabel: Schema.String }),
  Schema.Struct({ status: Schema.Literal("error"), code: Schema.String, detail: Schema.String }),
]);
export type ModelRoutingRunResponse = typeof ModelRoutingRunResponse.Type;

export const ModelRoutingSkipResponse = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      evalId: NonEmptyString,
      status: Schema.Literals(["written", "aborted", "error"]),
      detail: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type ModelRoutingSkipResponse = typeof ModelRoutingSkipResponse.Type;

export const ModelRoutingResolvedRouteAdmissionInput = Schema.Struct({
  grant: ModelRoutingEvalGrant,
  route: ModelRoutingRoute,
  options: ModelRoutingOptions,
  requestedAccess: ModelRoutingAccessMode,
  requiresEvals: Schema.Array(NonEmptyString),
  policyDigest: Schema.optionalKey(NonEmptyString),
});
export type ModelRoutingResolvedRouteAdmissionInput =
  typeof ModelRoutingResolvedRouteAdmissionInput.Type;

/** Append-only eval run history entry stored under `runs/<evalSessionId>.json` in the ledger. */
export const ModelRoutingRunLogEntry = Schema.Struct({
  schemaVersion: Schema.Literal(MODEL_ROUTING_SCHEMA_VERSION),
  evalSessionId: NonEmptyString,
  completedAt: StrictIsoDateTime,
  host: NonEmptyString,
  evalId: NonEmptyString,
  evalVersion: PositiveInt,
  evalDigest: Sha256Hex,
  driverKind: NonEmptyString,
  harnessProfileVersion: NonEmptyString,
  canonicalModel: NonEmptyString,
  family: NonEmptyString,
  options: ModelRoutingOptions,
  optionsHash: Sha256Hex,
  score: Schema.NullOr(PassBar),
  passed: Schema.Boolean,
  rejected: Schema.Boolean,
  note: Schema.optionalKey(Schema.String),
  servedModelIds: Schema.Array(NonEmptyString),
  sampleCount: NonNegativeInt,
});
export type ModelRoutingRunLogEntry = typeof ModelRoutingRunLogEntry.Type;

export const ModelRoutingSettingsRoute = Schema.Struct({
  ...ModelRoutingRoute.fields,
  health: ModelRoutingEffectiveHealth,
  reportsRequestEvidence: Schema.Boolean,
  isDirect: Schema.Boolean,
  attestationEntry: Schema.optionalKey(ModelRoutingRouteAttestationEntry),
});
export type ModelRoutingSettingsRoute = typeof ModelRoutingSettingsRoute.Type;

export const ModelRoutingSettingsResponse = Schema.Struct({
  setupStatus: ModelRoutingSetupStatus,
  environmentId: NonEmptyString,
  config: Schema.Struct({
    ledgerRemoteUrl: Schema.NullOr(Schema.String),
    ledgerBranch: NonEmptyString,
    maxOfflinePolicyAgeMs: PositiveInt,
  }),
  harnessProfiles: Schema.Record(Schema.String, Schema.String),
  evals: Schema.Array(ModelRoutingEvalDefinition),
  evalDigests: Schema.Record(Schema.String, Schema.String),
  records: Schema.Array(ModelRoutingRecord),
  runs: Schema.Array(ModelRoutingRunLogEntry),
  bans: Schema.Array(ModelRoutingBan),
  catalog: Schema.Array(ModelRoutingCatalogEntry),
  routes: Schema.Array(ModelRoutingSettingsRoute),
  discovery: ModelRoutingDiscovery,
  sync: Schema.Struct({
    lastPulledAt: Schema.NullOr(Schema.String),
    unpushedCount: NonNegativeInt,
    lastSyncError: Schema.NullOr(Schema.String),
    policyStale: Schema.Boolean,
  }),
  activeRun: ModelRoutingActiveRun,
});
export type ModelRoutingSettingsResponse = typeof ModelRoutingSettingsResponse.Type;

export const ModelRoutingSaveBenchmarkRequest = Schema.Struct({
  evalId: Schema.optionalKey(NonEmptyString),
  name: NonEmptyString,
  command: Schema.Array(NonEmptyString).check(Schema.isMinLength(1)),
  inputs: Schema.Array(SafeLedgerRelativePath).check(Schema.isMinLength(1)),
  passBar: PassBar,
  harnessAccess: ModelRoutingAccessMode,
  requiresStructuredOutput: Schema.Boolean,
  timeoutMs: Schema.optionalKey(PositiveInt),
  turnTimeoutMs: Schema.optionalKey(PositiveInt),
  maxConcurrentRuns: Schema.optionalKey(PositiveInt),
  maxConsecutiveTurnFailures: Schema.optionalKey(PositiveInt),
});
export type ModelRoutingSaveBenchmarkRequest = typeof ModelRoutingSaveBenchmarkRequest.Type;

export const ModelRoutingSaveBenchmarkResponse = Schema.Struct({
  status: Schema.Literal("saved"),
  eval: ModelRoutingEvalDefinition,
  versionBumped: Schema.Boolean,
});
export type ModelRoutingSaveBenchmarkResponse = typeof ModelRoutingSaveBenchmarkResponse.Type;

export const ModelRoutingBanRequest = Schema.Struct({
  canonicalModel: NonEmptyString,
  driverKind: Schema.optionalKey(NonEmptyString),
  reason: NonEmptyString,
});
export type ModelRoutingBanRequest = typeof ModelRoutingBanRequest.Type;

export const ModelRoutingUnbanRequest = Schema.Struct({
  canonicalModel: NonEmptyString,
  driverKind: Schema.optionalKey(NonEmptyString),
});
export type ModelRoutingUnbanRequest = typeof ModelRoutingUnbanRequest.Type;

export const ModelRoutingMapSnapshotRequest = Schema.Struct({
  rawModelId: NonEmptyString,
  driverKind: NonEmptyString,
  canonicalModel: NonEmptyString,
  family: NonEmptyString,
  providerModelId: Schema.optionalKey(NonEmptyString),
});
export type ModelRoutingMapSnapshotRequest = typeof ModelRoutingMapSnapshotRequest.Type;

export const ModelRoutingRouteTrustRequest = Schema.Struct({
  environmentId: Schema.optionalKey(NonEmptyString),
  providerInstanceId: NonEmptyString,
  model: Schema.optionalKey(NonEmptyString),
  accountPoolId: Schema.optionalKey(NonEmptyString),
  trust: Schema.Boolean,
  attestedNoCrossFamilyFallback: Schema.Boolean,
  attestedNoSameFamilyDowngrade: Schema.Boolean,
  attestedOptionsPassthrough: Schema.Boolean,
});
export type ModelRoutingRouteTrustRequest = typeof ModelRoutingRouteTrustRequest.Type;

export const ModelRoutingClearTripRequest = Schema.Struct({
  environmentId: NonEmptyString,
  providerInstanceId: NonEmptyString,
  canonicalModel: NonEmptyString,
  accountPoolId: NonEmptyString,
});
export type ModelRoutingClearTripRequest = typeof ModelRoutingClearTripRequest.Type;

export const ModelRoutingUpdateConfigRequest = Schema.Struct({
  ledgerRemoteUrl: NonEmptyString,
  ledgerBranch: Schema.optionalKey(NonEmptyString),
});
export type ModelRoutingUpdateConfigRequest = typeof ModelRoutingUpdateConfigRequest.Type;

export const ModelRoutingEvalTurnRequest = Schema.Struct({
  token: NonEmptyString,
  prompt: NonEmptyString,
  cwd: Schema.optionalKey(NonEmptyString),
});
export type ModelRoutingEvalTurnRequest = typeof ModelRoutingEvalTurnRequest.Type;

export const ModelRoutingEvalTurnErrorCode = Schema.Literals([
  "invalid_grant",
  "admission_refused",
  "provider_fatal",
  "provider_transient",
  "rate_limited",
  "turn_timeout",
  "turn_failed",
  "circuit_open",
]);
export type ModelRoutingEvalTurnErrorCode = typeof ModelRoutingEvalTurnErrorCode.Type;

export const ModelRoutingEvalTurnResponse = Schema.Struct({
  runId: NonEmptyString,
  text: Schema.String,
  verified: Schema.Boolean,
  servedModelIds: Schema.Array(NonEmptyString),
  failures: Schema.Array(ModelRoutingTurnFailure),
});
export type ModelRoutingEvalTurnResponse = typeof ModelRoutingEvalTurnResponse.Type;
