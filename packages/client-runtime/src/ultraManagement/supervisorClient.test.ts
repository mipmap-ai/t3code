import { describe, expect, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";

import type { DpopProofKey } from "../relay/dpopProof.ts";
import {
  type UltraSupervisorTarget,
  ULTRA_SUPERVISOR_MAX_RESPONSE_BYTES,
  supervisorRestart,
  supervisorStatus,
  ultraSupervisorUrl,
} from "./supervisorClient.ts";

const environmentId = "env-a";

const status = (env = environmentId) => ({
  protocolVersion: 1,
  supervisorVersion: "1.0.0",
  environmentId: env,
  reportedAt: 1,
  backend: {
    state: "running",
    pid: 1,
    startedAt: null,
    lastReadyAt: null,
    lastProbeAt: null,
    probeLatencyMs: null,
    consecutiveProbeFailures: 0,
  },
  restart: { status: "none", mode: null, requestedAt: null, requestId: null },
  updates: {
    paused: false,
    currentRevision: null,
    previousRevision: null,
    rollbackCompatible: false,
    pendingRevision: null,
    blockedReason: null,
    lastCheckedAt: null,
  },
  recentEvents: [],
});

const key: DpopProofKey = {
  publicJwk: { kty: "EC", crv: "P-256", x: "x", y: "y" },
  sign: () => Effect.succeed(new Uint8Array(64)),
};

const run = <A, E, R extends Digest.Digest | SecureRandom.SecureRandom | HttpClient.HttpClient>(
  effect: (target: UltraSupervisorTarget) => Effect.Effect<A, E, R>,
  respond: () => Response,
  httpBaseUrl = "https://host.example.ts.net",
) => {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return Promise.resolve(respond());
  }) as typeof globalThis.fetch;
  const layer = Layer.mergeAll(
    FetchHttpClient.layer,
    Layer.succeed(FetchHttpClient.Fetch, fetch),
    Digest.layerWebCrypto,
    SecureRandom.layerWebCrypto,
  );
  return effect({ httpBaseUrl, environmentId, key }).pipe(
    Effect.provide(layer),
    Effect.result,
    Effect.map((result) => ({ result, calls })),
  );
};

const json = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });

describe("ultraSupervisorUrl", () => {
  it("uses the same origin over HTTPS and the supervisor port only for the default loopback", () => {
    const at = (base: string) => ultraSupervisorUrl(base, "/status")?.toString() ?? null;
    expect(at("https://host.example.ts.net/")).toBe(
      "https://host.example.ts.net/.well-known/t3/management/v1/status",
    );
    expect(at("https://host.example.ts.net:3773")).toBe(
      "https://host.example.ts.net:3773/.well-known/t3/management/v1/status",
    );
    expect(at("http://127.0.0.1:3773")).toBe(
      "http://127.0.0.1:3775/.well-known/t3/management/v1/status",
    );
    expect(at("http://127.0.0.1:41234")).toBe(
      "http://127.0.0.1:41234/.well-known/t3/management/v1/status",
    );
    expect(at("http://localhost:3773")).toBe(
      "http://localhost:3773/.well-known/t3/management/v1/status",
    );
    expect(at("http://192.168.1.20:3773")).toBeNull();
    expect(at("http://host.example.ts.net")).toBeNull();
    expect(at("ws://127.0.0.1:3773")).toBeNull();
  });
});

describe("supervisor calls", () => {
  it.effect("omit credentials and refuse redirects at the fetch boundary", () =>
    Effect.gen(function* () {
      const { result, calls } = yield* run(supervisorStatus, () => json(status()));
      expect(result._tag).toBe("Success");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.init).toMatchObject({ credentials: "omit", redirect: "error" });
    }),
  );

  it.effect("refuses plain HTTP to a non-loopback host without sending anything", () =>
    Effect.gen(function* () {
      const { result, calls } = yield* run(
        supervisorStatus,
        () => json(status()),
        "http://192.168.1.20:3773",
      );
      expect(calls).toHaveLength(0);
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "not-configured" } });
    }),
  );

  it.effect("rejects a status or restart result for another environment", () =>
    Effect.gen(function* () {
      const other = yield* run(supervisorStatus, () => json(status("env-b")));
      expect(other.result).toMatchObject({
        _tag: "Failure",
        failure: { reason: "bad-response", detail: "environment-mismatch" },
      });
      const restart = yield* run(
        (target) => supervisorRestart(target, "when-idle"),
        () => json({ accepted: true, status: status("env-b") }),
      );
      expect(restart.result).toMatchObject({
        _tag: "Failure",
        failure: { reason: "bad-response" },
      });
      const ok = yield* run(
        (target) => supervisorRestart(target, "when-idle"),
        () => json({ accepted: true, status: status() }),
      );
      expect(ok.result._tag).toBe("Success");
    }),
  );

  it.effect("stops reading an oversized body", () =>
    Effect.gen(function* () {
      const big = { ...status(), padding: "x".repeat(ULTRA_SUPERVISOR_MAX_RESPONSE_BYTES) };
      const { result } = yield* run(supervisorStatus, () => json(big));
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "bad-response" } });
    }),
  );
});
