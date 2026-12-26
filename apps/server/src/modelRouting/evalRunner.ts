import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import {
  MODEL_ROUTING_UNKNOWN,
  type ModelRoutingDiscovery,
  type ModelRoutingDiscoveryModel,
  type ModelRoutingEvalDefinition,
  type ModelRoutingEvalReport,
  type ModelRoutingEvalsFile,
  type ModelRoutingOptionValue,
  type ModelRoutingOptions,
  type ModelRoutingRecord,
  type ModelRoutingRoute,
  type ModelRoutingRouteId,
  type ModelRoutingRunRecord,
  type ModelRoutingSnapshotItem,
  type ModelRoutingTurnFailure,
  type ModelRoutingUnevaluatedTarget,
  type Sha256Hex,
} from "@t3tools/contracts/modelRouting";

import type { CanonicalCatalog } from "./canonicalCatalog.ts";
import { compareCodeUnits } from "./canonicalJson.ts";
import { normalizeOptions } from "./options.ts";
import { routeKey } from "./routes.ts";
import { verifyTurn } from "./turnVerification.ts";

export interface EvalTarget {
  readonly driverKind: string;
  readonly providerModelId: string;
  readonly canonicalModel: string;
  readonly options: ModelRoutingOptions;
}

/** Evals only run on an attested route; anything else could not prove what it measured. */
export function selectAttestedRoute(
  routes: ReadonlyArray<ModelRoutingRoute>,
  target: EvalTarget,
): ModelRoutingRoute | undefined {
  return [...routes]
    .filter(
      (route) =>
        route.attestation === "attested" &&
        route.driverKind === target.driverKind &&
        route.model === target.providerModelId &&
        route.canonicalModel === target.canonicalModel &&
        route.family !== MODEL_ROUTING_UNKNOWN,
    )
    .sort((left, right) => compareCodeUnits(routeKey(left), routeKey(right)))[0];
}

export interface EvalGrant {
  readonly kind: "eval_target" | "eval_grader";
  readonly token: string;
  readonly evalId: string;
  readonly evalDigest: Sha256Hex;
  readonly route: ModelRoutingRouteId;
  readonly canonicalModel: string;
}

export interface EvalGrantRegistry {
  readonly issue: (input: {
    readonly evalId: string;
    readonly evalDigest: Sha256Hex;
    readonly route: ModelRoutingRouteId;
    readonly canonicalModel: string;
    readonly withGrader: boolean;
  }) => { readonly targetToken: string; readonly graderToken: string | null };
  readonly lookup: (token: string) => EvalGrant | undefined;
  readonly recordTargetRun: (token: string, run: ModelRoutingRunRecord) => boolean;
  readonly observedTargetRuns: (token: string) => ReadonlyArray<ModelRoutingRunRecord>;
  readonly revoke: (token: string) => void;
}

export function makeEvalGrantRegistry(newToken: () => string): EvalGrantRegistry {
  const grants = new Map<string, EvalGrant>();
  const runs = new Map<string, Array<ModelRoutingRunRecord>>();
  return {
    issue: ({ withGrader, ...rest }) => {
      const targetToken = newToken();
      grants.set(targetToken, { kind: "eval_target", token: targetToken, ...rest });
      runs.set(targetToken, []);
      let graderToken: string | null = null;
      if (withGrader) {
        graderToken = newToken();
        grants.set(graderToken, { kind: "eval_grader", token: graderToken, ...rest });
      }
      return { targetToken, graderToken };
    },
    lookup: (token) => grants.get(token),
    recordTargetRun: (token, run) => {
      const grant = grants.get(token);
      const list = runs.get(token);
      if (grant?.kind !== "eval_target" || list === undefined) return false;
      list.push(run);
      return true;
    },
    observedTargetRuns: (token) => [...(runs.get(token) ?? [])],
    revoke: (token) => {
      grants.delete(token);
      runs.delete(token);
    },
  };
}

export interface EvalGateInput {
  readonly evalDefinition: ModelRoutingEvalDefinition;
  readonly report: ModelRoutingEvalReport;
  readonly observedTargetRuns: ReadonlyArray<ModelRoutingRunRecord>;
  readonly pinnedEvalDigest: Sha256Hex;
  readonly currentEvalDigest: Sha256Hex;
  readonly target: EvalTarget & { readonly family: string; readonly harnessProfileVersion: string };
  readonly catalog: CanonicalCatalog;
}

export type EvalGateResult =
  | { readonly ok: true; readonly servedModelIds: ReadonlyArray<string> }
  | {
      readonly ok: false;
      readonly failures: ReadonlyArray<string>;
      readonly turnFailures: ReadonlyArray<ModelRoutingTurnFailure>;
    };

/** The server's own check before any record is written; a failure writes nothing. */
export function evaluateEvalGate(input: EvalGateInput): EvalGateResult {
  const { evalDefinition, report, observedTargetRuns, target, catalog } = input;
  const failures: Array<string> = [];
  const turnFailures: Array<ModelRoutingTurnFailure> = [];
  const served = new Set<string>();
  if (input.pinnedEvalDigest !== input.currentEvalDigest) {
    failures.push("The eval changed while it ran: its digest no longer matches the pinned one.");
  }
  if (observedTargetRuns.length < 1) failures.push("The server observed no target run.");
  if (report.sampleCount < 1 || report.sampleCount > observedTargetRuns.length) {
    failures.push(
      `sampleCount ${report.sampleCount} must be between 1 and ${observedTargetRuns.length} observed runs.`,
    );
  }
  const reported = new Set(report.runIds);
  const observed = new Set(observedTargetRuns.map((run) => run.runId));
  const sameSet =
    reported.size === report.runIds.length &&
    reported.size === observed.size &&
    [...reported].every((runId) => observed.has(runId));
  if (!sameSet) failures.push("The report's runIds do not match the observed target runs.");
  for (const run of observedTargetRuns) {
    if (run.effectiveAccess !== evalDefinition.harnessAccess) {
      failures.push(
        `Run ${run.runId} had ${run.effectiveAccess} access; the eval requires ${evalDefinition.harnessAccess}.`,
      );
    }
    if (evalDefinition.requiresStructuredOutput && !run.structuredOutput) {
      failures.push(`Run ${run.runId} did not use structured output.`);
    }
    const verified = verifyTurn({
      assigned: {
        canonicalModel: target.canonicalModel,
        family: target.family,
        harnessProfileVersion: target.harnessProfileVersion,
        options: target.options,
      },
      attestation: run.attestation,
      requestEvidence: run.requestEvidence,
      catalog,
    });
    if (verified.ok) {
      for (const id of verified.servedModelIds) served.add(id);
    } else {
      failures.push(`Run ${run.runId} failed turn verification.`);
      turnFailures.push(...verified.failures);
    }
  }
  return failures.length === 0
    ? { ok: true, servedModelIds: [...served].sort(compareCodeUnits) }
    : { ok: false, failures, turnFailures };
}

export interface OfferedModel {
  readonly driverKind: string;
  readonly providerModelId: string;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
}

export interface DiscoveryInput {
  readonly catalog: CanonicalCatalog;
  readonly offeredModels: ReadonlyArray<OfferedModel>;
  readonly servedRawModelIds: ReadonlyArray<string>;
  readonly evals: ModelRoutingEvalsFile | null;
  readonly records: ReadonlyArray<ModelRoutingRecord>;
  readonly harnessProfileVersionFor: (driverKind: string) => string;
}

function valueFitsDescriptor(
  descriptor: ProviderOptionDescriptor,
  value: unknown,
): value is ModelRoutingOptionValue {
  if (descriptor.type === "boolean") return typeof value === "boolean";
  return typeof value === "string" && descriptor.options.some((choice) => choice.id === value);
}

/** Keeps only default targets whose every key and value the model's option schema accepts. */
function filterOptionTargets(
  targets: ReadonlyArray<Readonly<Record<string, unknown>>>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ReadonlyArray<ModelRoutingOptions> {
  const filtered: Array<ModelRoutingOptions> = [];
  for (const target of targets) {
    const options: Record<string, ModelRoutingOptionValue> = {};
    let fits = true;
    for (const [key, value] of Object.entries(target)) {
      const descriptor = descriptors.find((entry) => entry.id === key);
      if (descriptor === undefined || !valueFitsDescriptor(descriptor, value)) {
        fits = false;
        break;
      }
      options[key] = value;
    }
    if (fits) filtered.push(normalizeOptions(descriptors, options).normalizedOptions);
  }
  return filtered;
}

export function computeDiscovery(input: DiscoveryInput): ModelRoutingDiscovery {
  const { catalog, offeredModels, records } = input;
  const uncatalogedModels: Array<ModelRoutingDiscoveryModel> = [];
  const unevaluatedModels: Array<ModelRoutingUnevaluatedTarget> = [];
  for (const offered of offeredModels) {
    const resolved = catalog.resolveProviderModel(offered.driverKind, offered.providerModelId);
    if (!resolved.mapped) {
      uncatalogedModels.push({
        driverKind: offered.driverKind,
        providerModelId: offered.providerModelId,
        canonicalModel: resolved.canonicalModel,
        family: resolved.family,
      });
      continue;
    }
    if (input.evals === null) continue;
    const targets = filterOptionTargets(
      input.evals.defaultOptionTargets,
      offered.optionDescriptors,
    );
    const effectiveTargets =
      targets.length > 0
        ? targets
        : [normalizeOptions(offered.optionDescriptors).normalizedOptions];
    const harness = input.harnessProfileVersionFor(offered.driverKind);
    for (const target of effectiveTargets) {
      const optionsHash = normalizeOptions(offered.optionDescriptors, target).optionsHash;
      const missingEvalIds = input.evals.evals
        .filter(
          (definition) =>
            !records.some(
              (record) =>
                record.driverKind === offered.driverKind &&
                record.harnessProfileVersion === harness &&
                record.canonicalModel === resolved.canonicalModel &&
                record.optionsHash === optionsHash &&
                record.evalId === definition.evalId &&
                record.evalVersion === definition.evalVersion,
            ),
        )
        .map((definition) => definition.evalId)
        .sort(compareCodeUnits);
      if (missingEvalIds.length > 0) {
        unevaluatedModels.push({
          driverKind: offered.driverKind,
          providerModelId: offered.providerModelId,
          canonicalModel: resolved.canonicalModel,
          family: resolved.family,
          options: target,
          optionsHash,
          missingEvalIds,
        });
      }
    }
  }
  const uncatalogedSnapshots: Array<ModelRoutingSnapshotItem> = [];
  const snapshotDrifts: Array<ModelRoutingSnapshotItem> = [];
  for (const rawModelId of [...new Set(input.servedRawModelIds)].sort(compareCodeUnits)) {
    const served = catalog.resolveServedModel(rawModelId);
    if (!served.mapped) {
      uncatalogedSnapshots.push({
        rawModelId,
        canonicalModel: served.canonicalModel,
        family: served.family,
      });
      continue;
    }
    const outcomes = records.filter(
      (record) => record.canonicalModel === served.canonicalModel && record.status !== "skipped",
    );
    if (
      outcomes.length > 0 &&
      !outcomes.some((record) => record.servedModelIds.includes(rawModelId))
    ) {
      snapshotDrifts.push({
        rawModelId,
        canonicalModel: served.canonicalModel,
        family: served.family,
      });
    }
  }
  return { uncatalogedModels, unevaluatedModels, snapshotDrifts, uncatalogedSnapshots };
}
