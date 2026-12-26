import {
  MODEL_ROUTING_DIRECT_DEFAULT_POOL,
  MODEL_ROUTING_ECPA_DEFAULT_POOL,
  ModelRoutingRoutesFile,
  type ModelRoutingAttestation,
  type ModelRoutingRoute,
  type ModelRoutingRouteAttestationEntry,
  type ModelRoutingRouteId,
} from "@t3tools/contracts/modelRouting";
import type { ModelQuota } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CanonicalCatalog } from "./canonicalCatalog.ts";

export const ROUTES_FILE_NAME = "routes.json";

/** A provider route this server can send a turn to, before attestation is decided. */
export interface RouteCandidate {
  readonly environmentId: string;
  readonly providerInstanceId: string;
  readonly driverKind: string;
  readonly model: string;
  /** Absent for a direct route; ECPA routes default to `ecpa-default` or their endpoint name. */
  readonly accountPoolId?: string;
  /** A custom `baseUrl` means a proxy sits between T3 and the official endpoint. */
  readonly baseUrl?: string | null;
  /** ECPA selects accounts internally, so the route is one opaque pool. */
  readonly ecpa?: { readonly endpointName?: string };
  readonly reportsRequestEvidence: boolean;
  readonly optionsModified?: boolean;
  /** What the server itself knows about the account this route spends, if anything. */
  readonly quota?: ModelQuota;
}

export function resolveAccountPoolId(candidate: RouteCandidate): string {
  if (candidate.accountPoolId !== undefined) return candidate.accountPoolId;
  if (candidate.ecpa !== undefined) {
    return candidate.ecpa.endpointName ?? MODEL_ROUTING_ECPA_DEFAULT_POOL;
  }
  return MODEL_ROUTING_DIRECT_DEFAULT_POOL;
}

export function routeIdOf(candidate: RouteCandidate): ModelRoutingRouteId {
  return {
    environmentId: candidate.environmentId,
    providerInstanceId: candidate.providerInstanceId,
    model: candidate.model,
    accountPoolId: resolveAccountPoolId(candidate),
  };
}

export function routeKey(route: ModelRoutingRouteId): string {
  return [route.environmentId, route.providerInstanceId, route.model, route.accountPoolId].join(
    "\0",
  );
}

function entryMatches(entry: ModelRoutingRouteAttestationEntry, route: ModelRoutingRouteId) {
  return (
    entry.providerInstanceId === route.providerInstanceId &&
    (entry.environmentId === undefined || entry.environmentId === route.environmentId) &&
    (entry.model === undefined || entry.model === route.model) &&
    (entry.accountPoolId === undefined || entry.accountPoolId === route.accountPoolId)
  );
}

const fullyAttested = (entry: ModelRoutingRouteAttestationEntry) =>
  entry.attestedNoCrossFamilyFallback &&
  entry.attestedNoSameFamilyDowngrade &&
  entry.attestedOptionsPassthrough;

/**
 * Fail closed: a direct official endpoint that reports per-request evidence with unmodified options
 * is attested; a custom `baseUrl` or ECPA route is unattested unless `routes.json` attests all
 * three guarantees. A matching entry that withholds any guarantee unattests even a direct route.
 */
export function resolveRouteAttestation(
  candidate: RouteCandidate,
  routesFile: ModelRoutingRoutesFile,
): ModelRoutingAttestation {
  const route = routeIdOf(candidate);
  const entry = routesFile.routes.find((candidateEntry) => entryMatches(candidateEntry, route));
  if (entry !== undefined) {
    return fullyAttested(entry) ? "attested" : "unattested";
  }
  const direct =
    candidate.ecpa === undefined &&
    (candidate.baseUrl === undefined || candidate.baseUrl === null || candidate.baseUrl === "");
  return direct && candidate.reportsRequestEvidence && candidate.optionsModified !== true
    ? "attested"
    : "unattested";
}

export function buildRouteInventory(
  candidates: ReadonlyArray<RouteCandidate>,
  routesFile: ModelRoutingRoutesFile,
  catalog: CanonicalCatalog,
): ReadonlyArray<ModelRoutingRoute> {
  const seen = new Set<string>();
  const routes: Array<ModelRoutingRoute> = [];
  for (const candidate of candidates) {
    const id = routeIdOf(candidate);
    const key = routeKey(id);
    if (seen.has(key)) continue;
    seen.add(key);
    const resolved = catalog.resolveProviderModel(candidate.driverKind, candidate.model);
    routes.push({
      ...id,
      driverKind: candidate.driverKind,
      canonicalModel: resolved.canonicalModel,
      family: resolved.family,
      attestation: resolveRouteAttestation(candidate, routesFile),
      access: resolved.mapped ? [...resolved.harnessCapabilities.access] : [],
      structuredOutput: resolved.mapped ? resolved.harnessCapabilities.structuredOutput : false,
    });
  }
  return routes;
}

const EMPTY_ROUTES_FILE: ModelRoutingRoutesFile = { routes: [] };

const decodeRoutesFile = Schema.decodeUnknownOption(Schema.fromJsonString(ModelRoutingRoutesFile));

/** A missing or invalid `routes.json` attests nothing, so every proxied route stays unattested. */
export const loadRoutesFile = Effect.fn("modelRouting.loadRoutesFile")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(filePath).pipe(Effect.option);
  if (Option.isNone(text)) return EMPTY_ROUTES_FILE;
  return Option.getOrElse(decodeRoutesFile(text.value), () => EMPTY_ROUTES_FILE);
});

const encodeRoutesFile = Schema.encodeSync(Schema.fromJsonString(ModelRoutingRoutesFile));

export const saveRoutesFile = Effect.fn("modelRouting.saveRoutesFile")(function* (
  filePath: string,
  routesFile: ModelRoutingRoutesFile,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(filePath, `${encodeRoutesFile(routesFile)}\n`);
});
