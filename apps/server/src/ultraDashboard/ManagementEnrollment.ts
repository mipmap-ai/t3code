import type { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ULTRA_MANAGEMENT_ENROLLMENT_TTL_MS,
  ULTRA_MANAGEMENT_MAX_ENROLLMENTS,
  ULTRA_MANAGEMENT_PROOF_MAX_SKEW_SECONDS,
  UltraManagementEnrollmentFile,
  UltraManagementError,
  type UltraManagementCapability,
  type UltraManagementEnrollInput,
  type UltraManagementEnrollment,
  type UltraSupervisorStatus,
  ultraEnrollmentProofUrl,
} from "@t3tools/contracts/ultraServerDashboard";
import { computeDpopJwkThumbprint, verifyDpopProof } from "@t3tools/shared/dpop";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Schema from "effect/Schema";

type Entry = UltraManagementEnrollmentFile["enrollments"][number];

const CAPABILITIES: ReadonlyArray<UltraManagementCapability> = [
  "status",
  "restart",
  "updates",
  "rollback",
];
const decodeFile = Schema.decodeUnknownEffect(Schema.fromJsonString(UltraManagementEnrollmentFile));
const encodeFile = Schema.encodeEffect(Schema.fromJsonString(UltraManagementEnrollmentFile));

const SUPERVISOR_FRESH_MS = 60_000;
const SUPERVISOR_FUTURE_SKEW_MS = 5_000;

/**
 * A supervisor report counts only while recent, not dated ahead of this clock, and about this very
 * process; anything else could advertise updates or health for a host that no longer matches.
 */
export function isTrustedSupervisorReport(
  status: Pick<UltraSupervisorStatus, "environmentId" | "reportedAt" | "backend">,
  expected: { readonly environmentId: string; readonly pid: number; readonly now: number },
): boolean {
  const age = expected.now - status.reportedAt;
  return (
    status.environmentId === expected.environmentId &&
    status.backend.pid === expected.pid &&
    age < SUPERVISOR_FRESH_MS &&
    age >= -SUPERVISOR_FUTURE_SKEW_MS
  );
}

export const enrollmentPaths = (stateDir: string) => {
  const dir = `${stateDir}/management`;
  return {
    dir,
    enrollments: `${dir}/enrollments.json`,
    supervisorStatus: `${dir}/supervisor-status.json`,
  };
};

/** Keeps enrollments whose session is still active and that have not expired. */
export function prune(
  entries: ReadonlyArray<Entry>,
  activeSessions: ReadonlySet<string> | null,
  now: number,
): Array<Entry> {
  return entries.filter(
    (entry) =>
      entry.expiresAt > now && (activeSessions === null || activeSessions.has(entry.sessionId)),
  );
}

export function toPublic(entry: Entry, currentSessionId: string): UltraManagementEnrollment {
  return {
    enrollmentId: entry.id,
    label: entry.label,
    thumbprint: entry.thumbprint,
    sessionId: entry.sessionId,
    createdAt: entry.createdAt,
    expiresAt: entry.expiresAt,
    current: entry.sessionId === currentSessionId,
  };
}

/**
 * Verifies the caller holds the private key it enrolls. The proof is DPoP-shaped and bound to this
 * environment, so a proof for another host or a relay request cannot be replayed here.
 */
export function verifyEnrollmentProof(input: {
  readonly enroll: UltraManagementEnrollInput;
  readonly environmentId: EnvironmentId;
  readonly nowMs: number;
  readonly seen: Map<string, number>;
}): { readonly thumbprint: string } | UltraManagementError {
  const thumbprint = computeDpopJwkThumbprint(input.enroll.publicJwk);
  const result = verifyDpopProof({
    proof: input.enroll.proof,
    method: "POST",
    url: ultraEnrollmentProofUrl(input.environmentId),
    nowEpochSeconds: Math.floor(input.nowMs / 1000),
    expectedThumbprint: thumbprint,
    maxAgeSeconds: ULTRA_MANAGEMENT_PROOF_MAX_SKEW_SECONDS,
  });
  if (!result.ok) {
    return new UltraManagementError({ reason: "invalid-proof", message: result.reason });
  }
  for (const [jti, until] of input.seen) if (until <= input.nowMs) input.seen.delete(jti);
  if (input.seen.has(result.jti)) {
    return new UltraManagementError({ reason: "replayed-proof", message: "Proof already used." });
  }
  input.seen.set(result.jti, input.nowMs + 2 * ULTRA_MANAGEMENT_PROOF_MAX_SKEW_SECONDS * 1000);
  return { thumbprint };
}

export function addEnrollment(input: {
  readonly entries: ReadonlyArray<Entry>;
  readonly enroll: UltraManagementEnrollInput;
  readonly thumbprint: string;
  readonly sessionId: AuthSessionId;
  readonly nowMs: number;
  readonly id: string;
}): Array<Entry> | UltraManagementError {
  // Re-enrolling the same key refreshes it instead of adding a second row.
  const others = input.entries.filter((entry) => entry.thumbprint !== input.thumbprint);
  if (others.length >= ULTRA_MANAGEMENT_MAX_ENROLLMENTS) {
    return new UltraManagementError({
      reason: "limit-reached",
      message: `At most ${ULTRA_MANAGEMENT_MAX_ENROLLMENTS} devices can manage this host.`,
    });
  }
  return [
    ...others,
    {
      id: input.id,
      thumbprint: input.thumbprint,
      publicJwk: input.enroll.publicJwk,
      label: input.enroll.label,
      sessionId: input.sessionId,
      createdAt: input.nowMs,
      expiresAt: input.nowMs + ULTRA_MANAGEMENT_ENROLLMENT_TTL_MS,
      capabilities: CAPABILITIES,
    },
  ];
}

/** Missing or unreadable means no enrollments: the supervisor fails closed the same way. */
export const readEnrollmentFile = Effect.fn("ManagementEnrollment.read")(
  function* (path: string, environmentId: EnvironmentId) {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* decodeFile(yield* fs.readFileString(path));
    return file.environmentId === environmentId ? [...file.enrollments] : [];
  },
  Effect.orElseSucceed((): Array<Entry> => []),
);

export const writeEnrollmentFile = Effect.fn("ManagementEnrollment.write")(function* (input: {
  readonly dir: string;
  readonly path: string;
  readonly environmentId: EnvironmentId;
  readonly entries: ReadonlyArray<Entry>;
  readonly nowMs: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  yield* fs.makeDirectory(input.dir, { recursive: true, mode: 0o700 });
  yield* fs.chmod(input.dir, 0o700);
  const body = yield* encodeFile({
    version: 1,
    environmentId: input.environmentId,
    updatedAt: input.nowMs,
    enrollments: input.entries,
  });
  const temp = `${input.path}.${yield* random.uuidV4()}.tmp`;
  yield* fs.writeFileString(temp, body, { mode: 0o600, flag: "wx" });
  yield* fs
    .rename(temp, input.path)
    .pipe(Effect.ensuring(fs.remove(temp, { force: true }).pipe(Effect.ignore)));
});
