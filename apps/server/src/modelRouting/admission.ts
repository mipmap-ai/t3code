import {
  MODEL_ROUTING_UNKNOWN,
  type ModelRoutingAccessMode,
  type ModelRoutingBan,
  type ModelRoutingEffectiveHealth,
  type ModelRoutingEvalGrant,
  type ModelRoutingOptions,
  type ModelRoutingPolicySnapshot,
  type ModelRoutingRoute,
} from "@t3tools/contracts/modelRouting";

import type { EvalGrant } from "./evalRunner.ts";
import { harnessProfileVersionFor } from "./harnessProfiles.ts";
import { normalizedOptionsHash } from "./options.ts";
import { routeKey } from "./routes.ts";
import { resolveEffectiveAccess } from "./turnVerification.ts";

/** The route a `t3_thread_launch` / `t3_thread_send` caller resolved before admission. */
export interface ResolvedRouteAdmission {
  readonly grant: ModelRoutingEvalGrant;
  readonly route: ModelRoutingRoute;
  readonly options: ModelRoutingOptions;
  readonly requestedAccess: ModelRoutingAccessMode;
  readonly requiresEvals: ReadonlyArray<string>;
  /** Audit only: recorded with the admission, never compared. */
  readonly policyDigest?: string;
}

export interface AdmissionContext {
  readonly health: ModelRoutingEffectiveHealth;
  readonly snapshot: ModelRoutingPolicySnapshot | null;
  readonly lookupGrant: (token: string) => EvalGrant | undefined;
}

export type AdmissionResult =
  | {
      readonly admitted: true;
      readonly effectiveAccess: ModelRoutingAccessMode;
      readonly grantKind: ModelRoutingEvalGrant["kind"];
      readonly auditPolicyDigest: string | null;
    }
  | { readonly admitted: false; readonly reasons: ReadonlyArray<string> };

function routeChecks(
  input: ResolvedRouteAdmission,
  context: AdmissionContext,
): { readonly reasons: Array<string>; readonly access: ModelRoutingAccessMode | null } {
  const reasons: Array<string> = [];
  if (input.route.family === MODEL_ROUTING_UNKNOWN) {
    reasons.push(`Route model ${input.route.model} is not in the catalog.`);
  }
  if (!context.health.usable) {
    reasons.push(
      `Route health is ${context.health.tier}${context.health.reason ? `: ${context.health.reason}` : ""}.`,
    );
  }
  const access = resolveEffectiveAccess(input.requestedAccess, input.route.access);
  if (access === null) {
    reasons.push(
      `The harness for ${input.route.driverKind} does not support ${input.requestedAccess}.`,
    );
  }
  return { reasons, access };
}

function evalGrantChecks(
  input: ResolvedRouteAdmission,
  token: string,
  kind: EvalGrant["kind"],
  context: AdmissionContext,
): Array<string> {
  const grant = context.lookupGrant(token);
  if (grant === undefined || grant.kind !== kind) return ["The eval grant token is not valid."];
  if (kind === "eval_target") {
    if (routeKey(grant.route) !== routeKey(input.route)) {
      return ["The eval grant is for a different route."];
    }
    if (grant.canonicalModel !== input.route.canonicalModel) {
      return ["The eval grant is for a different model."];
    }
    if (input.route.attestation !== "attested") return ["Eval targets need an attested route."];
  }
  return [];
}

export const findBan = (
  snapshot: ModelRoutingPolicySnapshot,
  driverKind: string | undefined,
  canonicalModel: string,
): ModelRoutingBan | undefined =>
  snapshot.overrides.bans.find(
    (ban) =>
      ban.canonicalModel === canonicalModel &&
      (ban.driverKind === undefined || ban.driverKind === driverKind),
  );

/** Tells an agent which ban stopped it, and that lifting one is not its own decision. */
export function describeBan({
  canonicalModel,
  driverKind,
  reason,
  since,
}: ModelRoutingBan): string {
  const [scope, scoped] =
    driverKind === undefined ? ["", ""] : [` on ${driverKind}`, ` and driverKind "${driverKind}"`];
  return `The user banned ${canonicalModel}${scope} on ${since.slice(0, 10)} (reason: "${reason}"), so agents cannot start work on it. Use another model. Lifting the ban is the user's call: Unban in Settings → Model Routing, or t3_model_routing_set_ban with banned:false${scoped} if they ask you to.`;
}

function productionChecks(
  input: ResolvedRouteAdmission,
  snapshot: ModelRoutingPolicySnapshot | null,
): Array<string> {
  if (snapshot === null) return ["No routing policy is available."];
  const { route } = input;
  const ban = findBan(snapshot, route.driverKind, route.canonicalModel);
  if (ban !== undefined) return [describeBan(ban)];
  const harness = harnessProfileVersionFor(route.driverKind);
  const optionsHash = normalizedOptionsHash(input.options);
  const records = Object.values(snapshot.records);
  const reasons: Array<string> = [];
  if (input.requiresEvals.length === 0) reasons.push("Production turns must name required evals.");
  for (const evalId of input.requiresEvals) {
    const definition = snapshot.evals.evals.find((entry) => entry.evalId === evalId);
    if (definition === undefined) {
      reasons.push(`Unknown eval ${evalId}.`);
      continue;
    }
    const passed = records.some(
      (record) =>
        record.status === "passed" &&
        record.driverKind === route.driverKind &&
        record.harnessProfileVersion === harness &&
        record.canonicalModel === route.canonicalModel &&
        record.optionsHash === optionsHash &&
        record.evalId === evalId &&
        record.evalVersion === definition.evalVersion,
    );
    if (!passed)
      reasons.push(`${route.canonicalModel} has not passed ${evalId} with these options.`);
  }
  return reasons;
}

/**
 * Route-level checks run for every grant; production qualification runs only on production grants,
 * since an eval grant exists to measure a model that has not qualified yet.
 */
export function admitResolvedRoute(
  input: ResolvedRouteAdmission,
  context: AdmissionContext,
): AdmissionResult {
  const { reasons, access } = routeChecks(input, context);
  switch (input.grant.kind) {
    case "production":
      reasons.push(...productionChecks(input, context.snapshot));
      break;
    case "eval_target":
    case "eval_grader":
      reasons.push(...evalGrantChecks(input, input.grant.token, input.grant.kind, context));
      break;
  }
  if (reasons.length > 0 || access === null) return { admitted: false, reasons };
  return {
    admitted: true,
    effectiveAccess: access,
    grantKind: input.grant.kind,
    auditPolicyDigest: input.policyDigest ?? null,
  };
}
