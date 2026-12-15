import {
  repositoryGroupingKeyOf,
  resolveProjectProviderInstanceEnabled,
  type EnvironmentId,
  type HostResourcesSnapshot,
  type ModelSelection,
  type ServerConfig,
} from "@t3tools/contracts";
import { isScratchProject } from "./state/projects.ts";
import type { EnvironmentProject } from "./state/models.ts";

/** Callers supply only connected machines hosting the project and selected provider. */
export function chooseLoadBalancedEnvironment(
  candidates: ReadonlyArray<{
    environmentId: string;
    resources: HostResourcesSnapshot | null;
    /** Client receipt time avoids comparing clocks on different machines. */
    receivedAt?: number;
    weight: number;
    /** The environment descriptor's `alwaysOn`. */
    alwaysOn?: boolean | undefined;
  }>,
  now: number,
): string | null {
  let selected: string | null = null;
  let bestScore = 0;
  // A machine that is often offline can leave in the middle of the work it is given.
  let selectedStays = false;
  for (const { environmentId, resources, receivedAt, weight, alwaysOn } of candidates) {
    const sampledAt = receivedAt ?? resources?.sampledAt ?? 0;
    if (
      !resources ||
      !Number.isFinite(weight) ||
      weight <= 0 ||
      now - sampledAt > 15_000 ||
      sampledAt > now + 5_000 ||
      resources.autopilot?.critical ||
      resources.cpuUtilization === null ||
      resources.cpuUtilization >= 0.95 ||
      resources.totalMemoryBytes <= 0 ||
      resources.cpuCount <= 0
    ) {
      continue;
    }
    const memoryAvailable = resources.availableMemoryBytes / resources.totalMemoryBytes;
    if (memoryAvailable <= 0.05) continue;
    const load = resources.autopilot;
    const backlog = load ? (load.running + load.parked) / Math.max(1, load.capacity) : 0;
    const score =
      (weight * resources.cpuCount * (1 - resources.cpuUtilization) * memoryAvailable) /
      ((1 + backlog) * (load?.constrained ? 2 : 1));
    const stays = alwaysOn !== false;
    if (stays === selectedStays ? score > bestScore : stays) {
      selected = environmentId;
      bestScore = score;
      selectedStays = stays;
    }
  }
  return selected;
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
  const eligible = new Map<EnvironmentId, EnvironmentProject | null>();
  const consider = (id: EnvironmentId, project: EnvironmentProject | null) => {
    const config = input.config(id);
    const provider = config?.providers.find((p) => p.instanceId === input.selection.instanceId);
    if (
      !config ||
      !provider ||
      !provider.installed ||
      !provider.models.some(
        (m) => m.slug === input.selection.model || m.aliases?.includes(input.selection.model),
      ) ||
      provider.status === "error" ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable" ||
      !resolveProjectProviderInstanceEnabled(
        config.settings,
        project?.id ?? null,
        provider.instanceId,
      )
    )
      return;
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
      weight: 1,
    })),
  );
  const chosen = chooseLoadBalancedEnvironment(candidates, input.now());
  const id = candidates.find((c) => c.environmentId === chosen)?.environmentId;
  return id ? (eligible.get(id) ?? input.openScratch?.(id) ?? null) : null;
}
