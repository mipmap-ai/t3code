// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync or sign.
import * as NodeCrypto from "node:crypto";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ULTRA_MANAGEMENT_ENROLLMENT_TTL_MS,
  ULTRA_MANAGEMENT_MAX_ENROLLMENTS,
  type UltraManagementPublicJwk,
  ultraEnrollmentProofUrl,
} from "@t3tools/contracts/ultraServerDashboard";
import { describe, expect, it } from "@effect/vitest";

import {
  HostResourceRing,
  parseDarwinSwapUsage,
  parseLinuxMeminfoSwap,
} from "./HostResourceHistory.ts";
import {
  addEnrollment,
  isTrustedSupervisorReport,
  prune,
  verifyEnrollmentProof,
} from "./ManagementEnrollment.ts";
import { makeSanitizer } from "./sanitize.ts";

const environmentId = EnvironmentId.make("env-a");
const sessionId = AuthSessionId.make("session-a");
const now = 1_800_000_000_000;

const makeKey = () => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = publicKey.export({ format: "jwk" }) as UltraManagementPublicJwk;
  const sign = (claims: Record<string, unknown>, jwk = publicJwk) => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({ typ: "dpop+jwt", alg: "ES256", jwk });
    const payload = encode(claims);
    const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
      key: privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64url");
    return `${header}.${payload}.${signature}`;
  };
  return {
    publicJwk: { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y },
    sign,
  };
};

const proofFor = (
  key: ReturnType<typeof makeKey>,
  overrides: Partial<{ url: string; iat: number; jti: string }> = {},
) =>
  key.sign({
    htm: "POST",
    htu: overrides.url ?? ultraEnrollmentProofUrl(environmentId),
    iat: overrides.iat ?? Math.floor(now / 1000),
    jti: overrides.jti ?? NodeCrypto.randomUUID(),
  });

describe("verifyEnrollmentProof", () => {
  it("accepts a fresh proof from the enrolled key, once", () => {
    const key = makeKey();
    const seen = new Map<string, number>();
    const enroll = {
      label: "Phone",
      publicJwk: key.publicJwk,
      proof: proofFor(key, { jti: "one" }),
    };
    const first = verifyEnrollmentProof({ enroll, environmentId, nowMs: now, seen });
    expect("thumbprint" in first).toBe(true);
    const replay = verifyEnrollmentProof({ enroll, environmentId, nowMs: now, seen });
    expect(replay).toMatchObject({ _tag: "UltraManagementError", reason: "replayed-proof" });
  });

  it("rejects a proof for another environment, a stale proof, and another key's proof", () => {
    const key = makeKey();
    const other = makeKey();
    const check = (proof: string, publicJwk = key.publicJwk) =>
      verifyEnrollmentProof({
        enroll: { label: "Phone", publicJwk, proof },
        environmentId,
        nowMs: now,
        seen: new Map(),
      });
    expect(check(proofFor(key, { url: ultraEnrollmentProofUrl("env-b") }))).toMatchObject({
      reason: "invalid-proof",
    });
    expect(check(proofFor(key, { iat: Math.floor(now / 1000) - 120 }))).toMatchObject({
      reason: "invalid-proof",
    });
    // Signed by `other` but claiming `key`: possession is not proven.
    expect(check(proofFor(other), key.publicJwk)).toMatchObject({ reason: "invalid-proof" });
  });
});

describe("enrollment rows", () => {
  const entry = (
    id: string,
    overrides: Partial<{ sessionId: string; expiresAt: number }> = {},
  ) => ({
    id,
    thumbprint: `thumb-${id}`,
    publicJwk: makeKey().publicJwk,
    label: id,
    sessionId: AuthSessionId.make(overrides.sessionId ?? "session-a"),
    createdAt: now,
    expiresAt: overrides.expiresAt ?? now + 1000,
    capabilities: ["status" as const],
  });

  it("drops expired rows and rows whose session was revoked", () => {
    const rows = [
      entry("keep"),
      entry("expired", { expiresAt: now }),
      entry("revoked", { sessionId: "gone" }),
    ];
    expect(prune(rows, new Set(["session-a"]), now).map((row) => row.id)).toEqual(["keep"]);
    // Unknown session state keeps rows rather than wiping recovery access.
    expect(prune(rows, null, now).map((row) => row.id)).toEqual(["keep", "revoked"]);
  });

  it("refreshes a re-enrolled key and caps the number of devices", () => {
    const key = makeKey();
    const enroll = { label: "Phone", publicJwk: key.publicJwk, proof: "unused" };
    const once = addEnrollment({
      entries: [],
      enroll,
      thumbprint: "t",
      sessionId,
      nowMs: now,
      id: "1",
    });
    const twice = addEnrollment({
      entries: once as never,
      enroll,
      thumbprint: "t",
      sessionId,
      nowMs: now + 5,
      id: "2",
    });
    expect(twice).toMatchObject([
      { id: "2", expiresAt: now + 5 + ULTRA_MANAGEMENT_ENROLLMENT_TTL_MS },
    ]);
    const full = Array.from({ length: ULTRA_MANAGEMENT_MAX_ENROLLMENTS }, (_, index) =>
      entry(`row-${index}`),
    );
    expect(
      addEnrollment({ entries: full, enroll, thumbprint: "new", sessionId, nowMs: now, id: "x" }),
    ).toMatchObject({ reason: "limit-reached" });
  });
});

describe("diagnostics sanitizer", () => {
  it("removes credentials, contact details, hosts and private paths", () => {
    const sanitizer = makeSanitizer({ homeDir: "/Users/someone", hostNames: ["studio-mac"] });
    const summary = sanitizer.text(
      "failed at /Users/someone/project with Bearer abc.def token=xyz for me@example.com on studio-mac via 100.64.1.2 and /Volumes/Data/x",
    );
    expect(summary).toBe(
      "failed at ~/project with [credential] [credential] for [email] on [host] via [ip] and [path]",
    );
    expect(sanitizer.redactions()).toBe(6);
  });
});

describe("host resource history", () => {
  const sample = (sampledAt: number) => ({
    sampledAt,
    cpuUtilization: 0.5,
    memoryUsedBytes: 1,
    memoryTotalBytes: 2,
    swapUsedBytes: null,
    swapTotalBytes: null,
    diskUsedBytes: null,
    diskTotalBytes: null,
    eventLoopLagMs: null,
    autopilotRunning: null,
    autopilotParked: null,
  });

  it("returns the window, or only newer samples for an incremental read", () => {
    const ring = new HostResourceRing();
    for (const at of [1000, 2000, 3000, 3000, 2500]) ring.push(sample(at));
    expect(ring.read({ windowMs: 1500 }, 3200).samples.map((s) => s.sampledAt)).toEqual([
      2000, 3000,
    ]);
    const incremental = ring.read({ windowMs: 5000, sinceSampledAt: 2000 }, 3200);
    expect(incremental).toMatchObject({ incremental: true });
    expect(incremental.samples.map((s) => s.sampledAt)).toEqual([3000]);
  });

  it("parses swap from macOS and Linux", () => {
    expect(
      parseDarwinSwapUsage("total = 2048.00M  used = 1024.00M  free = 1024.00M  (encrypted)"),
    ).toEqual({
      totalBytes: 2048 * 2 ** 20,
      usedBytes: 1024 * 2 ** 20,
    });
    expect(parseLinuxMeminfoSwap("SwapTotal:       4096 kB\nSwapFree:        1024 kB\n")).toEqual({
      totalBytes: 4096 * 1024,
      usedBytes: 3072 * 1024,
    });
    expect(parseDarwinSwapUsage("")).toBeNull();
  });
});

describe("isTrustedSupervisorReport", () => {
  const expected = { environmentId, pid: 4242, now };
  const report = (reportedAt: number, pid: number | null = 4242, env = environmentId) => ({
    environmentId: env,
    reportedAt,
    backend: {
      state: "running" as const,
      pid,
      startedAt: null,
      lastReadyAt: null,
      lastProbeAt: null,
      probeLatencyMs: null,
      consecutiveProbeFailures: 0,
    },
  });

  it("trusts only a recent report about this process on this environment", () => {
    expect(isTrustedSupervisorReport(report(now - 1000), expected)).toBe(true);
    expect(isTrustedSupervisorReport(report(now + 4000), expected)).toBe(true);
    expect(isTrustedSupervisorReport(report(now - 60_000), expected)).toBe(false);
    expect(isTrustedSupervisorReport(report(now + 6000), expected)).toBe(false);
    expect(isTrustedSupervisorReport(report(now, 9999), expected)).toBe(false);
    expect(isTrustedSupervisorReport(report(now, null), expected)).toBe(false);
    expect(
      isTrustedSupervisorReport(report(now, 4242, EnvironmentId.make("env-b")), expected),
    ).toBe(false);
  });
});
