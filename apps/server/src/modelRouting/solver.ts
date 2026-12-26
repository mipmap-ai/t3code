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
} from "@t3tools/contracts/modelRouting";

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
/**
 * Search steps one `solve` may take over all its passes. It runs on the event loop, where this many take 20
 * to 65 ms on an M4 Pro. Charge whatever repeats, such as comparing list entries, or this bounds nothing.
 * Listing each slot's routes and backups is not charged, so the caps below bound that.
 */
const MAX_SEARCH_STEPS = 1_500_000;
const MAX_SLOTS = 100;
const MAX_CONSTRAINTS = 500;
const MAX_BACKUPS = 5;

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

const tooLarge = (
  slots: ReadonlyArray<ModelRoutingSlot>,
  constraints: ReadonlyArray<ModelRoutingConstraint>,
) => slots.length > MAX_SLOTS || constraints.length > MAX_CONSTRAINTS;

/** Rejects slots no eval can qualify, before any search. */
function validateSlots(
  slots: ReadonlyArray<ModelRoutingSlot>,
  constraints: ReadonlyArray<ModelRoutingConstraint>,
  evals: ReadonlyArray<ModelRoutingEvalDefinition>,
): ReadonlyArray<string> {
  if (tooLarge(slots, constraints)) {
    return [
      `At most ${MAX_SLOTS} slots and ${MAX_CONSTRAINTS} constraints can be resolved at a time.`,
    ];
  }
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

/** What a route, or several together, adds up to. Weighted; one unpriced route makes the cost Infinity. */
interface Totals {
  readonly score: number;
  readonly cost: number;
  readonly headroom: number;
  readonly preferred: number;
}

/** One route in one slot, reduced to what the objective and the constraints read. */
interface Choice extends Totals {
  readonly candidate: SolverCandidate;
  /** Place in the slot's tie-break; routes that differ only by environment share one. */
  readonly rank: number;
  readonly family: number;
  readonly newFamily: boolean;
  readonly degraded: boolean;
  /** The pool a heavy slot would draw on while it runs low, else null. */
  readonly lowPool: number | null;
}

interface Evaluated extends Totals {
  readonly picks: ReadonlyArray<Choice>;
  readonly objective: ReadonlyArray<number>;
  readonly weightedScore: number;
  readonly weightedCostUsd: number | null;
}

const NOTHING: Totals = { score: 0, cost: 0, headroom: Number.POSITIVE_INFINITY, preferred: 0 };

const plus = (left: Totals, right: Totals): Totals => ({
  score: left.score + right.score,
  cost: left.cost + right.cost,
  headroom: Math.min(left.headroom, right.headroom),
  preferred: left.preferred + right.preferred,
});

/** Numbers names in the order they first appear. */
function numbering(): (name: string) => number {
  const ids = new Map<string, number>();
  return (name) => {
    const id = ids.get(name) ?? ids.size;
    ids.set(name, id);
    return id;
  };
}

function choicesOf(
  { slot, domain, fixed }: ActiveSlot,
  historicalFamilies: ReadonlySet<string>,
  familyId: (family: string) => number,
  poolId: (pool: string) => number,
): ReadonlyArray<Choice> {
  const heavy = slot.weight === "heavy";
  const weight = WEIGHTS[slot.weight];
  const tieBreakOf = ({ ref, optionsHash }: SolverCandidate) =>
    [
      ref.driverKind,
      ref.providerInstanceId,
      ref.accountPoolId,
      ref.canonicalModel,
      ref.model,
      optionsHash,
    ].join("\0");
  const order = [...new Set(domain.map(tieBreakOf))].sort(compareCodeUnits);
  const ranks = new Map(order.map((key, rank) => [key, rank]));
  return domain.map((candidate) => {
    const { health, ref, family } = candidate;
    const cost = slotCostUsd(slot, candidate);
    const low =
      health.headroomPercent !== null &&
      health.headroomPercent < MODEL_ROUTING_LOW_POOL_BELOW_PERCENT;
    const preferred =
      !fixed && slot.preferredRoute !== undefined && sameRoute(slot.preferredRoute, ref);
    return {
      candidate,
      rank: ranks.get(tieBreakOf(candidate)) ?? 0,
      family: familyId(family),
      newFamily: !historicalFamilies.has(family),
      degraded: heavy && health.tier === "degraded",
      lowPool: heavy && low ? poolId(poolKey(ref)) : null,
      score: weight * slotScore(slot, candidate),
      cost: cost === null ? Number.POSITIVE_INFINITY : weight * cost,
      headroom: heavy ? headroomRank(health) : Number.POSITIVE_INFINITY,
      preferred: preferred ? 1 : 0,
    };
  });
}

function evaluate(picks: ReadonlyArray<Choice>, weightTotal: number): Evaluated {
  const newFamilies = new Set<number>();
  const heavyByLowPool = new Map<number, number>();
  let heavyDegraded = 0;
  let totals = NOTHING;
  for (const pick of picks) {
    if (pick.newFamily) newFamilies.add(pick.family);
    if (pick.degraded) heavyDegraded += 1;
    if (pick.lowPool !== null) {
      heavyByLowPool.set(pick.lowPool, (heavyByLowPool.get(pick.lowPool) ?? 0) + 1);
    }
    totals = plus(totals, pick);
  }
  let colocated = 0;
  for (const count of heavyByLowPool.values()) if (count >= 2) colocated += count;
  const weightedScore = weightTotal === 0 ? 0 : totals.score / weightTotal;
  return {
    ...totals,
    picks,
    weightedScore,
    weightedCostUsd:
      weightTotal > 0 && Number.isFinite(totals.cost) ? totals.cost / weightTotal : null,
    objective: [
      newFamilies.size,
      heavyDegraded,
      colocated,
      -weightedScore,
      totals.headroom === Number.POSITIVE_INFINITY ? 0 : -totals.headroom,
      -totals.preferred,
    ],
  };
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
  for (let index = 0; index < left.picks.length; index += 1) {
    const order = (left.picks[index]?.rank ?? 0) - (right.picks[index]?.rank ?? 0);
    if (order !== 0) return order < 0;
  }
  return false;
}

interface Budget {
  steps: number;
}

interface Problem {
  /** Per slot, its routes in tie-break order. */
  readonly choices: ReadonlyArray<ReadonlyArray<Choice>>;
  readonly weightTotal: number;
  readonly budget: Budget;
  /** Whether the pick for slot `index` satisfies every constraint with the picks before it. */
  readonly holds: (picks: ReadonlyArray<Choice>, index: number) => boolean;
  /** Names what the picks before slot `index` still ask of it and later slots. */
  readonly demands: (picks: ReadonlyArray<Choice>, index: number) => string;
}

function problemOf(
  active: ReadonlyArray<ActiveSlot>,
  constraints: ReadonlyArray<ModelRoutingConstraint>,
  historicalFamilies: ReadonlySet<string>,
  budget: Budget,
): Problem {
  const familyId = numbering();
  const poolId = numbering();
  const indexBySlot = new Map(active.map((entry, index) => [entry.slot.slot, index]));
  const placed = constraints.flatMap((constraint) => {
    const left = indexBySlot.get(constraint.slots[0]);
    const right = indexBySlot.get(constraint.slots[1]);
    return left === undefined || right === undefined
      ? []
      : [{ constraint, first: Math.min(left, right), last: Math.max(left, right) }];
  });
  const opening = active.map((_, index) => placed.filter((entry) => entry.first === index));
  const closing = active.map((_, index) => placed.filter((entry) => entry.last === index));
  // Earlier slots that constrain the same later slots in the same way are interchangeable.
  const open = active.map((_, index) => {
    const alike = new Map<string, Array<number>>();
    for (let slot = 0; slot < index; slot += 1) {
      const ahead = (opening[slot] ?? []).filter((entry) => entry.last >= index);
      if (ahead.length === 0) continue;
      const name = [...new Set(ahead.map((entry) => `${entry.last}${entry.constraint.kind}`))]
        .sort()
        .join();
      alike.set(name, [...(alike.get(name) ?? []), slot]);
    }
    return [...alike.values()];
  });
  return {
    choices: active.map((entry) => choicesOf(entry, historicalFamilies, familyId, poolId)),
    weightTotal: active.reduce((sum, entry) => sum + WEIGHTS[entry.slot.weight], 0),
    budget,
    holds: (picks, index) =>
      (closing[index] ?? []).every(({ constraint, first }) => {
        budget.steps -= 1;
        const left = picks[first];
        const right = picks[index];
        return (
          left !== undefined &&
          right !== undefined &&
          constraintHolds(constraint, left.candidate, right.candidate)
        );
      }),
    demands: (picks, index) => {
      let name = "";
      for (const slots of open[index] ?? []) {
        budget.steps -= 1 + slots.length;
        const families = slots.map((slot) => picks[slot]?.family ?? -1);
        name += `${(families.length > 1 ? families.sort((a, b) => a - b) : families).join()};`;
      }
      return name;
    },
  };
}

/**
 * The valid assignment with the highest score, or undefined when none was found. Constraints read only
 * families, so of the picks that leave the same demands just the best-scoring matter. Scores add up in
 * slot order to round exactly as `evaluate` does.
 */
function topScoring({
  choices,
  budget,
  holds,
  demands,
}: Problem): { readonly score: number; readonly picks: ReadonlyArray<Choice> } | undefined {
  const bestOfFamilies = choices.map((slotChoices) => {
    const best = new Map<number, Choice>();
    for (const choice of slotChoices) {
      if (choice.score > (best.get(choice.family)?.score ?? -1)) best.set(choice.family, choice);
    }
    return [...best.values()].sort((left, right) => right.score - left.score);
  });
  // Best score each set of demands was reached with; Infinity once it proved to lead nowhere.
  const reached = choices.map(() => new Map<string, number>());
  const picks: Array<Choice> = [];
  let best: { readonly score: number; readonly picks: ReadonlyArray<Choice> } | undefined;
  const fill = (index: number, score: number): boolean => {
    const seen = reached[index];
    if (seen === undefined) {
      if (best === undefined || score > best.score) best = { score, picks: [...picks] };
      return true;
    }
    const key = demands(picks, index);
    const before = seen.get(key) ?? -1;
    if (before >= score) return before !== Number.POSITIVE_INFINITY;
    seen.set(key, score);
    let filled = false;
    for (const choice of bestOfFamilies[index] ?? []) {
      budget.steps -= 1;
      if (budget.steps < 0) return true;
      picks.length = index;
      picks.push(choice);
      if (holds(picks, index) && fill(index + 1, score + choice.score)) filled = true;
    }
    if (!filled) seen.set(key, Number.POSITIVE_INFINITY);
    return filled;
  };
  fill(0, 0);
  return best;
}

/** The best ways to fill the slots from some point on. Quality is score, then headroom, then preference. */
interface Rest {
  /** Least these slots add to the leading objective terms; Infinity when they cannot be filled. */
  readonly penalty: number;
  /** Best by quality. */
  readonly any: ReadonlyArray<Totals>;
  /** Best trade-offs of cost and quality among fully priced ways. */
  readonly priced: ReadonlyArray<Totals>;
  /** Best by quality among ways with an unpriced route. */
  readonly unpriced: ReadonlyArray<Totals>;
}

const DONE: Rest = { penalty: 0, any: [NOTHING], priced: [NOTHING], unpriced: [] };

/** Drops ways that another one beats, whatever the picks before them add. */
function undominated(ways: Array<Totals>, tie: number, budget: Budget): ReadonlyArray<Totals> {
  ways.sort((left, right) => {
    budget.steps -= 1;
    if (budget.steps < 0) return 0;
    return (
      left.cost - right.cost ||
      right.score - left.score ||
      right.preferred - left.preferred ||
      (right.headroom === left.headroom ? 0 : right.headroom - left.headroom)
    );
  });
  const beats = (other: Totals, way: Totals): boolean =>
    Math.abs(other.score - way.score) > tie
      ? other.score > way.score
      : other.cost < way.cost - tie ||
        (other.headroom >= way.headroom && other.preferred >= way.preferred);
  const kept: Array<Totals> = [];
  for (const way of ways) {
    // Kept ways rise in score, give or take a tie, so one well below `way` has no rival of it before it.
    const nearest = kept.findLast((other) => {
      budget.steps -= 1;
      return budget.steps < 0 || other.score < way.score - 3 * tie || beats(other, way);
    });
    if (nearest === undefined || !beats(nearest, way)) kept.push(way);
  }
  return kept;
}

/** Drops routes that an interchangeable one matches or beats in every respect, likeliest picks first. */
function distinctChoices(choices: ReadonlyArray<Choice>, budget: Budget): ReadonlyArray<Choice> {
  const kept: Array<Choice> = [];
  const likeliestFirst = choices.toSorted(
    (left, right) =>
      Number(left.newFamily) - Number(right.newFamily) ||
      Number(left.degraded) - Number(right.degraded) ||
      right.score - left.score,
  );
  for (const choice of likeliestFirst) {
    const covered = kept.some((other) => {
      budget.steps -= 1;
      return (
        budget.steps < 0 ||
        (other.family === choice.family &&
          other.degraded === choice.degraded &&
          other.lowPool === choice.lowPool &&
          other.headroom >= choice.headroom &&
          other.preferred >= choice.preferred &&
          other.cost <= choice.cost &&
          Number.isFinite(other.cost) === Number.isFinite(choice.cost))
      );
    });
    if (!covered) kept.push(choice);
  }
  return kept;
}

interface SearchOutcome {
  readonly best: Evaluated | undefined;
  readonly bestWeightedScore: number;
  /** False when the budget ran out: `best` may not be optimal, and having none proves nothing. */
  readonly proven: boolean;
}

/**
 * Walks assignments in slot and route order for the best, then again for the cheapest within the score
 * band, skipping a branch only when no way to finish it could change the choice so far. Keep the order:
 * `betterWithinCostBand` is not transitive when some routes are unpriced, so it decides the result.
 */
function search(problem: Problem): SearchOutcome {
  const { choices, weightTotal, budget, holds, demands } = problem;
  const top = topScoring(problem);
  if (top === undefined) {
    return { best: undefined, bestWeightedScore: 0, proven: budget.steps >= 0 };
  }
  const tie = 1e-12 * weightTotal;

  const picks: Array<Choice> = [];
  const familyUse: Array<number> = [];
  const poolUse: Array<number> = [];
  let penalty = 0;
  // Packs [new families, heavy on degraded, heavy sharing a low pool]; none can exceed the slot count.
  const unit = choices.length + 1;
  /** Returns how to undo the pick, or undefined when a constraint rules it out. */
  const pick = (index: number, choice: Choice): (() => void) | undefined => {
    budget.steps -= 1;
    picks.length = index;
    picks.push(choice);
    if (!holds(picks, index)) return undefined;
    const { family, lowPool } = choice;
    const sharing = lowPool === null ? 0 : (poolUse[lowPool] ?? 0);
    const added =
      (choice.newFamily && (familyUse[family] ?? 0) === 0 ? unit * unit : 0) +
      (choice.degraded ? unit : 0) +
      (sharing === 0 ? 0 : sharing === 1 ? 2 : 1);
    penalty += added;
    familyUse[family] = (familyUse[family] ?? 0) + 1;
    if (lowPool !== null) poolUse[lowPool] = sharing + 1;
    return () => {
      penalty -= added;
      familyUse[family] = (familyUse[family] ?? 0) - 1;
      if (lowPool !== null) poolUse[lowPool] = sharing;
    };
  };

  const evaluatePicks = (): Evaluated => {
    budget.steps -= picks.length;
    return evaluate([...picks], weightTotal);
  };

  let fallback = evaluate(top.picks, weightTotal);
  const distinct = choices.map((slotChoices) => distinctChoices(slotChoices, budget));
  const known = choices.map(() => new Map<string, Rest>());
  const later = choices.map((_, index) => {
    const ahead = distinct.slice(index).flat();
    return {
      families: [...new Set(ahead.flatMap((o) => (o.newFamily ? [o.family] : [])))],
      pools: [...new Set(ahead.flatMap((o) => (o.lowPool === null ? [] : [o.lowPool])))],
    };
  });
  /** Adds `choice` followed by each of `rest` to `ways`. */
  const extend = (ways: Array<Totals>, choice: Totals, rest: ReadonlyArray<Totals>): void => {
    budget.steps -= rest.length;
    if (budget.steps >= 0) for (const way of rest) ways.push(plus(choice, way));
  };
  const restFrom = (index: number): Rest => {
    const seen = known[index];
    if (seen === undefined) return DONE;
    let key = demands(picks, index);
    const { families, pools } = later[index] ?? { families: [], pools: [] };
    budget.steps -= families.length + pools.length;
    for (const family of families) key += (familyUse[family] ?? 0) > 0 ? 1 : 0;
    for (const pool of pools) key += Math.min(poolUse[pool] ?? 0, 2);
    const cached = seen.get(key);
    if (cached !== undefined) return cached;
    let least = Number.POSITIVE_INFINITY;
    let any: Array<Totals> = [];
    let priced: Array<Totals> = [];
    let unpriced: Array<Totals> = [];
    for (const choice of distinct[index] ?? []) {
      if (budget.steps < 0) break;
      const before = penalty;
      const undo = pick(index, choice);
      if (undo === undefined) continue;
      const added = penalty - before;
      const rest = added > least ? undefined : restFrom(index + 1);
      if (index === choices.length - 1) {
        const leaf = evaluatePicks();
        if (better(leaf, fallback)) fallback = leaf;
      }
      undo();
      if (rest === undefined || added + rest.penalty > least) continue;
      if (added + rest.penalty < least) {
        least = added + rest.penalty;
        any = [];
        priced = [];
        unpriced = [];
      }
      const free = { ...choice, cost: 0 };
      extend(any, free, rest.any);
      if (Number.isFinite(choice.cost)) {
        extend(priced, choice, rest.priced);
        extend(unpriced, free, rest.unpriced);
      } else {
        extend(unpriced, free, rest.any);
      }
    }
    const byQuality = undominated(any, tie, budget);
    // The cost band is measured from the best score, so ways further below it can never be chosen.
    const floor =
      (byQuality[0]?.score ?? 0) - MODEL_ROUTING_SCORE_COST_BAND * weightTotal - 2 * tie;
    const result = {
      penalty: least,
      any: byQuality,
      priced: undominated(
        priced.filter((way) => way.score >= floor),
        tie,
        budget,
      ),
      unpriced: undominated(unpriced, tie, budget),
    };
    seen.set(key, result);
    return result;
  };

  const root = restFrom(0);
  /** Whether an assignment with these totals and the picks up to `depth` can be `better` than `rival`. */
  const canBeat = (
    totals: Totals,
    rival: Totals & { readonly picks: ReadonlyArray<Choice> },
    depth: number,
  ): boolean => {
    if (Math.abs(totals.score - rival.score) > tie) return totals.score > rival.score;
    if (Math.abs(totals.headroom - rival.headroom) > 1e-12) return totals.headroom > rival.headroom;
    if (totals.preferred !== rival.preferred) return totals.preferred > rival.preferred;
    for (const [index, other] of rival.picks.entries()) {
      budget.steps -= 1;
      const rank = index <= depth ? (picks[index]?.rank ?? 0) : 0;
      if (rank !== other.rank) return rank < other.rank;
    }
    return rival.picks.length === 0;
  };
  const someTotal = (
    so: Totals,
    rest: ReadonlyArray<Totals>,
    test: (total: Totals) => boolean,
  ): boolean =>
    rest.some((way) => {
      budget.steps -= 1;
      return budget.steps >= 0 && test(plus(so, way));
    });
  const highest = choices.map((slotChoices) =>
    slotChoices.reduce((most, choice) => Math.max(most, choice.score), 0),
  );
  /** Visits, in slot and route order, every assignment scoring at least `floor` that `matters`. */
  const walk = (
    floor: number,
    matters: (so: Totals, rest: Rest, depth: number) => boolean,
    visit: (leaf: Evaluated) => void,
  ): void => {
    const spare = highest.reduce((sum, score) => sum + score, 0) - floor + tie;
    const viable = choices.map((slotChoices, index) =>
      slotChoices.filter((choice) => (highest[index] ?? 0) - choice.score <= spare),
    );
    const step = (index: number, so: Totals): void => {
      if (index === choices.length) {
        visit(evaluatePicks());
        return;
      }
      for (const choice of viable[index] ?? []) {
        if (budget.steps < 0) return;
        const undo = pick(index, choice);
        if (undo === undefined) continue;
        const total = plus(so, choice);
        const rest = penalty > root.penalty ? undefined : restFrom(index + 1);
        if (
          rest !== undefined &&
          penalty + rest.penalty === root.penalty &&
          matters(total, rest, index)
        ) {
          step(index + 1, total);
        }
        undo();
      }
    };
    step(0, NOTHING);
  };

  let best: Evaluated | undefined;
  if (budget.steps >= 0) {
    const goal = root.any.reduce((left, right) =>
      right.headroom > left.headroom ||
      (right.headroom === left.headroom && right.preferred > left.preferred)
        ? right
        : left,
    );
    walk(
      goal.score,
      (so, rest, depth) =>
        someTotal(so, rest.any, (total) => canBeat(total, best ?? { ...goal, picks: [] }, depth)),
      (leaf) => {
        if (best === undefined || better(leaf, best)) best = leaf;
      },
    );
  }
  const anchor: Evaluated | undefined = best;
  if (anchor !== undefined && anchor.weightedCostUsd !== null) {
    const minBandScore = anchor.weightedScore - MODEL_ROUTING_SCORE_COST_BAND - 1e-12;
    const floor = minBandScore * weightTotal - tie;
    let chosen = anchor;
    walk(
      floor,
      (so, rest, depth) => {
        if (!Number.isFinite(so.cost) || !Number.isFinite(chosen.cost)) {
          return someTotal(so, rest.any, (total) => canBeat(total, chosen, depth));
        }
        return (
          someTotal(so, rest.unpriced, (total) => canBeat(total, chosen, depth)) ||
          someTotal(so, rest.priced, (total) => {
            if (total.score < floor) return false;
            return Math.abs(total.cost - chosen.cost) > tie
              ? total.cost < chosen.cost
              : canBeat(total, chosen, depth);
          })
        );
      },
      (leaf) => {
        if (leaf.weightedScore >= minBandScore && betterWithinCostBand(leaf, chosen)) chosen = leaf;
      },
    );
    best = chosen;
  }
  return {
    best: best ?? fallback,
    bestWeightedScore: weightTotal === 0 ? 0 : top.score / weightTotal,
    proven: budget.steps >= 0,
  };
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
  while (pool.length > 0 && ordered.length < MAX_BACKUPS) {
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

/** Sorts by `candidateKey`, hashing each candidate's options once instead of on every comparison. */
function inKeyOrder(candidates: ReadonlyArray<SolverCandidate>): ReadonlyArray<SolverCandidate> {
  return candidates
    .map((candidate) => ({ candidate, key: candidateKey(candidate.ref) }))
    .sort((left, right) => compareCodeUnits(left.key, right.key))
    .map(({ candidate }) => candidate);
}

/** Each slot's routes keep the order of `candidates`. */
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
    const domain = candidates.filter(
      (candidate) =>
        qualifies(slot, candidate) && (!graphSlots.has(slot.slot) || graphEligible(candidate)),
    );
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

/** Earliest time a quota-exhaustion recovery alone makes the problem feasible, as far as `budget` can prove. */
function earliestResetAt(
  input: ModelRoutingResolveInput,
  constraints: ReadonlyArray<ModelRoutingConstraint>,
  candidates: ReadonlyArray<SolverCandidate>,
  budget: Budget,
): string | null {
  const times = [
    ...new Set(
      candidates.flatMap((candidate) =>
        candidate.health.quotaRecovery && candidate.health.recoversAt !== null
          ? [candidate.health.recoversAt]
          : [],
      ),
    ),
  ].sort((left, right) => Date.parse(left) - Date.parse(right));
  const helps = (time: string | undefined): boolean => {
    if (time === undefined) return false;
    const at = Date.parse(time);
    const simulated = candidates.map((candidate) =>
      candidate.health.quotaRecovery &&
      candidate.health.recoversAt !== null &&
      Date.parse(candidate.health.recoversAt) <= at
        ? { ...candidate, health: recoveredHealth }
        : candidate,
    );
    const problem = problemOf(
      buildActive(input.slots, constraints, simulated),
      constraints,
      new Set(),
      budget,
    );
    return topScoring(problem) !== undefined;
  };
  // A later reset frees every route an earlier one does. So the last settles whether any helps, and it
  // stays the answer until an earlier one is proven to.
  let known = times.length - 1;
  if (!helps(times[known])) return null;
  let low = 0;
  while (low < known) {
    const middle = (low + known) >> 1;
    if (helps(times[middle])) known = middle;
    else low = middle + 1;
  }
  return times[known] ?? null;
}

export function solve(
  input: ModelRoutingResolveInput,
  context: SolverContext,
): ModelRoutingResolveResult {
  const errors = validateSlots(input.slots, input.constraints ?? [], context.evals);
  if (errors.length > 0) return { status: "invalid", errors };
  const constraints = liveConstraints(input);
  const candidates = inKeyOrder(context.candidates);
  const active = buildActive(input.slots, constraints, candidates);
  const budget: Budget = { steps: MAX_SEARCH_STEPS };
  const outcome = search(problemOf(active, constraints, historicalFamiliesOf(input), budget));
  if (outcome.best === undefined && !outcome.proven) {
    return {
      status: "invalid",
      errors: [
        "The search reached its work limit before it found or ruled out an assignment. Resolve fewer slots or constraints at a time.",
      ],
    };
  }
  if (outcome.best === undefined) {
    const empty = active
      .filter((entry) => entry.domain.length === 0)
      .map((entry) => entry.slot.slot);
    return {
      status: "infeasible",
      reason:
        empty.length > 0
          ? `No usable qualified route for slot(s): ${empty.join(", ")}.`
          : "No assignment satisfies every constraint.",
      earliestResetAt: earliestResetAt(input, constraints, candidates, budget),
    };
  }
  const best = outcome.best;
  const chosen = best.picks.map((pick) => pick.candidate);
  const warnings: Array<ModelRoutingSolverWarning> = [];
  const drop = outcome.bestWeightedScore - best.weightedScore;
  if (drop > MODEL_ROUTING_FAILOVER_SCORE_DROP_WARNING) {
    warnings.push({
      code: "failover_score_drop",
      detail: `Keeping families stable costs ${drop.toFixed(3)} of weighted eval score.`,
    });
  }
  const assignments: Array<ModelRoutingAssignment> = active.flatMap((entry, index) => {
    const pick = chosen[index];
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
            backups: rankBackupsForSlot(active, index, chosen, constraints),
          },
        ];
  });
  return {
    status: "ok",
    assignments,
    objective: [...best.objective],
    warnings,
    ...(outcome.proven ? {} : { provenOptimal: false as const }),
  };
}

export function validateAssignment(
  input: ModelRoutingValidateInput,
  context: SolverContext,
): ModelRoutingValidateResult {
  const violations = [...validateSlots(input.slots, input.constraints ?? [], context.evals)];
  if (tooLarge(input.slots, input.constraints ?? [])) return { valid: false, violations };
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
