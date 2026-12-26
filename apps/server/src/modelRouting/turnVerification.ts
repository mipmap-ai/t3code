import type {
  ModelRoutingAccessMode,
  ModelRoutingAttestation,
  ModelRoutingOptions,
  ModelRoutingRequestEvidence,
  ModelRoutingTurnFailure,
} from "@t3tools/contracts/modelRouting";

import type { CanonicalCatalog } from "./canonicalCatalog.ts";
import { canonicalJson, compareCodeUnits } from "./canonicalJson.ts";
import { lookupHarnessProfile } from "./harnessProfiles.ts";

export interface AssignedTurn {
  readonly canonicalModel: string;
  readonly family: string;
  readonly harnessProfileVersion: string;
  readonly options: ModelRoutingOptions;
}

export interface TurnVerificationInput {
  readonly assigned: AssignedTurn;
  readonly attestation: ModelRoutingAttestation;
  readonly requestEvidence: ReadonlyArray<ModelRoutingRequestEvidence>;
  readonly catalog: CanonicalCatalog;
}

export type TurnVerificationResult =
  | { readonly ok: true; readonly servedModelIds: ReadonlyArray<string> }
  | { readonly ok: false; readonly failures: ReadonlyArray<ModelRoutingTurnFailure> };

const sameOptions = (left: ModelRoutingOptions, right: ModelRoutingOptions) =>
  canonicalJson(left) === canonicalJson(right);

function verifyOptions(
  evidence: ModelRoutingRequestEvidence,
  assigned: AssignedTurn,
  attestation: ModelRoutingAttestation,
): ModelRoutingTurnFailure | undefined {
  if (evidence.executedOptions !== undefined) {
    return sameOptions(evidence.executedOptions, assigned.options)
      ? undefined
      : {
          code: "options_mismatch",
          requestId: evidence.requestId,
          detail: "Executed options differ from the assigned options.",
        };
  }
  if (evidence.outboundOptions !== undefined) {
    if (!sameOptions(evidence.outboundOptions, assigned.options)) {
      return {
        code: "options_mismatch",
        requestId: evidence.requestId,
        detail: "Outbound options differ from the assigned options.",
      };
    }
    return attestation === "attested"
      ? undefined
      : {
          code: "options_unproven",
          requestId: evidence.requestId,
          detail: "Outbound options prove nothing on an unattested route.",
        };
  }
  return {
    code: "options_unproven",
    requestId: evidence.requestId,
    detail: "The request reported neither executed nor outbound options.",
  };
}

function verifyAuxiliary(
  evidence: ModelRoutingRequestEvidence,
  assigned: AssignedTurn,
  catalog: CanonicalCatalog,
): ModelRoutingTurnFailure | undefined {
  if (evidence.t3Sidecar === true) return undefined;
  const allowlist = lookupHarnessProfile(assigned.harnessProfileVersion)?.auxiliaryAllowlist ?? [];
  const raw = evidence.rawModelId;
  if (raw !== null) {
    const served = catalog.resolveServedModel(raw);
    const allowed =
      allowlist.includes(raw) || (served.mapped && allowlist.includes(served.canonicalModel));
    if (allowed && served.mapped && served.family === assigned.family) return undefined;
  }
  return {
    code: "auxiliary_not_allowed",
    requestId: evidence.requestId,
    detail: `Auxiliary request ${raw ?? "(no model)"} is neither a T3 sidecar nor allowlisted in ${assigned.family}.`,
  };
}

/** Proves every primary and subagent request ran the assigned model with the assigned options. */
export function verifyTurn(input: TurnVerificationInput): TurnVerificationResult {
  const { assigned, attestation, requestEvidence, catalog } = input;
  const failures: Array<ModelRoutingTurnFailure> = [];
  const served = new Set<string>();
  if (!requestEvidence.some((evidence) => evidence.role === "primary")) {
    failures.push({ code: "no_primary_request", detail: "The turn made no primary request." });
  }
  for (const evidence of requestEvidence) {
    if (evidence.role === "auxiliary") {
      const failure = verifyAuxiliary(evidence, assigned, catalog);
      if (failure !== undefined) failures.push(failure);
      continue;
    }
    const raw = evidence.rawModelId;
    if (raw === null || raw.length === 0) {
      failures.push({
        code: "missing_raw_model_id",
        requestId: evidence.requestId,
        detail: "The provider did not report the model that served this request.",
      });
      continue;
    }
    const resolved = catalog.resolveServedModel(raw);
    if (!resolved.mapped) {
      failures.push({
        code: "served_model_uncataloged",
        requestId: evidence.requestId,
        detail: `Served model ${raw} is not in the catalog.`,
      });
      continue;
    }
    if (
      resolved.canonicalModel !== assigned.canonicalModel ||
      resolved.family !== assigned.family
    ) {
      failures.push({
        code: "served_model_mismatch",
        requestId: evidence.requestId,
        detail: `Served ${resolved.canonicalModel} (${resolved.family}), assigned ${assigned.canonicalModel} (${assigned.family}).`,
      });
      continue;
    }
    served.add(raw);
    const optionsFailure = verifyOptions(evidence, assigned, attestation);
    if (optionsFailure !== undefined) failures.push(optionsFailure);
  }
  return failures.length === 0
    ? { ok: true, servedModelIds: [...served].sort(compareCodeUnits) }
    : { ok: false, failures };
}

/** A run only gets the access its harness supports; anything else is refused before launch. */
export function resolveEffectiveAccess(
  requested: ModelRoutingAccessMode,
  supported: ReadonlyArray<ModelRoutingAccessMode>,
): ModelRoutingAccessMode | null {
  return supported.includes(requested) ? requested : null;
}
