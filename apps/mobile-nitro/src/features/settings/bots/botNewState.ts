import { useAtomValue } from "@effect/atom-react";
import { needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";

import { useMessages } from "../../../i18n/messages.ts";
import { randomUUID } from "../../../platform/native.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { serverEnvironment } from "../../../state/server.ts";
import { environmentProjects } from "../../../state/threads.ts";
import {
  emptyNewBotDraft,
  newBotHostStatus,
  type DraftSaveHolds,
  type NewBotHostStatus,
  type NewBotDraft,
  type NewBotHostContext,
  type NewBotHostDraft,
} from "./botChanges.logic.ts";
import { useBotChangeHosts, type BotChangeHost } from "./botChanges.ts";
import { useBotFleet } from "./botFleetState.ts";

/** In-memory New Bot drafts, kept across pushes and pops until saved or discarded. */
const draftsAtom = Atom.make<ReadonlyMap<string, NewBotDraft>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-bot-drafts"),
);
/** The draft each submitted plan came from, so a refused destination is corrected in place. */
const draftByPlan = new Map<string, string>();
/** Drafts with a Create in flight; outlives the Review screen so a reopened one cannot plan again. */
const savingDraftsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-bot-drafts-saving"),
);

export const newBotDraftSaves: DraftSaveHolds = {
  claim: (key) => {
    const current = appAtomRegistry.get(savingDraftsAtom);
    if (current.has(key)) return false;
    appAtomRegistry.set(savingDraftsAtom, new Set(current).add(key));
    return true;
  },
  release: (key) => {
    const next = new Set(appAtomRegistry.get(savingDraftsAtom));
    if (next.delete(key)) appAtomRegistry.set(savingDraftsAtom, next);
  },
};

export function isNewBotDraftSaving(key: string): boolean {
  return appAtomRegistry.get(savingDraftsAtom).has(key);
}

export function useNewBotDraftSaving(key: string): boolean {
  return useAtomValue(savingDraftsAtom, (saving) => saving.has(key));
}

export function createNewBotDraft(seed?: Omit<NewBotDraft, "key">): string {
  const key = randomUUID();
  const draft: NewBotDraft = seed ? { ...seed, key } : emptyNewBotDraft(key, randomUUID());
  const next = new Map(appAtomRegistry.get(draftsAtom));
  next.set(key, draft);
  appAtomRegistry.set(draftsAtom, next);
  return key;
}

export function readNewBotDraft(key: string): NewBotDraft | null {
  return appAtomRegistry.get(draftsAtom).get(key) ?? null;
}

export function updateNewBotDraft(key: string, update: (draft: NewBotDraft) => NewBotDraft): void {
  const current = appAtomRegistry.get(draftsAtom);
  const draft = current.get(key);
  if (draft === undefined) return;
  const next = new Map(current);
  next.set(key, update(draft));
  appAtomRegistry.set(draftsAtom, next);
}

export function dropNewBotDraft(key: string): void {
  const current = appAtomRegistry.get(draftsAtom);
  if (!current.has(key)) return;
  const next = new Map(current);
  next.delete(key);
  appAtomRegistry.set(draftsAtom, next);
  for (const [planId, draftKey] of draftByPlan) if (draftKey === key) draftByPlan.delete(planId);
}

export function useNewBotDraft(key: string): NewBotDraft | null {
  return useAtomValue(draftsAtom, (drafts) => drafts.get(key) ?? null);
}

export function linkPlanToDraft(planId: string, key: string): void {
  draftByPlan.set(planId, key);
}

export function plansForDraft(key: string): readonly string[] {
  return [...draftByPlan].filter(([, draftKey]) => draftKey === key).map(([planId]) => planId);
}

export function isNewBotDraftSubmitted(key: string): boolean {
  for (const draftKey of draftByPlan.values()) if (draftKey === key) return true;
  return false;
}

export function isNewBotDraftEmpty(draft: NewBotDraft): boolean {
  return (
    draft.name.trim() === "" &&
    draft.instructions.trim() === "" &&
    draft.hosts.length === 0 &&
    draft.triggers.length === 0 &&
    draft.created.length === 0
  );
}

export function draftForPlan(planId: string): string | null {
  const key = draftByPlan.get(planId);
  return key !== undefined && readNewBotDraft(key) !== null ? key : null;
}

export interface NewBotCandidate {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly status: NewBotHostStatus;
  /** The older single-environment editor can still create here. */
  readonly legacy: boolean;
  readonly projects: readonly EnvironmentProject[];
  readonly config: ServerConfig | null;
  readonly host: BotChangeHost | undefined;
}

const configsByHost = Atom.family((key: string) =>
  Atom.make((get) => {
    const configs = new Map<EnvironmentId, ServerConfig | null>();
    for (const id of key === "" ? [] : (key.split("\n") as EnvironmentId[]))
      configs.set(id, get(serverEnvironment.configValueAtom(id)));
    return configs;
  }).pipe(Atom.withLabel(`nitro:new-bot-configs:${key}`)),
);

function hostStatus(
  connected: boolean,
  config: ServerConfig | null,
  host: BotChangeHost | undefined,
): NewBotHostStatus {
  return newBotHostStatus({
    connected: connected && host?.destination.connected === true,
    outdated: needsBotHostUpdate(config?.environment),
    configLoaded: config !== null,
    canMutate: host?.destination.canMutate === true,
    catalog: host?.catalog ?? null,
  });
}

/** Pinned first, then the rest; archived projects are left out. */
export function newBotProjects(
  projects: readonly EnvironmentProject[],
  environmentId: EnvironmentId,
): readonly EnvironmentProject[] {
  return projects
    .filter((project) => project.environmentId === environmentId && project.archivedAt == null)
    .toSorted((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));
}

/** A destination's starting settings: its pinned or first project and that project's default model. */
export function defaultNewBotHost(candidate: NewBotCandidate): NewBotHostDraft {
  const project = candidate.projects[0] ?? null;
  return {
    environmentId: candidate.environmentId,
    projectId: project?.id ?? null,
    modelSelection: scheduledTaskDefaultModel(candidate.config, project),
    runtimeMode: "approval-required",
    cloudMode: "local",
  };
}

/**
 * Every environment in the Settings scope as a New Bot destination, with why it cannot take one,
 * and the live limits of each one that can.
 */
export function useNewBotHosts() {
  const m = useMessages();
  const { environments, creatable } = useBotFleet();
  const ids = environments.map((entry) => entry.environmentId);
  const hosts = useBotChangeHosts(ids);
  const configs = useAtomValue(configsByHost(ids.toSorted().join("\n")));
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const legacy = new Set(creatable.map((target) => target.environmentId));
  const candidates: readonly NewBotCandidate[] = environments.map((environment) => {
    const host = hosts.find(
      (entry) => entry.destination.environmentId === environment.environmentId,
    );
    const config = configs.get(environment.environmentId) ?? null;
    return {
      environmentId: environment.environmentId,
      label: environment.label,
      status: hostStatus(environment.connected, config, host),
      legacy: legacy.has(environment.environmentId),
      projects: newBotProjects(allProjects, environment.environmentId),
      config,
      host,
    };
  });
  const contexts = new Map<EnvironmentId, NewBotHostContext>();
  for (const candidate of candidates) {
    if (candidate.status !== "ready") continue;
    const config = candidate.config;
    contexts.set(candidate.environmentId, {
      timeZone: candidate.host?.catalog?.timeZone,
      offersOnce: config?.environment.capabilities.oneTimeSchedules === true,
      webhookDenial: managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m),
      cloud: candidate.host?.catalog?.botFeatures?.cloud === true,
      projectIds: new Set(candidate.projects.map((project) => project.id)),
      runtimeMode: (mode) => clampManagedRuntimeMode(config?.managedPolicy, mode) ?? mode,
    });
  }
  return {
    candidates,
    contexts,
    destinations: hosts.map((host) => host.destination),
  };
}
