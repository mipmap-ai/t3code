import {
  diskSevereBytes,
  repositoryGroupingKeyOf,
  resolveReportedProviderEnabled,
  type EnvironmentId,
  type HostResourcesSnapshot,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { hubRoutes, instanceHubs, modelQuotas, type ModelRun } from "@t3tools/shared/usageLimits";
import { readHostLoads } from "./hostLoads.ts";
import { isScratchProject } from "./state/projects.ts";
import type { EnvironmentProject } from "./state/models.ts";

// Mirrors the server's placement-history half-life: history counts fully once it spans one.
const HISTORY_FULL_TRUST_MS = 20 * 60_000;
const HISTORY_SHARE = 0.4;
// An often offline machine can leave mid-task, so its free capacity counts a quarter: an identical
// machine that stays online wins until it is about half busy on both CPU and memory.
const OFTEN_OFFLINE_WEIGHT = 1 / 4;
// The sender waits through every machine that fails to open its scratch folder.
const MAX_SCRATCH_ATTEMPTS = 3;
export const SCRATCH_ATTEMPT_TIMEOUT_MS = 15_000;

export interface LoadBalancingCandidate {
  readonly environmentId: string;
  readonly resources: HostResourcesSnapshot | null;
  /** Client receipt time avoids comparing clocks on different machines. */
  readonly receivedAt?: number;
  /** The environment descriptor's `alwaysOn`. */
  readonly alwaysOn?: boolean | undefined;
}

/** Blends a live reading with the host's own decayed average, trusting history as it accumulates. */
function withHistory(live: number, learned: number | null | undefined, coveredMs: number) {
  if (learned === null || learned === undefined) return live;
  const share = HISTORY_SHARE * Math.min(1, coveredMs / HISTORY_FULL_TRUST_MS);
  return live * (1 - share) + learned * share;
}

function isFresh({ resources, receivedAt }: LoadBalancingCandidate, now: number) {
  const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
  return resources !== null && now - sampledAt <= 15_000 && sampledAt <= now + 5_000;
}

/** Agents fail once T3's volume is full. A size the host does not report is unknown, not full. */
function isDiskAlmostFull(resources: HostResourcesSnapshot | null) {
  const free = resources?.diskFreeBytes ?? null;
  const total = resources?.diskTotalBytes ?? null;
  return free !== null && total !== null && free < diskSevereBytes(total);
}

/**
 * Free cores and memory now, blended with the host's recent history and discounted by Autopilot's
 * queue and how often it has been constrained. Zero without a usable reading.
 */
function placementScore({ resources, alwaysOn }: LoadBalancingCandidate): number {
  if (!resources || resources.totalMemoryBytes <= 0 || resources.cpuCount <= 0) return 0;
  const memoryAvailable = Math.max(
    0.01,
    Math.min(1, resources.availableMemoryBytes / resources.totalMemoryBytes),
  );
  const history = resources.history;
  const covered = history?.coveredMs ?? 0;
  const cpuBusy = withHistory(resources.cpuUtilization ?? 1, history?.cpuUtilization, covered);
  const memoryFree = withHistory(memoryAvailable, history?.memoryAvailableShare, covered);
  const load = resources.autopilot;
  const backlog = load ? (load.running + load.parked) / Math.max(1, load.capacity) : 0;
  const recentlyConstrained = withHistory(
    load?.constrained ? 1 : 0,
    history?.constrainedShare,
    covered,
  );
  const freeCapacity =
    (resources.cpuCount * Math.max(0.01, 1 - cpuBusy) * Math.max(0.01, memoryFree)) /
    ((1 + backlog) * (1 + recentlyConstrained));
  return alwaysOn === false ? freeCapacity * OFTEN_OFFLINE_WEIGHT : freeCapacity;
}

export type NotReadyReason =
  | "no-reading"
  | "stale"
  | "disk-low"
  | "critical"
  | "memory-low"
  | "cpu-unknown"
  | "cpu-saturated";

/** Why the machine cannot start work now, or null when it can. Dashboards show this reason. */
export function notReadyReason(
  candidate: LoadBalancingCandidate,
  now: number,
): NotReadyReason | null {
  const { resources } = candidate;
  if (resources === null || resources.totalMemoryBytes <= 0) return "no-reading";
  if (!isFresh(candidate, now)) return "stale";
  if (isDiskAlmostFull(resources)) return "disk-low";
  if (resources.autopilot?.critical) return "critical";
  if (resources.availableMemoryBytes / resources.totalMemoryBytes <= 0.05) return "memory-low";
  if (resources.cpuUtilization === null || resources.cpuCount <= 0) return "cpu-unknown";
  return resources.cpuUtilization >= 0.95 ? "cpu-saturated" : null;
}

/** Compares by the first entry that differs. */
function compareRanks(left: ReadonlyArray<number>, right: ReadonlyArray<number>) {
  const index = left.findIndex((value, position) => value !== right[position]);
  return index === -1 ? 0 : left[index]! - right[index]!;
}

type Billing = "subscription" | "pay-per-use";

// The sign-in types providers report. Claude also reports the name of its plan.
const SIGN_IN_BILLING: ReadonlyMap<string | undefined, Billing> = new Map([
  ["chatgpt", "subscription"],
  ["oauth-personal", "subscription"],
  ["oauth-business", "subscription"],
  ["browser", "subscription"],
  ["apiKey", "pay-per-use"],
  ["amazonBedrock", "pay-per-use"],
  ["bedrock", "pay-per-use"],
  ["gcp", "pay-per-use"],
  ["gemini-api-key", "pay-per-use"],
  ["agent-platform", "pay-per-use"],
]);

/** How a run on an instance is paid for, or null when what it reports does not tell. */
function billingOf(
  provider: ServerProvider,
  sources: UsageLimitSourceSnapshots,
  model: string | null | undefined,
): Billing | null {
  const { type, endpoint } = provider.auth;
  if (endpoint !== undefined || type === "customEndpoint") {
    // Every account a hub lists is a sign-in with a plan. An unread one may be anything.
    const hubs = instanceHubs(provider, sources);
    const readable = hubs.every((hub) => !hub.error && !hub.unreadProviders?.length);
    const accounts = hubs.flatMap((hub) => hub.accounts);
    return readable && accounts.some(hubRoutes(hubs, provider.driver, model ?? null))
      ? "subscription"
      : null;
  }
  const namesPlan = provider.driver === "claudeAgent" && type !== undefined;
  return SIGN_IN_BILLING.get(type) ?? (namesPlan ? "subscription" : null);
}

/**
 * Which runs a subscription with nothing left would refuse. One whose billing is unknown does not
 * count, so that no run moves to an account like it for that reason.
 */
function areUsedUp(runs: ReadonlyArray<ModelRun>, now: number): ReadonlyArray<boolean> {
  const quotas = modelQuotas(runs, now);
  return runs.map(
    ({ provider, sources, model }, index) =>
      quotas[index]?.remainingPercent === 0 &&
      billingOf(provider, sources, model) === "subscription",
  );
}

interface BalancedRun extends ModelRun {
  readonly environmentId: string;
}

/**
 * Machines whose account is known to have nothing left for a run there. None when that is all of
 * them, so the choice then goes by load alone.
 */
export function findUsedUpEnvironments(
  runs: ReadonlyArray<BalancedRun>,
  now: number,
): ReadonlySet<string> {
  const used = areUsedUp(runs, now);
  const usedUp = new Set(
    runs.filter((_, index) => used[index]).map(({ environmentId }) => environmentId),
  );
  return runs.every(({ environmentId }) => usedUp.has(environmentId)) ? new Set() : usedUp;
}

/**
 * Every candidate, best first: machines ready to start work now, then those a run can queue on.
 * After them come the `usedUp` ones, then nearly full disks: a run waits for a busy host but fails
 * on an account without usage or a full disk.
 * Callers supply only connected machines hosting the project and selected provider.
 */
function rankLoadBalancedEnvironments<Candidate extends LoadBalancingCandidate>(
  candidates: ReadonlyArray<Candidate>,
  now: number,
  usedUp: ReadonlySet<string> = new Set(),
): ReadonlyArray<Candidate> {
  return candidates
    .map((candidate) => ({
      candidate,
      rank: [
        !isDiskAlmostFull(candidate.resources),
        !usedUp.has(candidate.environmentId),
        notReadyReason(candidate, now) === null,
        isFresh(candidate, now),
        !candidate.resources?.autopilot?.critical,
        placementScore(candidate),
        // Only a tie-break: every score is 0 when no machine sent telemetry.
        candidate.alwaysOn !== false,
      ].map(Number),
    }))
    .sort((left, right) => compareRanks(right.rank, left.rank))
    .map(({ candidate }) => candidate);
}

/** The best machine ready to start work now, or null when a run would have to queue. */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<LoadBalancingCandidate>,
  now: number,
  usedUp?: ReadonlySet<string>,
): string | null {
  const [best] = rankLoadBalancedEnvironments(candidates, now, usedUp);
  return best && notReadyReason(best, now) === null ? best.environmentId : null;
}

/**
 * When every eligible machine is momentarily constrained, critical, or slow to answer telemetry,
 * pick the least-loaded eligible host so the run can queue in Autopilot instead of blocking send.
 */
export function chooseFallbackLoadBalancedEnvironment(
  candidates: ReadonlyArray<LoadBalancingCandidate>,
  now: number,
  usedUp?: ReadonlySet<string>,
): string | null {
  return rankLoadBalancedEnvironments(candidates, now, usedUp)[0]?.environmentId ?? null;
}

function providerSupportsModel(provider: ServerProvider, model: string): boolean {
  return provider.models.some((m) => m.slug === model || m.aliases?.includes(model));
}

/** The machine an instance was picked on, which tells how that one is billed. */
type BalancedSource = Pick<ServerConfig, "providers" | "usageLimitSources"> | null | undefined;

/** What a host knows about its accounts: its `usageLimitSources`, next to its providers. */
interface BalancedUsage {
  readonly sources: UsageLimitSourceSnapshots;
  /** Left out, accounts that are used up by then count like any other. */
  readonly now?: number | undefined;
}

/** Whether its first check still runs, which reads as not installed and without a model list. */
const isFirstCheckPending = ({ installed, status, auth }: ServerProvider) =>
  !installed && status === "warning" && auth.status === "unknown";

/**
 * Finds an eligible provider on a candidate host: the exact instance id, else another enabled one
 * of the same driver. One known to offer the model wins. Without `requireModelMatch`, one whose
 * list cannot rule the model out yet also matches: still being checked, empty, or incomplete.
 * With `usage.now`, an instance known to have nothing left for the model gives way to another match.
 */
export function findMatchingBalancedProvider(input: {
  readonly source: BalancedSource;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: ServerSettings | null | undefined;
  readonly projectId: ProjectId | null;
  readonly preferredInstanceId: ProviderInstanceId | null;
  readonly driver: ProviderDriverKind | null;
  readonly model?: string | null | undefined;
  readonly requireModelMatch?: boolean | undefined;
  /** For the draft's own host: only a list that rules the model out moves it to another account. */
  readonly keepPreferred?: boolean | undefined;
  readonly usage: BalancedUsage;
}): ServerProvider | null {
  const { source, model, usage } = input;
  const preferred = source?.providers.find(
    ({ instanceId }) => instanceId === input.preferredInstanceId,
  );
  const billing = preferred && billingOf(preferred, source?.usageLimitSources ?? [], model);
  const offersModel = (provider: ServerProvider) =>
    !model || providerSupportsModel(provider, model);
  const eligible = input.providers.filter((provider) => {
    const enabled = input.settings
      ? resolveReportedProviderEnabled(input.settings, input.projectId, provider)
      : provider.enabled;
    const checking = !input.requireModelMatch && isFirstCheckPending(provider);
    if (
      !enabled ||
      (!provider.installed && !checking) ||
      provider.status === "error" ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable"
    ) {
      return false;
    }
    if (input.driver !== null && provider.driver !== input.driver) return false;
    // Auto never starts spending money by itself. Unknown billing may turn out to charge per use.
    const billed = billingOf(provider, usage.sources, model);
    if (billing ? billed !== billing : billed === "pay-per-use") return false;
    if (offersModel(provider)) return true;
    const listsEveryModel = provider.models.length > 0 && provider.modelsIncomplete !== true;
    return !input.requireModelMatch && (checking || !listsEveryModel);
  });
  const offering = eligible.filter(offersModel);
  const matches = offering.length > 0 ? offering : eligible;
  const exact = (input.keepPreferred ? eligible : matches).filter(
    ({ instanceId }) => instanceId === input.preferredInstanceId,
  );
  const sameDriver = input.driver !== null || input.preferredInstanceId === null ? matches : [];
  const choices = [...exact, ...sameDriver];
  const usedUp =
    model && usage.now !== undefined
      ? areUsedUp(
          choices.map((provider) => ({ provider, sources: usage.sources, model })),
          usage.now,
        )
      : [];
  return choices.find((_, index) => !usedUp[index]) ?? choices[0] ?? null;
}

/**
 * Remaps a draft's model selection when the chosen host uses a different instance id for the same
 * driver, or, also on the draft's own host, when only another instance has usage left.
 */
export function resolveBalancedModelSelection(input: {
  readonly selection: ModelSelection;
  readonly source: BalancedSource;
  readonly targetProviders: ReadonlyArray<ServerProvider>;
  readonly targetSettings?: ServerSettings | null | undefined;
  readonly targetProjectId: ProjectId | null;
  readonly targetUsage: BalancedUsage;
  /** The run stays on the machine the selection was made on. */
  readonly keepPreferred?: boolean | undefined;
}): ModelSelection {
  const sourceDriver =
    input.source?.providers.find((provider) => provider.instanceId === input.selection.instanceId)
      ?.driver ?? null;
  const matched = findMatchingBalancedProvider({
    source: input.source,
    providers: input.targetProviders,
    settings: input.targetSettings,
    projectId: input.targetProjectId,
    preferredInstanceId: input.selection.instanceId,
    driver: sourceDriver,
    model: input.selection.model,
    usage: input.targetUsage,
    keepPreferred: input.keepPreferred,
  });
  if (!matched || matched.instanceId === input.selection.instanceId) return input.selection;
  return { ...input.selection, instanceId: matched.instanceId };
}

/** `excluded` holds the machines the user keeps Auto off. */
export function hasSharedRepository(
  project: EnvironmentProject | null,
  projects: readonly EnvironmentProject[],
  excluded: ReadonlySet<EnvironmentId>,
) {
  if (!project?.repositoryIdentity) return false;
  const key = repositoryGroupingKeyOf(project.repositoryIdentity);
  return projects.some(
    (other) =>
      other.environmentId !== project.environmentId &&
      !excluded.has(other.environmentId) &&
      other.archivedAt == null &&
      other.repositoryIdentity != null &&
      repositoryGroupingKeyOf(other.repositoryIdentity) === key,
  );
}

/** Repository drafts require a verified copy. Scratch drafts use the chosen host’s own folder. */
export async function pickBalancedProject(input: {
  now: () => number;
  project: EnvironmentProject;
  openScratch?: (id: EnvironmentId, signal: AbortSignal) => Promise<EnvironmentProject | null>;
  projects: readonly EnvironmentProject[];
  selection: ModelSelection;
  connected: ReadonlySet<EnvironmentId>;
  /** Machines the user keeps Auto off. The project's own machine gets no exception. */
  excluded: ReadonlySet<EnvironmentId>;
  config: (id: EnvironmentId) => ServerConfig | null | undefined;
  read: (id: EnvironmentId, signal: AbortSignal) => Promise<HostResourcesSnapshot | null>;
}) {
  const identity = input.project.repositoryIdentity;
  const source = input.config(input.project.environmentId);
  const sourceDriver =
    source?.providers.find((p) => p.instanceId === input.selection.instanceId)?.driver ?? null;
  const eligible = new Map<EnvironmentId, EnvironmentProject | null>();
  const runs: Array<BalancedRun> = [];
  const consider = (id: EnvironmentId, project: EnvironmentProject | null) => {
    if (input.excluded.has(id)) return;
    const config = input.config(id);
    if (!config) return;
    const { model } = input.selection;
    const sources = config.usageLimitSources ?? [];
    const provider = findMatchingBalancedProvider({
      source,
      providers: config.providers,
      settings: config.settings,
      projectId: project?.id ?? null,
      preferredInstanceId: input.selection.instanceId,
      driver: sourceDriver,
      model,
      requireModelMatch: true,
      usage: { sources, now: input.now() },
    });
    if (!provider || eligible.has(id)) return;
    eligible.set(id, project);
    runs.push({ environmentId: id, provider, sources, model });
  };
  if (input.openScratch) {
    for (const id of input.connected) {
      if (input.config(id)?.scratchWorkspaceRoot) {
        const existing = input.projects.find(
          (p) =>
            p.environmentId === id &&
            p.archivedAt == null &&
            isScratchProject(p, input.config(id)?.scratchWorkspaceRoot),
        );
        consider(id, id === input.project.environmentId ? input.project : (existing ?? null));
      }
    }
  } else {
    if (!identity) return null;
    const key = repositoryGroupingKeyOf(identity);
    for (const project of input.projects) {
      const id = project.environmentId;
      if (
        !input.connected.has(id) ||
        project.archivedAt != null ||
        !project.repositoryIdentity ||
        repositoryGroupingKeyOf(project.repositoryIdentity) !== key ||
        (id === input.project.environmentId && project.id !== input.project.id)
      )
        continue;
      consider(id, project);
    }
  }
  const usedUp = findUsedUpEnvironments(runs, input.now());
  const candidates = await readHostLoads({
    environmentIds: Array.from(eligible.keys()),
    read: input.read,
    alwaysOn: (id) => input.config(id)?.environment.alwaysOn,
    canStart: (load) =>
      !usedUp.has(load.environmentId) && notReadyReason(load, input.now()) === null,
    now: input.now,
  });
  let attemptsLeft = MAX_SCRATCH_ATTEMPTS;
  for (const { environmentId } of rankLoadBalancedEnvironments(candidates, input.now(), usedUp)) {
    const project =
      eligible.get(environmentId) ??
      (attemptsLeft-- > 0
        ? await input.openScratch?.(environmentId, AbortSignal.timeout(SCRATCH_ATTEMPT_TIMEOUT_MS))
        : null);
    if (project) return project;
  }
  return null;
}
