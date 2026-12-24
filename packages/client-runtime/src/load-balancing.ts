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
} from "@t3tools/contracts";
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

/**
 * Every candidate, best first: machines ready to start work now, then those a run can queue on.
 * A nearly full disk ranks last, because a run waits for a busy host but fails on a full one.
 * Callers supply only connected machines hosting the project and selected provider.
 */
export function rankLoadBalancedEnvironments<Candidate extends LoadBalancingCandidate>(
  candidates: ReadonlyArray<Candidate>,
  now: number,
): ReadonlyArray<Candidate> {
  return candidates
    .map((candidate) => ({
      candidate,
      rank: [
        notReadyReason(candidate, now) === null,
        !isDiskAlmostFull(candidate.resources),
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
): string | null {
  const ready = candidates.filter((candidate) => notReadyReason(candidate, now) === null);
  return rankLoadBalancedEnvironments(ready, now)[0]?.environmentId ?? null;
}

/**
 * When every eligible machine is momentarily constrained, critical, or slow to answer telemetry,
 * pick the least-loaded eligible host so the run can queue in Autopilot instead of blocking send.
 */
export function chooseFallbackLoadBalancedEnvironment(
  candidates: ReadonlyArray<LoadBalancingCandidate>,
  now: number,
): string | null {
  return rankLoadBalancedEnvironments(candidates, now)[0]?.environmentId ?? null;
}

function providerSupportsModel(provider: ServerProvider, model: string): boolean {
  return provider.models.some((m) => m.slug === model || m.aliases?.includes(model));
}

/** Whether its first check still runs, which reads as not installed and without a model list. */
const isFirstCheckPending = ({ installed, status, auth }: ServerProvider) =>
  !installed && status === "warning" && auth.status === "unknown";

/**
 * Finds an eligible provider on a candidate host: prefers the exact instance id, then falls back
 * to another enabled instance of the same driver (e.g. a proxy-backed instance on another host).
 * One known to offer the model wins. Without `requireModelMatch`, one whose list cannot rule the
 * model out yet also matches: still being checked, empty, or marked incomplete.
 */
export function findMatchingBalancedProvider(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: ServerSettings | null | undefined;
  readonly projectId: ProjectId | null;
  readonly preferredInstanceId: ProviderInstanceId | null;
  readonly driver: ProviderDriverKind | null;
  readonly model?: string | null | undefined;
  readonly requireModelMatch?: boolean | undefined;
}): ServerProvider | null {
  const offersModel = (provider: ServerProvider) =>
    !input.model || providerSupportsModel(provider, input.model);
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
    if (offersModel(provider)) return true;
    const listsEveryModel = provider.models.length > 0 && provider.modelsIncomplete !== true;
    return !input.requireModelMatch && (checking || !listsEveryModel);
  });
  const offering = eligible.filter(offersModel);
  const matches = offering.length > 0 ? offering : eligible;
  if (matches.length === 0) return null;
  if (input.preferredInstanceId !== null) {
    const exact = matches.find((provider) => provider.instanceId === input.preferredInstanceId);
    if (exact) return exact;
  }
  return input.driver !== null || input.preferredInstanceId === null ? (matches[0] ?? null) : null;
}

/** Remaps a draft's model selection when the chosen host uses a different instance id for the same driver. */
export function resolveBalancedModelSelection(input: {
  readonly selection: ModelSelection;
  readonly sourceProviders: ReadonlyArray<ServerProvider>;
  readonly targetProviders: ReadonlyArray<ServerProvider>;
  readonly targetSettings?: ServerSettings | null | undefined;
  readonly targetProjectId: ProjectId | null;
}): ModelSelection {
  const sourceDriver =
    input.sourceProviders.find((provider) => provider.instanceId === input.selection.instanceId)
      ?.driver ?? null;
  const matched = findMatchingBalancedProvider({
    providers: input.targetProviders,
    settings: input.targetSettings,
    projectId: input.targetProjectId,
    preferredInstanceId: input.selection.instanceId,
    driver: sourceDriver,
    model: input.selection.model,
  });
  if (!matched || matched.instanceId === input.selection.instanceId) return input.selection;
  return { ...input.selection, instanceId: matched.instanceId };
}

/** `excluded` holds the machines the user keeps Auto off. */
export function hasSharedRepository(
  project: EnvironmentProject | null,
  projects: readonly EnvironmentProject[],
  excluded?: ReadonlySet<EnvironmentId>,
) {
  if (!project?.repositoryIdentity) return false;
  const key = repositoryGroupingKeyOf(project.repositoryIdentity);
  return projects.some(
    (other) =>
      other.environmentId !== project.environmentId &&
      !excluded?.has(other.environmentId) &&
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
  excluded?: ReadonlySet<EnvironmentId>;
  config: (id: EnvironmentId) => ServerConfig | null | undefined;
  read: (id: EnvironmentId, signal: AbortSignal) => Promise<HostResourcesSnapshot | null>;
}) {
  const identity = input.project.repositoryIdentity;
  const sourceDriver =
    input
      .config(input.project.environmentId)
      ?.providers.find((p) => p.instanceId === input.selection.instanceId)?.driver ?? null;
  const eligible = new Map<EnvironmentId, EnvironmentProject | null>();
  const consider = (id: EnvironmentId, project: EnvironmentProject | null) => {
    if (input.excluded?.has(id)) return;
    const config = input.config(id);
    if (!config) return;
    const provider = findMatchingBalancedProvider({
      providers: config.providers,
      settings: config.settings,
      projectId: project?.id ?? null,
      preferredInstanceId: input.selection.instanceId,
      driver: sourceDriver,
      model: input.selection.model,
      requireModelMatch: true,
    });
    if (!provider) return;
    if (!eligible.has(id)) eligible.set(id, project);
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
  const candidates = await readHostLoads({
    environmentIds: Array.from(eligible.keys()),
    read: input.read,
    alwaysOn: (id) => input.config(id)?.environment.alwaysOn,
    canStart: (load) => notReadyReason(load, input.now()) === null,
    now: input.now,
  });
  let attemptsLeft = MAX_SCRATCH_ATTEMPTS;
  for (const { environmentId } of rankLoadBalancedEnvironments(candidates, input.now())) {
    const project =
      eligible.get(environmentId) ??
      (attemptsLeft-- > 0
        ? await input.openScratch?.(environmentId, AbortSignal.timeout(SCRATCH_ATTEMPT_TIMEOUT_MS))
        : null);
    if (project) return project;
  }
  return null;
}
