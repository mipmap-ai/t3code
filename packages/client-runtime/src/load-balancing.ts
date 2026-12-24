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
import { isScratchProject } from "./state/projects.ts";
import type { EnvironmentProject } from "./state/models.ts";

// Mirrors the server's placement-history half-life: history counts fully once it spans one.
const HISTORY_FULL_TRUST_MS = 20 * 60_000;
const HISTORY_SHARE = 0.4;
// An often offline machine can leave mid-task, so its free capacity counts a quarter: an identical
// machine that stays online wins until it is about half busy on both CPU and memory.
const OFTEN_OFFLINE_WEIGHT = 1 / 4;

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

function isFreshSample(resources: HostResourcesSnapshot | null, sampledAt: number, now: number) {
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

/**
 * Picks the machine with the best score among those ready to start work now.
 * Callers supply only connected machines hosting the project and selected provider.
 */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<LoadBalancingCandidate>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  for (const candidate of candidates) {
    const { environmentId, resources, receivedAt } = candidate;
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    if (
      !resources ||
      !isFreshSample(resources, sampledAt, now) ||
      resources.autopilot?.critical ||
      resources.cpuUtilization === null ||
      resources.cpuUtilization >= 0.95 ||
      resources.totalMemoryBytes <= 0 ||
      resources.cpuCount <= 0 ||
      resources.availableMemoryBytes / resources.totalMemoryBytes <= 0.05 ||
      isDiskAlmostFull(resources)
    ) {
      continue;
    }
    const score = placementScore(candidate);
    if (score > bestScore) {
      selected = environmentId;
      bestScore = score;
    }
  }
  return selected;
}

/** Compares by the first entry that differs. */
function compareRanks(left: ReadonlyArray<number>, right: ReadonlyArray<number>) {
  const index = left.findIndex((value, position) => value !== right[position]);
  return index === -1 ? 0 : left[index]! - right[index]!;
}

/**
 * When every eligible machine is momentarily constrained, critical, or slow to answer telemetry,
 * pick the least-loaded eligible host so the run can queue in Autopilot instead of blocking send.
 * A nearly full disk ranks last: a run waits for a busy host, but fails on a full one.
 */
export function chooseFallbackLoadBalancedEnvironment(
  candidates: ReadonlyArray<LoadBalancingCandidate>,
  now: number,
): string | null {
  const ready = chooseLoadBalancedEnvironment(candidates, now);
  if (ready !== null) return ready;
  let selected: string | null = null;
  let bestRank: ReadonlyArray<number> | null = null;
  for (const candidate of candidates) {
    const { environmentId, resources, receivedAt, alwaysOn } = candidate;
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    const hasDiskSpace = isDiskAlmostFull(resources) ? 0 : 1;
    const fresh = isFreshSample(resources, sampledAt, now) ? 1 : 0;
    const notCritical = resources?.autopilot?.critical ? 0 : 1;
    // Only a tie-break: every score is 0 when no machine sent telemetry.
    const stays = alwaysOn !== false ? 1 : 0;
    const rank = [hasDiskSpace, fresh, notCritical, placementScore(candidate), stays];
    if (bestRank === null || compareRanks(rank, bestRank) > 0) {
      selected = environmentId;
      bestRank = rank;
    }
  }
  return selected;
}

function providerSupportsModel(provider: ServerProvider, model: string): boolean {
  return provider.models.some((m) => m.slug === model || m.aliases?.includes(model));
}

/**
 * Finds an eligible provider on a candidate host: prefers the exact instance id, then falls back
 * to another enabled instance of the same driver (e.g. a proxy-backed instance on another host).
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
  const eligible = input.providers.filter((provider) => {
    const enabled = input.settings
      ? resolveReportedProviderEnabled(input.settings, input.projectId, provider)
      : provider.enabled;
    if (
      !enabled ||
      !provider.installed ||
      provider.status === "error" ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable"
    ) {
      return false;
    }
    if (input.driver !== null && provider.driver !== input.driver) return false;
    if (input.model && (input.requireModelMatch || provider.models.length > 0)) {
      return providerSupportsModel(provider, input.model);
    }
    return true;
  });
  if (eligible.length === 0) return null;
  if (input.preferredInstanceId !== null) {
    const exact = eligible.find((provider) => provider.instanceId === input.preferredInstanceId);
    if (exact) return exact;
  }
  return input.driver !== null || input.preferredInstanceId === null ? (eligible[0] ?? null) : null;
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

export function hasSharedRepository(
  project: EnvironmentProject | null,
  projects: readonly EnvironmentProject[],
) {
  if (!project?.repositoryIdentity) return false;
  const key = repositoryGroupingKeyOf(project.repositoryIdentity);
  return projects.some(
    (other) =>
      other.environmentId !== project.environmentId &&
      other.archivedAt == null &&
      other.repositoryIdentity != null &&
      repositoryGroupingKeyOf(other.repositoryIdentity) === key,
  );
}

/** Repository drafts require a verified copy. Scratch drafts use the chosen host’s own folder. */
export async function pickBalancedProject(input: {
  now: () => number;
  project: EnvironmentProject;
  openScratch?: (id: EnvironmentId) => Promise<EnvironmentProject | null>;
  projects: readonly EnvironmentProject[];
  selection: ModelSelection;
  connected: ReadonlySet<EnvironmentId>;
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
  const candidates = await Promise.all(
    Array.from(eligible.keys(), async (environmentId) => ({
      environmentId,
      resources: await input.read(environmentId, AbortSignal.timeout(5000)).catch(() => null),
      receivedAt: input.now(),
      alwaysOn: input.config(environmentId)?.environment.alwaysOn,
    })),
  );
  const chosen = chooseFallbackLoadBalancedEnvironment(candidates, input.now());
  const id = candidates.find((c) => c.environmentId === chosen)?.environmentId;
  return id ? (eligible.get(id) ?? input.openScratch?.(id) ?? null) : null;
}
