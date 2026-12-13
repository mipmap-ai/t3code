import {
  MODEL_ROUTING_FAILOVER_SCORE_DROP_WARNING,
  MODEL_ROUTING_LOW_POOL_BELOW_PERCENT,
  MODEL_ROUTING_SCORE_COST_BAND,
  MODEL_ROUTING_UNKNOWN,
  type ModelRoutingAccessMode,
  type ModelRoutingAssignment,
  type ModelRoutingAttestation,
  type ModelRoutingBackupCandidate,
  type ModelRoutingCandidateRef,
  type ModelRoutingConstraint,
  type ModelRoutingEffectiveHealth,
  type ModelRoutingEvalDefinition,
  type ModelRoutingResolveInput,
  type ModelRoutingResolveResult,
  type ModelRoutingRouteId,
  type ModelRoutingSlot,
  type ModelRoutingSolverWarning,
  type ModelRoutingValidateInput,
  type ModelRoutingValidateResult,
  type Sha256Hex,
} from "@t3tools/contracts";

import { canonicalJson, compareCodeUnits, sha256Hex } from "./canonicalJson.ts";
import { headroomRank } from "./health.ts";

export interface SolverCandidate {
  readonly ref: ModelRoutingCandidateRef;
  readonly family: string;
  readonly optionsHash: Sha256Hex;
  readonly attestation: ModelRoutingAttestation;
  readonly access: ReadonlyArray<ModelRoutingAccessMode>;
  readonly structuredOutput: boolean;
  readonly health: ModelRoutingEffectiveHealth;
  /** Scores of passed qualification records, by evalId. */
  readonly evalScores: Readonly<Record<string, number>>;
  /** Estimated per-turn USD cost of passed qualification records, by evalId. */
  readonly evalCosts?: Readonly<Record<string, number>>;
  /** Fallback per-turn USD cost from the route's rate table when evalCosts lacks an entry. */
  readonly fallbackCostUsd?: number | null;
  readonly banned: boolean;
}

export interface SolverContext {
  readonly candidates: ReadonlyArray<SolverCandidate>;
  readonly evals: ReadonlyArray<ModelRoutingEvalDefinition>;
}

const WEIGHTS = { heavy: 3, normal: 2, conditional: 1 } as const;
const MAX_SEARCH_LEAVES = 500_000;

export const optionsHashOf = (options: ModelRoutingCandidateRef["options"]): Sha256Hex =>
  sha256Hex(canonicalJson(options));

function candidateKey(ref: ModelRoutingCandidateRef): string {
  return [
    ref.driverKind,
    ref.providerInstanceId,
    ref.accountPoolId,
    ref.canonicalModel,
    ref.model,
    optionsHashOf(ref.options),
    ref.environmentId,
  ].join("\0");
}

const poolKey = (ref: ModelRoutingRouteId) =>
  [ref.environmentId, ref.providerInstanceId, ref.accountPoolId].join("\0");

const sameRoute = (left: ModelRoutingRouteId, right: ModelRoutingRouteId) =>
  left.environmentId === right.environmentId &&
  left.providerInstanceId === right.providerInstanceId &&
  left.model === right.model &&
  left.accountPoolId === right.accountPoolId;

const graphEligible = (candidate: SolverCandidate) =>
  candidate.family !== MODEL_ROUTING_UNKNOWN && candidate.attestation === "attested";

/** Rejects slots no eval can qualify, before any search. */
function validateSlots(
  slots: ReadonlyArray<ModelRoutingSlot>,
  constraints: ReadonlyArray<ModelRoutingConstraint>,
  evals: ReadonlyArray<ModelRoutingEvalDefinition>,
): ReadonlyArray<string> {
  const errors: Array<string> = [];
  const names = new Set<string>();
  for (const slot of slots) {
    if (names.has(slot.slot)) errors.push(`Slot ${slot.slot} is declared twice.`);
    names.add(slot.slot);
    if (slot.requiresEvals.length === 0) {
      errors.push(`Slot ${slot.slot} has empty requiresEvals.`);
      continue;
    }
    const defs = slot.requiresEvals.map((evalId) => evals.find((entry) => entry.evalId === evalId));
    slot.requiresEvals.forEach((evalId, index) => {
      if (defs[index] === undefined)
        errors.push(`Slot ${slot.slot} requires unknown eval ${evalId}.`);
    });
    const matching = defs.some(
      (def) =>
        def !== undefined &&
        def.harnessAccess === slot.access &&
        (!slot.structuredOutput || def.requiresStructuredOutput),
    );
    if (!matching) {
      errors.push(
        `Slot ${slot.slot} needs an eval with harnessAccess ${slot.access}${slot.structuredOutput ? " that requires structured output" : ""}.`,
      );
    }
  }
  for (const constraint of constraints) {
    for (const name of constraint.slots) {
      if (!names.has(name)) errors.push(`Constraint names unknown slot ${name}.`);
    }
  }
  return errors;
}

function qualifies(slot: ModelRoutingSlot, candidate: SolverCandidate): boolean {
  return (
    !candidate.banned &&
    candidate.health.usable &&
    candidate.access.includes(slot.access) &&
    (!slot.structuredOutput || candidate.structuredOutput) &&
    slot.requiresEvals.every((evalId) => candidate.evalScores[evalId] !== undefined)
  );
}

function slotScore(slot: ModelRoutingSlot, candidate: SolverCandidate): number {
  if (slot.requiresEvals.length === 0) return 0;
  let total = 0;
  for (const evalId of slot.requiresEvals) total += candidate.evalScores[evalId] ?? 0;
  return total / slot.requiresEvals.length;
}

function slotCostUsd(slot: ModelRoutingSlot, candidate: SolverCandidate): number | null {
  if (slot.requiresEvals.length === 0) return candidate.fallbackCostUsd ?? null;
  let total = 0;
  let count = 0;
  for (const evalId of slot.requiresEvals) {
    const cost = candidate.evalCosts?.[evalId];
    if (cost !== undefined && Number.isFinite(cost)) {
      total += cost;
      count += 1;
    }
  }
  if (count === slot.requiresEvals.length && count > 0) return total / count;
  return candidate.fallbackCostUsd ?? null;
}

interface ActiveSlot {
  readonly slot: ModelRoutingSlot;
  readonly domain: ReadonlyArray<SolverCandidate>;
  readonly fixed: boolean;
}

function constraintHolds(
  constraint: ModelRoutingConstraint,
  left: SolverCandidate,
  right: SolverCandidate,
): boolean {
  if (!graphEligible(left) || !graphEligible(right)) return false;
  return constraint.kind === "different_family"
    ? left.family !== right.family
    : left.family === right.family;
}

function pinnedCandidate(
  slot: ModelRoutingSlot,
  candidates: ReadonlyArray<SolverCandidate>,
): SolverCandidate | undefined {
  const pin = slot.pinned;
  if (pin === undefined) return undefined;
  const key = candidateKey(pin.candidate);
  return (
    candidates.find((candidate) => candidateKey(candidate.ref) === key) ?? {
      ref: pin.candidate,
      family: pin.family,
      optionsHash: optionsHashOf(pin.candidate.options),
      attestation: "unattested",
      access: [slot.access],
      structuredOutput: slot.structuredOutput,
      health: {
        tier: "unknown",
        usable: true,
        headroomPercent: null,
        recoversAt: null,
        quotaRecovery: false,
      },
      evalScores: {},
      banned: false,
    }
  );
}

type Objective = ReadonlyArray<number>;

interface Evaluated {
  readonly picks: ReadonlyArray<SolverCandidate>;
  readonly objective: Objective;
  readonly tieBreak: ReadonlyArray<string>;
  readonly weightedScore: number;
  readonly weightedCostUsd: number | null;
}

function evaluate(
  active: ReadonlyArray<ActiveSlot>,
  picks: ReadonlyArray<SolverCandidate>,
  historicalFamilies: ReadonlySet<string>,
): Evaluated {
  const newFamilies = new Set<string>();
  let heavyDegraded = 0;
  const heavyByLowPool = new Map<string, number>();
  let weightedTotal = 0;
  let weightTotal = 0;
  let weightedCostTotal = 0;
  let allPriced = true;
  let minHeavyHeadroom = Number.POSITIVE_INFINITY;
  let preferredKept = 0;
  const tieBreak: Array<string> = [];
  active.forEach((entry, index) => {
    const pick = picks[index];
    if (pick === undefined) return;
    const { slot } = entry;
    if (!historicalFamilies.has(pick.family)) newFamilies.add(pick.family);
    if (slot.weight === "heavy") {
      if (pick.health.tier === "degraded") heavyDegraded += 1;
      const headroom = pick.health.headroomPercent;
      if (headroom !== null && headroom < MODEL_ROUTING_LOW_POOL_BELOW_PERCENT) {
        const key = poolKey(pick.ref);
        heavyByLowPool.set(key, (heavyByLowPool.get(key) ?? 0) + 1);
      }
      minHeavyHeadroom = Math.min(minHeavyHeadroom, headroomRank(pick.health));
    }
    const weight = WEIGHTS[slot.weight];
    weightedTotal += weight * slotScore(slot, pick);
    weightTotal += weight;
    const cost = slotCostUsd(slot, pick);
    if (cost === null) {
      allPriced = false;
    } else {
      weightedCostTotal += weight * cost;
    }
    if (
      !entry.fixed &&
      slot.preferredRoute !== undefined &&
      sameRoute(slot.preferredRoute, pick.ref)
    ) {
      preferredKept += 1;
    }
    tieBreak.push(
      [
        slot.slot,
        pick.ref.driverKind,
        pick.ref.providerInstanceId,
        pick.ref.accountPoolId,
        pick.ref.canonicalModel,
        pick.ref.model,
        pick.optionsHash,
      ].join("\0"),
    );
  });
  let colocated = 0;
  for (const count of heavyByLowPool.values()) if (count >= 2) colocated += count;
  const weightedScore = weightTotal === 0 ? 0 : weightedTotal / weightTotal;
  const weightedCostUsd = allPriced && weightTotal > 0 ? weightedCostTotal / weightTotal : null;
  return {
    picks,
    weightedScore,
    weightedCostUsd,
    tieBreak,
    objective: [
      newFamilies.size,
      heavyDegraded,
      colocated,
      -weightedScore,
      minHeavyHeadroom === Number.POSITIVE_INFINITY ? 0 : -minHeavyHeadroom,
      -preferredKept,
    ],
  };
}

function sameTopTier(left: Evaluated, right: Evaluated): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (Math.abs((left.objective[index] ?? 0) - (right.objective[index] ?? 0)) > 1e-12) {
      return false;
    }
  }
  return true;
}

function betterWithinCostBand(left: Evaluated, right: Evaluated): boolean {
  const leftCost = left.weightedCostUsd;
  const rightCost = right.weightedCostUsd;
  if (leftCost !== null && rightCost !== null && Math.abs(leftCost - rightCost) > 1e-12) {
    return leftCost < rightCost;
  }
  return better(left, right);
}

function better(left: Evaluated, right: Evaluated): boolean {
  for (let index = 0; index < left.objective.length; index += 1) {
    const a = left.objective[index] ?? 0;
    const b = right.objective[index] ?? 0;
    if (Math.abs(a - b) > 1e-12) return a < b;
  }
  for (let index = 0; index < left.tieBreak.length; index += 1) {
    const order = compareCodeUnits(left.tieBreak[index] ?? "", right.tieBreak[index] ?? "");
    if (order !== 0) return order < 0;
  }
  return false;
}

interface SearchOutcome {
  readonly best: Evaluated | undefined;
  readonly bestWeightedScore: number;
  readonly truncated: boolean;
}

function search(
  active: ReadonlyArray<ActiveSlot>,
  constraints: ReadonlyArray<ModelRoutingConstraint>,
  historicalFamilies: ReadonlySet<string>,
): SearchOutcome {
  const indexBySlot = new Map(active.map((entry, index) => [entry.slot.slot, index]));
  const relevant = constraints.filter(
    (constraint) => indexBySlot.has(constraint.slots[0]) && indexBySlot.has(constraint.slots[1]),
  );
  const picks: Array<SolverCandidate> = [];
  let best: Evaluated | undefined;
  let bestWeightedScore = Number.NEGATIVE_INFINITY;
  let leaves = 0;
  let truncated = false;
  const step = (index: number): void => {
    if (truncated) return;
    if (index === active.length) {
      leaves += 1;
      if (leaves > MAX_SEARCH_LEAVES) {
        truncated = true;
        return;
      }
      const evaluated = evaluate(active, [...picks], historicalFamilies);
      bestWeightedScore = Math.max(bestWeightedScore, evaluated.weightedScore);
      if (best === undefined || better(evaluated, best)) best = evaluated;
      return;
    }
    const entry = active[index];
    if (entry === undefined) return;
    for (const candidate of entry.domain) {
      picks[index] = candidate;
      const consistent = relevant.every((constraint) => {
        const left = indexBySlot.get(constraint.slots[0]) ?? -1;
        const right = indexBySlot.get(constraint.slots[1]) ?? -1;
        if (left > index || right > index) return true;
        const leftPick = picks[left];
        const rightPick = picks[right];
        return (
          leftPick !== undefined &&
          rightPick !== undefined &&
          constraintHolds(constraint, leftPick, rightPick)
        );
      });
      if (consistent) step(index + 1);
    }
    picks.length = index;
  };
  step(0);
  if (best !== undefined && !truncated) {
    const anyPriced = active.some((entry) =>
      entry.domain.some((candidate) => slotCostUsd(entry.slot, candidate) !== null),
    );
    if (anyPriced) {
      const anchor = best;
      const minBandScore = anchor.weightedScore - MODEL_ROUTING_SCORE_COST_BAND - 1e-12;
      let costBest = anchor;
      let pass2Leaves = 0;
      const stepCost = (index: number): void => {
        if (pass2Leaves > MAX_SEARCH_LEAVES) return;
        if (index === active.length) {
          pass2Leaves += 1;
          const evaluated = evaluate(active, [...picks], historicalFamilies);
          if (
            sameTopTier(evaluated, anchor) &&
            evaluated.weightedScore >= minBandScore &&
            betterWithinCostBand(evaluated, costBest)
          ) {
            costBest = evaluated;
          }
          return;
        }
        const entry = active[index];
        if (entry === undefined) return;
        for (const candidate of entry.domain) {
          picks[index] = candidate;
          const consistent = relevant.every((constraint) => {
            const left = indexBySlot.get(constraint.slots[0]) ?? -1;
            const right = indexBySlot.get(constraint.slots[1]) ?? -1;
            if (left > index || right > index) return true;
            const leftPick = picks[left];
            const rightPick = picks[right];
            return (
              leftPick !== undefined &&
              rightPick !== undefined &&
              constraintHolds(constraint, leftPick, rightPick)
            );
          });
          if (consistent) stepCost(index + 1);
        }
        picks.length = index;
      };
      picks.length = 0;
      stepCost(0);
      best = costBest;
    }
  }
  return { best, bestWeightedScore, truncated };
}

function rankBackupsForSlot(
  active: ReadonlyArray<ActiveSlot>,
  slotIndex: number,
  chosenPicks: ReadonlyArray<SolverCandidate>,
  constraints: ReadonlyArray<ModelRoutingConstraint>,
): ReadonlyArray<ModelRoutingBackupCandidate> {
  const entry = active[slotIndex];
  const primary = chosenPicks[slotIndex];
  if (entry === undefined || primary === undefined || entry.fixed) return [];

  const indexBySlot = new Map(active.map((item, idx) => [item.slot.slot, idx]));
  const slotConstraints = constraints.filter(
    (c) => c.slots[0] === entry.slot.slot || c.slots[1] === entry.slot.slot,
  );
  const primaryKey = candidateKey(primary.ref);
  const remaining = entry.domain.filter((candidate) => {
    if (candidateKey(candidate.ref) === primaryKey) return false;
    return slotConstraints.every((c) => {
      const otherName = c.slots[0] === entry.slot.slot ? c.slots[1] : c.slots[0];
      const otherIdx = indexBySlot.get(otherName);
      if (otherIdx === undefined) return true;
      const otherPick = chosenPicks[otherIdx];
      return otherPick !== undefined && constraintHolds(c, candidate, otherPick);
    });
  });

  const pool = remaining.map((candidate) => ({
    candidate,
    score: slotScore(entry.slot, candidate),
    estimatedCostUsd: slotCostUsd(entry.slot, candidate),
    degraded: candidate.health.tier === "degraded" ? 1 : 0,
    headroom: headroomRank(candidate.health),
    key: candidateKey(candidate.ref),
  }));

  const ordered: Array<ModelRoutingBackupCandidate> = [];
  while (pool.length > 0) {
    const minDegraded = Math.min(...pool.map((item) => item.degraded));
    const tierItems = pool.filter((item) => item.degraded === minDegraded);
    const maxScore = Math.max(...tierItems.map((item) => item.score));
    const minBandScore = maxScore - MODEL_ROUTING_SCORE_COST_BAND - 1e-12;
    const bandItems = tierItems.filter((item) => item.score >= minBandScore);

    let winner = bandItems[0];
    for (let i = 1; i < bandItems.length; i += 1) {
      const cand = bandItems[i];
      if (cand === undefined || winner === undefined) continue;
      const bothPriced = cand.estimatedCostUsd !== null && winner.estimatedCostUsd !== null;
      if (
        bothPriced &&
        Math.abs((cand.estimatedCostUsd ?? 0) - (winner.estimatedCostUsd ?? 0)) > 1e-12
      ) {
        if ((cand.estimatedCostUsd ?? 0) < (winner.estimatedCostUsd ?? 0)) winner = cand;
        continue;
      }
      if (Math.abs(cand.score - winner.score) > 1e-12) {
        if (cand.score > winner.score) winner = cand;
        continue;
      }
      if (Math.abs(cand.headroom - winner.headroom) > 1e-12) {
        if (cand.headroom > winner.headroom) winner = cand;
        continue;
      }
      if (compareCodeUnits(cand.key, winner.key) < 0) winner = cand;
    }
    if (winner === undefined) break;
    ordered.push({
      candidate: winner.candidate.ref,
      family: winner.candidate.family,
      optionsHash: winner.candidate.optionsHash,
      attestation: winner.candidate.attestation,
      healthTier: winner.candidate.health.tier,
      score: winner.score,
      estimatedCostUsd: winner.estimatedCostUsd,
    });
    const removeIdx = pool.indexOf(winner);
    if (removeIdx >= 0) pool.splice(removeIdx, 1);
  }
  return ordered;
}

function buildActive(
  slots: ReadonlyArray<ModelRoutingSlot>,
  constraints: ReadonlyArray<ModelRoutingConstraint>,
  candidates: ReadonlyArray<SolverCandidate>,
): ReadonlyArray<ActiveSlot> {
  const graphSlots = new Set(constraints.flatMap((constraint) => constraint.slots));
  const ordered = [...slots].sort((left, right) => compareCodeUnits(left.slot, right.slot));
  const active: Array<ActiveSlot> = [];
  for (const slot of ordered) {
    if (slot.pinned?.state === "finished") continue;
    if (slot.pinned?.state === "in_flight") {
      const fixed = pinnedCandidate(slot, candidates);
      active.push({ slot, domain: fixed === undefined ? [] : [fixed], fixed: true });
      continue;
    }
    const domain = candidates
      .filter(
        (candidate) =>
          qualifies(slot, candidate) && (!graphSlots.has(slot.slot) || graphEligible(candidate)),
      )
      .sort((left, right) => compareCodeUnits(candidateKey(left.ref), candidateKey(right.ref)));
    active.push({ slot, domain, fixed: false });
  }
  return active;
}

function historicalFamiliesOf(input: ModelRoutingResolveInput): ReadonlySet<string> {
  const families = new Set(input.historicalFamilies ?? []);
  for (const slot of input.slots) {
    if (slot.pinned?.state === "finished") families.add(slot.pinned.family);
  }
  return families;
}

function liveConstraints(input: ModelRoutingResolveInput): ReadonlyArray<ModelRoutingConstraint> {
  const finished = new Set(
    input.slots.filter((slot) => slot.pinned?.state === "finished").map((slot) => slot.slot),
  );
  return (input.constraints ?? []).filter(
    (constraint) => !finished.has(constraint.slots[0]) && !finished.has(constraint.slots[1]),
  );
}

const recoveredHealth: ModelRoutingEffectiveHealth = {
  tier: "unknown",
  usable: true,
  headroomPercent: null,
  recoversAt: null,
  quotaRecovery: false,
};

/** Earliest time a quota-exhaustion recovery alone makes the problem feasible. */
function earliestResetAt(
  input: ModelRoutingResolveInput,
  constraints: ReadonlyArray<ModelRoutingConstraint>,
  context: SolverContext,
  historicalFamilies: ReadonlySet<string>,
): string | null {
  const times = [
    ...new Set(
      context.candidates.flatMap((candidate) =>
        candidate.health.quotaRecovery && candidate.health.recoversAt !== null
          ? [candidate.health.recoversAt]
          : [],
      ),
    ),
  ].sort((left, right) => Date.parse(left) - Date.parse(right));
  for (const time of times) {
    const at = Date.parse(time);
    const simulated = context.candidates.map((candidate) =>
      candidate.health.quotaRecovery &&
      candidate.health.recoversAt !== null &&
      Date.parse(candidate.health.recoversAt) <= at
        ? { ...candidate, health: recoveredHealth }
        : candidate,
    );
    const active = buildActive(input.slots, constraints, simulated);
    const sim = search(active, constraints, historicalFamilies);
    if (sim.best !== undefined && !sim.truncated) return time;
  }
  return null;
}

export function solve(
  input: ModelRoutingResolveInput,
  context: SolverContext,
): ModelRoutingResolveResult {
  const errors = validateSlots(input.slots, input.constraints ?? [], context.evals);
  if (errors.length > 0) return { status: "invalid", errors };
  const constraints = liveConstraints(input);
  const historicalFamilies = historicalFamiliesOf(input);
  const active = buildActive(input.slots, constraints, context.candidates);
  const outcome = search(active, constraints, historicalFamilies);
  if (outcome.best === undefined || outcome.truncated) {
    const empty = active
      .filter((entry) => entry.domain.length === 0)
      .map((entry) => entry.slot.slot);
    return {
      status: "infeasible",
      reason: outcome.truncated
        ? "The search space is too large to solve exhaustively."
        : empty.length > 0
          ? `No usable qualified route for slot(s): ${empty.join(", ")}.`
          : "No assignment satisfies every constraint.",
      earliestResetAt: outcome.truncated
        ? null
        : earliestResetAt(input, constraints, context, historicalFamilies),
    };
  }
  const best = outcome.best;
  const warnings: Array<ModelRoutingSolverWarning> = [];
  const drop = outcome.bestWeightedScore - best.weightedScore;
  if (drop > MODEL_ROUTING_FAILOVER_SCORE_DROP_WARNING) {
    warnings.push({
      code: "failover_score_drop",
      detail: `Keeping families stable costs ${drop.toFixed(3)} of weighted eval score.`,
    });
  }
  const assignments: Array<ModelRoutingAssignment> = active.flatMap((entry, index) => {
    const pick = best.picks[index];
    return pick === undefined
      ? []
      : [
          {
            slot: entry.slot.slot,
            candidate: pick.ref,
            family: pick.family,
            optionsHash: pick.optionsHash,
            attestation: pick.attestation,
            healthTier: pick.health.tier,
            score: slotScore(entry.slot, pick),
            pinned: entry.fixed,
            estimatedCostUsd: slotCostUsd(entry.slot, pick),
            backups: rankBackupsForSlot(active, index, best.picks, constraints),
          },
        ];
  });
  return { status: "ok", assignments, objective: [...best.objective], warnings };
}

export function validateAssignment(
  input: ModelRoutingValidateInput,
  context: SolverContext,
): ModelRoutingValidateResult {
  const violations: Array<string> = [
    ...validateSlots(input.slots, input.constraints ?? [], context.evals),
  ];
  const constraints = liveConstraints(input);
  const active = buildActive(input.slots, constraints, context.candidates);
  const chosen = new Map<string, SolverCandidate>();
  for (const entry of active) {
    const proposed = input.assignments.find((assignment) => assignment.slot === entry.slot.slot);
    if (proposed === undefined) {
      violations.push(`Slot ${entry.slot.slot} has no assignment.`);
      continue;
    }
    const key = candidateKey(proposed.candidate);
    const match = entry.domain.find((candidate) => candidateKey(candidate.ref) === key);
    if (match === undefined) {
      violations.push(
        `Slot ${entry.slot.slot}: ${proposed.candidate.canonicalModel} on ${proposed.candidate.providerInstanceId} is not a usable qualified route.`,
      );
      continue;
    }
    chosen.set(entry.slot.slot, match);
  }
  for (const constraint of constraints) {
    const left = chosen.get(constraint.slots[0]);
    const right = chosen.get(constraint.slots[1]);
    if (left === undefined || right === undefined) continue;
    if (!constraintHolds(constraint, left, right)) {
      violations.push(
        `Constraint ${constraint.kind} between ${constraint.slots[0]} and ${constraint.slots[1]} does not hold.`,
      );
    }
  }
  return { valid: violations.length === 0, violations };
}
