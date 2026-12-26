import {
  supervisorCancelRestart,
  supervisorRestart,
  supervisorRollback,
  supervisorSetUpdatesPaused,
  supervisorStatus,
  UltraSupervisorError,
  type UltraSupervisorErrorReason,
  type UltraSupervisorTarget,
} from "@t3tools/client-runtime/ultra-management";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UltraSupervisorStatus } from "@t3tools/contracts/ultraServerDashboard";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import { useEffect, useRef, useState } from "react";

import { layer as cryptoLayer, loadOrCreateNamedProofKey } from "../../cloud/dpop";

const SUPERVISOR_POLL_MS = 15_000;

/** Secure-storage keys allow only letters, digits, `.`, `-` and `_`. */
export function managementKeyStorageKey(environmentId: string): string {
  return `t3code.ultra.management-proof-key.${environmentId.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}

export const loadManagementProofKey = (environmentId: EnvironmentId) =>
  loadOrCreateNamedProofKey(managementKeyStorageKey(environmentId));

type Outcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly reason: UltraSupervisorErrorReason };

type SupervisorServices = HttpClient.HttpClient | SecureRandom.SecureRandom | Digest.Digest;
type SupervisorCall<A> = (
  target: UltraSupervisorTarget,
) => Effect.Effect<A, UltraSupervisorError, SupervisorServices>;

const supervisorLayer = Layer.mergeAll(FetchHttpClient.layer, cryptoLayer);

async function callSupervisor<A>(
  environmentId: EnvironmentId,
  httpBaseUrl: string,
  call: SupervisorCall<A>,
): Promise<Outcome<A>> {
  const exit = await Effect.runPromiseExit(
    loadManagementProofKey(environmentId).pipe(
      Effect.mapError((cause) => new UltraSupervisorError({ reason: "unauthorized", cause })),
      Effect.flatMap((key) => call({ httpBaseUrl, environmentId, key })),
      Effect.provide(supervisorLayer),
    ),
  );
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
  const failure = Exit.findErrorOption(exit);
  return { ok: false, reason: failure._tag === "Some" ? failure.value.reason : "bad-response" };
}

type RecoveryReading = {
  readonly key: string;
  readonly status: UltraSupervisorStatus | null;
  readonly failure: UltraSupervisorErrorReason | null;
};

/** The supervisor won't change its answer to these until enrollment or the route changes. */
const TERMINAL_FAILURES: ReadonlySet<UltraSupervisorErrorReason> = new Set([
  "unauthorized",
  "forbidden",
  "not-configured",
]);

const readingFrom = (key: string, result: Outcome<UltraSupervisorStatus>): RecoveryReading =>
  result.ok
    ? { key, status: result.value, failure: null }
    : { key, status: null, failure: result.reason };

/**
 * The host's independent recovery service, reached over plain HTTPS so it answers while the
 * server is hung. Polls only while `active`: the Server page is on screen and recovery applies.
 */
export function useServerRecovery(input: {
  readonly environmentId: EnvironmentId;
  readonly baseUrl: string | null;
  readonly active: boolean;
  /** Enrolling or revoking changes what the supervisor will accept, so it starts a fresh read. */
  readonly enrolled: boolean | null;
}) {
  const { environmentId, baseUrl, active, enrolled } = input;
  const key = active && baseUrl !== null ? `${environmentId}|${baseUrl}|${String(enrolled)}` : null;
  const [reading, setReading] = useState<RecoveryReading | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const keyRef = useRef<string | null>(null);
  // A reading belongs to one host, URL and enrollment; it never outlives them or the page.
  const current = reading !== null && reading.key === key ? reading : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls an external HTTP service only while the page is visible
  useEffect(() => {
    keyRef.current = key;
    if (key === null || baseUrl === null) return;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const poll = async () => {
      const result = await callSupervisor(environmentId, baseUrl, supervisorStatus);
      if (cancelled) return;
      setReading(readingFrom(key, result));
      if (!result.ok && TERMINAL_FAILURES.has(result.reason)) clearInterval(timer);
    };
    void poll();
    timer = setInterval(() => void poll(), SUPERVISOR_POLL_MS);
    return () => {
      cancelled = true;
      keyRef.current = null;
      clearInterval(timer);
    };
  }, [key, baseUrl, environmentId]);

  const run = async <A>(label: string, call: SupervisorCall<A>) => {
    if (key === null || baseUrl === null || pendingRef.current) return false;
    pendingRef.current = true;
    setPending(label);
    const result = await callSupervisor(environmentId, baseUrl, call);
    const refreshed = result.ok
      ? await callSupervisor(environmentId, baseUrl, supervisorStatus)
      : null;
    if (keyRef.current === key) {
      setReading((previous) => {
        if (refreshed !== null) return readingFrom(key, refreshed);
        if (result.ok) return previous;
        if (TERMINAL_FAILURES.has(result.reason)) return readingFrom(key, result);
        // A refused action (busy, rate limited) leaves the last good reading in place.
        return {
          key,
          status: previous?.key === key ? previous.status : null,
          failure: result.reason,
        };
      });
    }
    pendingRef.current = false;
    setPending(null);
    return result.ok;
  };

  return {
    status: current?.status ?? null,
    failure: current?.failure ?? null,
    pending,
    restart: (mode: "when-idle" | "now") =>
      run(`restart-${mode}`, (target) => supervisorRestart(target, mode)),
    cancelRestart: () => run("cancel", supervisorCancelRestart),
    setUpdatesPaused: (paused: boolean) =>
      run(paused ? "pause" : "resume", (target) => supervisorSetUpdatesPaused(target, paused)),
    rollback: (targetRevision: string) =>
      run("rollback", (target) => supervisorRollback(target, targetRevision)),
  };
}
