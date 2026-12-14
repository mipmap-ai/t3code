import * as Schema from "effect/Schema";

import {
  AuthSessionId,
  EnvironmentId,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { HostPressure, HostResourcesSnapshot } from "./resourceTelemetry.ts";

const EpochMs = NonNegativeInt;
const Revision = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));

export const UltraAutopilotMode = Schema.Literals([
  "balanced",
  "performance",
  "conservative",
  "off",
]);
export type UltraAutopilotMode = typeof UltraAutopilotMode.Type;

export const UltraDiagnosticEvent = Schema.Struct({
  at: EpochMs,
  kind: TrimmedNonEmptyString,
  summary: Schema.String,
});
export type UltraDiagnosticEvent = typeof UltraDiagnosticEvent.Type;

// ── Restart ─────────────────────────────────────────────────────────────

export const ULTRA_RESTART_NOW_CONFIRMATION = "restart-now" as const;
export const ULTRA_ROLLBACK_CONFIRMATION = "rollback" as const;

export const UltraRestartMode = Schema.Literals(["when-idle", "now"]);
export type UltraRestartMode = typeof UltraRestartMode.Type;

export const UltraRestartRequest = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("when-idle") }),
  Schema.Struct({
    mode: Schema.Literal("now"),
    confirmation: Schema.Literal(ULTRA_RESTART_NOW_CONFIRMATION),
  }),
]);
export type UltraRestartRequest = typeof UltraRestartRequest.Type;

export const UltraRestartState = Schema.Struct({
  status: Schema.Literals(["none", "waiting-for-idle", "restarting", "unavailable"]),
  mode: Schema.NullOr(UltraRestartMode),
  requestedAt: Schema.NullOr(EpochMs),
  /** Null when the server could not read its run table. */
  activeRuns: Schema.NullOr(NonNegativeInt),
  /** Why `unavailable`: no launcher here would start the server again after it exits. */
  reason: Schema.NullOr(Schema.Literal("no-supervisor")),
});
export type UltraRestartState = typeof UltraRestartState.Type;

// ── Updates ─────────────────────────────────────────────────────────────

export const UltraUpdateBlockedReason = Schema.Literals(["compatibility-review", "failed", "hold"]);
export type UltraUpdateBlockedReason = typeof UltraUpdateBlockedReason.Type;

export const UltraUpdatesStatus = Schema.Struct({
  source: Schema.Literals(["supervisor", "none"]),
  /** Null when unknown or not controllable from here. */
  paused: Schema.NullOr(Schema.Boolean),
  currentRevision: Schema.NullOr(Revision),
  previousRevision: Schema.NullOr(Revision),
  rollbackCompatible: Schema.NullOr(Schema.Boolean),
  pendingRevision: Schema.NullOr(Revision),
  blockedReason: Schema.NullOr(UltraUpdateBlockedReason),
  lastCheckedAt: Schema.NullOr(EpochMs),
});
export type UltraUpdatesStatus = typeof UltraUpdatesStatus.Type;

// ── Supervisor wire protocol (independent of the backend) ──────────────

const ULTRA_MANAGEMENT_PROTOCOL_VERSION = 1 as const;
/** Same origin as the environment; the supervisor is mounted here by the host's HTTPS route. */
export const ULTRA_MANAGEMENT_PATH_PREFIX = "/.well-known/t3/management/v1" as const;
export const ULTRA_MANAGEMENT_PROOF_HEADER = "T3-Management-Proof" as const;
export const ULTRA_MANAGEMENT_PROOF_TYPE = "t3-management+jwt" as const;
/** Proof of key possession for enrollment; never sent over the network as a URL. */
export const ultraEnrollmentProofUrl = (environmentId: string) =>
  `https://management.t3.invalid/v1/enroll/${encodeURIComponent(environmentId)}`;
export const ULTRA_MANAGEMENT_PROOF_MAX_SKEW_SECONDS = 60;
export const ULTRA_MANAGEMENT_ENROLLMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const ULTRA_MANAGEMENT_MAX_ENROLLMENTS = 20;

export const UltraManagementCapability = Schema.Literals([
  "status",
  "restart",
  "updates",
  "rollback",
]);
export type UltraManagementCapability = typeof UltraManagementCapability.Type;

export const UltraBackendState = Schema.Literals([
  "running",
  "starting",
  "unresponsive",
  "stopped",
  "restarting",
]);
export type UltraBackendState = typeof UltraBackendState.Type;

export const UltraSupervisorStatus = Schema.Struct({
  protocolVersion: Schema.Literal(ULTRA_MANAGEMENT_PROTOCOL_VERSION),
  supervisorVersion: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  reportedAt: EpochMs,
  backend: Schema.Struct({
    state: UltraBackendState,
    pid: Schema.NullOr(NonNegativeInt),
    startedAt: Schema.NullOr(EpochMs),
    lastReadyAt: Schema.NullOr(EpochMs),
    lastProbeAt: Schema.NullOr(EpochMs),
    probeLatencyMs: Schema.NullOr(NonNegativeInt),
    consecutiveProbeFailures: NonNegativeInt,
  }),
  restart: Schema.Struct({
    status: Schema.Literals(["none", "waiting-for-idle", "restarting"]),
    mode: Schema.NullOr(UltraRestartMode),
    requestedAt: Schema.NullOr(EpochMs),
    requestId: Schema.NullOr(TrimmedNonEmptyString),
  }),
  updates: Schema.Struct({
    paused: Schema.Boolean,
    currentRevision: Schema.NullOr(Revision),
    previousRevision: Schema.NullOr(Revision),
    rollbackCompatible: Schema.Boolean,
    pendingRevision: Schema.NullOr(Revision),
    blockedReason: Schema.NullOr(UltraUpdateBlockedReason),
    lastCheckedAt: Schema.NullOr(EpochMs),
  }),
  recentEvents: Schema.Array(UltraDiagnosticEvent),
});
export type UltraSupervisorStatus = typeof UltraSupervisorStatus.Type;

export const UltraSupervisorRestartBody = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  mode: UltraRestartMode,
  confirmation: Schema.optionalKey(Schema.Literal(ULTRA_RESTART_NOW_CONFIRMATION)),
});
export type UltraSupervisorRestartBody = typeof UltraSupervisorRestartBody.Type;

export const UltraSupervisorCancelRestartBody = Schema.Struct({ requestId: TrimmedNonEmptyString });
export const UltraSupervisorUpdatesBody = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  paused: Schema.Boolean,
});
export const UltraSupervisorRollbackBody = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  targetRevision: Revision,
  confirmation: Schema.Literal(ULTRA_ROLLBACK_CONFIRMATION),
});

export const UltraSupervisorRestartResult = Schema.Struct({
  accepted: Schema.Boolean,
  status: UltraSupervisorStatus,
});
export type UltraSupervisorRestartResult = typeof UltraSupervisorRestartResult.Type;

export const UltraSupervisorErrorBody = Schema.Struct({
  error: Schema.Literals([
    "bad-request",
    "unauthorized",
    "forbidden",
    "conflict",
    "rate-limited",
    "starting",
  ]),
  reason: Schema.optionalKey(Schema.String),
});

// ── Enrollment ──────────────────────────────────────────────────────────

export const UltraManagementPublicJwk = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-256"),
  x: Schema.String.check(Schema.isNonEmpty()),
  y: Schema.String.check(Schema.isNonEmpty()),
});
export type UltraManagementPublicJwk = typeof UltraManagementPublicJwk.Type;

export const UltraManagementEnrollInput = Schema.Struct({
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  publicJwk: UltraManagementPublicJwk,
  /** DPoP-format proof over `ultraEnrollmentProofUrl(environmentId)` signed by `publicJwk`. */
  proof: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type UltraManagementEnrollInput = typeof UltraManagementEnrollInput.Type;

export const UltraManagementEnrollment = Schema.Struct({
  enrollmentId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  thumbprint: TrimmedNonEmptyString,
  sessionId: AuthSessionId,
  createdAt: EpochMs,
  expiresAt: EpochMs,
  /** Bound to the caller's session. */
  current: Schema.Boolean,
});
export type UltraManagementEnrollment = typeof UltraManagementEnrollment.Type;

export const UltraManagementEnrollmentList = Schema.Struct({
  enrollments: Schema.Array(UltraManagementEnrollment),
});
export type UltraManagementEnrollmentList = typeof UltraManagementEnrollmentList.Type;

export const UltraManagementRevokeInput = Schema.Struct({ enrollmentId: TrimmedNonEmptyString });
export const UltraManagementRevokeResult = Schema.Struct({ revoked: Schema.Boolean });

/** `<T3CODE_HOME>/userdata/management/enrollments.json`, written by the server, read by the supervisor. */
export const UltraManagementEnrollmentFile = Schema.Struct({
  version: Schema.Literal(1),
  environmentId: EnvironmentId,
  updatedAt: EpochMs,
  enrollments: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      thumbprint: TrimmedNonEmptyString,
      publicJwk: UltraManagementPublicJwk,
      label: TrimmedNonEmptyString,
      sessionId: AuthSessionId,
      createdAt: EpochMs,
      expiresAt: EpochMs,
      capabilities: Schema.Array(UltraManagementCapability),
    }),
  ),
});
export type UltraManagementEnrollmentFile = typeof UltraManagementEnrollmentFile.Type;

export const UltraManagementStatus = Schema.Struct({
  /**
   * A supervisor report about this process is under a minute old. When false, `lastReport` is
   * null and updates read as `source: "none"`.
   */
  supervised: Schema.Boolean,
  lastReport: Schema.NullOr(UltraSupervisorStatus),
  enrolledDevices: NonNegativeInt,
  callerEnrolled: Schema.Boolean,
});
export type UltraManagementStatus = typeof UltraManagementStatus.Type;

export class UltraManagementError extends Schema.TaggedError<UltraManagementError>()(
  "UltraManagementError",
  {
    reason: Schema.Literals(["invalid-proof", "replayed-proof", "limit-reached", "storage"]),
    message: Schema.String,
  },
) {}

// ── Dashboard ───────────────────────────────────────────────────────────

export const UltraDashboardSnapshot = Schema.Struct({
  environmentId: EnvironmentId,
  /** Server epoch ms when read; the heartbeat clients measure freshness and skew from. */
  readAt: EpochMs,
  server: Schema.Struct({
    version: Schema.String,
    startedAt: EpochMs,
    pid: NonNegativeInt,
    platform: Schema.String,
    arch: Schema.String,
    mode: Schema.String,
    /** Worst event-loop delay over the last half minute; null until sampled. */
    eventLoopLagMs: Schema.NullOr(Schema.Number),
  }),
  resources: HostResourcesSnapshot,
  /** Null where the host does not report swap. */
  swap: Schema.NullOr(Schema.Struct({ usedBytes: NonNegativeInt, totalBytes: NonNegativeInt })),
  pressure: HostPressure,
  autopilot: Schema.NullOr(
    Schema.Struct({
      mode: UltraAutopilotMode,
      running: NonNegativeInt,
      parked: NonNegativeInt,
      capacity: NonNegativeInt,
      constrained: Schema.Boolean,
      critical: Schema.Boolean,
    }),
  ),
  restart: UltraRestartState,
  management: UltraManagementStatus,
  updates: UltraUpdatesStatus,
});
export type UltraDashboardSnapshot = typeof UltraDashboardSnapshot.Type;

export const ULTRA_HOST_HISTORY_MAX_WINDOW_MS = 24 * 60 * 60 * 1000;

export const UltraHostResourceHistoryInput = Schema.Struct({
  windowMs: NonNegativeInt.check(Schema.isLessThanOrEqualTo(ULTRA_HOST_HISTORY_MAX_WINDOW_MS)),
  /** Only samples strictly after this server epoch ms. */
  sinceSampledAt: Schema.optionalKey(EpochMs),
});
export type UltraHostResourceHistoryInput = typeof UltraHostResourceHistoryInput.Type;

export const UltraHostResourceSample = Schema.Struct({
  sampledAt: EpochMs,
  cpuUtilization: Schema.NullOr(Schema.Number),
  memoryUsedBytes: NonNegativeInt,
  memoryTotalBytes: NonNegativeInt,
  swapUsedBytes: Schema.NullOr(NonNegativeInt),
  swapTotalBytes: Schema.NullOr(NonNegativeInt),
  diskUsedBytes: Schema.NullOr(NonNegativeInt),
  diskTotalBytes: Schema.NullOr(NonNegativeInt),
  eventLoopLagMs: Schema.NullOr(Schema.Number),
  autopilotRunning: Schema.NullOr(NonNegativeInt),
  autopilotParked: Schema.NullOr(NonNegativeInt),
});
export type UltraHostResourceSample = typeof UltraHostResourceSample.Type;

export const UltraHostResourceHistory = Schema.Struct({
  readAt: EpochMs,
  sampleIntervalMs: NonNegativeInt,
  retentionMs: NonNegativeInt,
  samples: Schema.Array(UltraHostResourceSample),
  /** True when `samples` holds only those after `sinceSampledAt`. */
  incremental: Schema.Boolean,
});
export type UltraHostResourceHistory = typeof UltraHostResourceHistory.Type;

export const UltraDiagnosticsExport = Schema.Struct({
  generatedAt: EpochMs,
  server: Schema.Struct({
    version: Schema.String,
    startedAt: EpochMs,
    platform: Schema.String,
    arch: Schema.String,
    mode: Schema.String,
  }),
  recentErrors: Schema.Array(UltraDiagnosticEvent),
  restarts: Schema.Array(UltraDiagnosticEvent),
  /** From the supervisor's report; empty when unsupervised. */
  supervisorEvents: Schema.Array(UltraDiagnosticEvent),
  updates: UltraUpdatesStatus,
  resources: Schema.Array(UltraHostResourceSample),
  redactions: NonNegativeInt,
});
export type UltraDiagnosticsExport = typeof UltraDiagnosticsExport.Type;
