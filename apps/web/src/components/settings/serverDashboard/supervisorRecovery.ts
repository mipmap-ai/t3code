import {
  createUltraEnrollmentProof,
  supervisorCancelRestart,
  supervisorRestart,
  supervisorRollback,
  supervisorSetUpdatesPaused,
  supervisorStatus,
  UltraSupervisorError,
  type UltraSupervisorTarget,
} from "@t3tools/client-runtime/ultra-management";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UltraManagementEnrollInput } from "@t3tools/contracts/ultraServerDashboard";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as Dpop from "~/cloud/dpop";
import { readPreparedConnection } from "~/state/session";
import type { SupervisorFailureReason } from "./serverDashboard.logic";

/** Never the relay key: a recovery key is per host and only proves this device to its supervisor. */
const managementKeyId = (environmentId: EnvironmentId) =>
  `ultra-management-proof-key:${environmentId}`;

const layer = Layer.mergeAll(
  Dpop.layer,
  FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { credentials: "omit" })),
  ),
);

/**
 * The supervisor sits behind the host's own HTTPS route. Relay and SSH connections tunnel
 * through the server itself, so they cannot reach it while the server hangs.
 */
function supervisorBaseUrl(environmentId: EnvironmentId): string | null {
  const prepared = readPreparedConnection(environmentId);
  if (prepared === null) return null;
  const tag = prepared.target._tag;
  return tag === "PrimaryConnectionTarget" || tag === "BearerConnectionTarget"
    ? prepared.httpBaseUrl
    : null;
}

export function canReachSupervisor(environmentId: EnvironmentId): boolean {
  return supervisorBaseUrl(environmentId) !== null;
}

const withTarget = <A, E, R>(
  environmentId: EnvironmentId,
  action: (target: UltraSupervisorTarget) => Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(Dpop.loadOrCreateNamedProofKey(managementKeyId(environmentId)), (key) =>
    action({ httpBaseUrl: supervisorBaseUrl(environmentId), environmentId, key }),
  );

const isSupervisorError = Schema.is(UltraSupervisorError);

export type SupervisorOutcome<A> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly reason: SupervisorFailureReason };

/** Key and proof failures stay on this device; only supervisor replies carry a reason. */
async function run<A, E extends { readonly _tag: string }>(
  effect: Effect.Effect<A, E, never>,
): Promise<SupervisorOutcome<A>> {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return { ok: true, value: exit.value };
  const error = Cause.squash(exit.cause);
  return {
    ok: false,
    reason: isSupervisorError(error) ? error.reason : "key",
  };
}

export function enrollmentRequest(
  environmentId: EnvironmentId,
  label: string,
): Promise<SupervisorOutcome<UltraManagementEnrollInput>> {
  return run(
    Effect.gen(function* () {
      const key = yield* Dpop.loadOrCreateNamedProofKey(managementKeyId(environmentId));
      const proof = yield* createUltraEnrollmentProof({ key, environmentId });
      return { label, publicJwk: key.publicJwk, proof };
    }).pipe(Effect.provide(layer)),
  );
}

export const supervisor = {
  status: (environmentId: EnvironmentId) =>
    run(withTarget(environmentId, supervisorStatus).pipe(Effect.provide(layer))),
  restart: (environmentId: EnvironmentId, mode: "when-idle" | "now") =>
    run(
      withTarget(environmentId, (target) => supervisorRestart(target, mode)).pipe(
        Effect.provide(layer),
      ),
    ),
  cancelRestart: (environmentId: EnvironmentId) =>
    run(withTarget(environmentId, supervisorCancelRestart).pipe(Effect.provide(layer))),
  setUpdatesPaused: (environmentId: EnvironmentId, paused: boolean) =>
    run(
      withTarget(environmentId, (target) => supervisorSetUpdatesPaused(target, paused)).pipe(
        Effect.provide(layer),
      ),
    ),
  rollback: (environmentId: EnvironmentId, targetRevision: string) =>
    run(
      withTarget(environmentId, (target) => supervisorRollback(target, targetRevision)).pipe(
        Effect.provide(layer),
      ),
    ),
};
