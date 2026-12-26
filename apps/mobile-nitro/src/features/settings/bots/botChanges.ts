import { useAtomValue } from "@effect/atom-react";
import {
  botMutationDestination,
  botMutationView,
  planBotMutation,
  runBotMutationPlan,
  startBotMutationProgress,
  type BotMutationCredential,
  type BotMutationCredentials,
  type BotMutationDestination,
  type BotMutationPlanIssue,
  type BotMutationProgress,
  type BotMutationRequest,
  type BotMutationView,
} from "@t3tools/client-runtime/bot-mutations";
import {
  botMutationOperationIds,
  withoutBotMutationEnvironments,
} from "@t3tools/client-runtime/bot-mutation-environments";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { ScheduledTaskId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotMutationInput } from "@t3tools/contracts/botFleet";
import type { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as Atom from "effect/reactivity/Atom";
import { useEffect } from "react";

import { randomUUID, t3Platform } from "../../../platform/native.ts";
import { environmentPresentations } from "../../../state/environments.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { serverEnvironment } from "../../../state/server.ts";
import {
  BOT_CHANGES_FILE,
  decodeBotChangesFile,
  encodeBotChangesFile,
  newBotStepKeys,
  restoreSupersededBotChanges,
  supersedeBotChanges,
  type BotChange,
  type NewBotRequest,
} from "./botChanges.logic.ts";

/** Unfinished reviewed changes by plan ID, mirrored to one atomic cache file. */
const changesAtom = Atom.make<ReadonlyMap<string, BotChange>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:bot-changes"),
);
/** Changes that finished this session; kept in memory only, so their screen can show the result. */
const finishedAtom = Atom.make<ReadonlyMap<string, BotChange>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:bot-changes-finished"),
);
const runningAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:bot-changes-running"),
);
/**
 * Signing credentials by plan, in memory only and never written. Each is keyed by one step's
 * operation, so a secret entered for one destination is never sent to another.
 */
const credentialsAtom = Atom.make<ReadonlyMap<string, BotMutationCredentials>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:bot-change-credentials"),
);

const credentialsFor = (planId: string): BotMutationCredentials =>
  appAtomRegistry.get(credentialsAtom).get(planId) ?? new Map();

function setCredentials(planId: string, credentials: BotMutationCredentials | null): void {
  const next = new Map(appAtomRegistry.get(credentialsAtom));
  if (credentials === null || credentials.size === 0) next.delete(planId);
  else next.set(planId, credentials);
  appAtomRegistry.set(credentialsAtom, next);
}

/** Holds a re-entered signing secret for exactly one step of one plan until the app closes. */
export function setBotChangeCredential(
  planId: string,
  operationId: string,
  credential: BotMutationCredential,
): void {
  setCredentials(planId, new Map(credentialsFor(planId)).set(operationId, credential));
}

export function useBotChangeCredentials(planId: string): BotMutationCredentials {
  return useAtomValue(credentialsAtom, (all) => all.get(planId) ?? EMPTY_CREDENTIALS);
}

const EMPTY_CREDENTIALS: BotMutationCredentials = new Map();

let loaded: Promise<void> | undefined;

/** Reads saved changes once. Nothing is sent: a recovered change waits for an explicit retry. */
export function loadBotChanges(): Promise<void> {
  loaded ??= t3Platform()
    .readCacheFile(BOT_CHANGES_FILE)
    .catch(() => undefined)
    .then((raw) => {
      const restored = decodeBotChangesFile(raw);
      if (restored.length === 0) return;
      const next = new Map(appAtomRegistry.get(changesAtom));
      for (const change of restored) if (!next.has(change.planId)) next.set(change.planId, change);
      appAtomRegistry.set(changesAtom, next);
    });
  return loaded;
}

let writes: Promise<void> = Promise.resolve();

/** Serialized, and each write takes the newest state, so the file never moves backwards. */
function writeChanges(): Promise<void> {
  const write = writes
    .catch(() => undefined)
    .then(() =>
      t3Platform().writeCacheFile(
        BOT_CHANGES_FILE,
        encodeBotChangesFile(appAtomRegistry.get(changesAtom).values()),
      ),
    );
  writes = write;
  return write;
}

function setChange(change: BotChange): void {
  const next = new Map(appAtomRegistry.get(changesAtom));
  next.set(change.planId, change);
  appAtomRegistry.set(changesAtom, next);
}

async function dropChange(planId: string, finished?: BotChange): Promise<void> {
  await loadBotChanges();
  const next = new Map(appAtomRegistry.get(changesAtom));
  next.delete(planId);
  appAtomRegistry.set(changesAtom, next);
  setCredentials(planId, null);
  if (finished !== undefined) {
    const done = new Map(appAtomRegistry.get(finishedAtom));
    done.set(planId, finished);
    appAtomRegistry.set(finishedAtom, done);
  }
  await writeChanges();
}

function setRunning(planId: string, running: boolean): void {
  const next = new Set(appAtomRegistry.get(runningAtom));
  if (running) next.add(planId);
  else next.delete(planId);
  appAtomRegistry.set(runningAtom, next);
}

async function send(environmentId: EnvironmentId, input: BotMutationInput) {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.mutateBot,
    { environmentId, input },
    { reportFailure: false },
  );
  // Unknown outcome: the runner keeps the step sent and resends the same operation next time.
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

export type BotChangeRun =
  | { readonly kind: "ran"; readonly change: BotChange; readonly view: BotMutationView }
  /** This change, or one it corrects, is sending or moved on since review. */
  | { readonly kind: "busy" }
  /** Progress could not be written, so nothing more was sent. */
  | { readonly kind: "storage"; readonly change: BotChange | null }
  | { readonly kind: "issues"; readonly issues: readonly BotMutationPlanIssue[] };

/** Environments removed while a change was sending; its answers for them are never kept. */
const runningDrops = new Map<string, Set<EnvironmentId>>();

/** The change at `progress`, without trigger keys or secrets for hosts it no longer has. */
function prunedChange(change: BotChange, progress: BotMutationProgress): BotChange {
  if (progress.plan.hosts.length === change.progress.plan.hosts.length)
    return { ...change, progress };
  const operations = botMutationOperationIds(progress);
  const credentials = credentialsFor(change.planId);
  if (credentials.size > 0)
    setCredentials(
      change.planId,
      new Map([...credentials].filter(([operationId]) => operations.has(operationId))),
    );
  const { triggerKeys, ...rest } = change;
  return {
    ...rest,
    progress,
    ...(triggerKeys === undefined
      ? {}
      : {
          triggerKeys: Object.fromEntries(
            Object.entries(triggerKeys).filter(([operationId]) => operations.has(operationId)),
          ),
        }),
  };
}

/**
 * A removed environment takes its steps, answers, trigger keys and secrets out of every saved
 * change, in memory and in the file; other hosts keep theirs with the same operations. A change
 * left with no host is forgotten. Every write takes the newest state, so one write settles a race.
 */
export async function dropBotChangesEnvironment(environmentId: EnvironmentId): Promise<void> {
  for (const dropped of runningDrops.values()) dropped.add(environmentId);
  await loadBotChanges();
  const current = appAtomRegistry.get(changesAtom);
  const next = new Map(current);
  const done = new Map(appAtomRegistry.get(finishedAtom));
  let changed = false;
  for (const [planId, change] of current) {
    const progress = withoutBotMutationEnvironments(change.progress, [environmentId]);
    if (progress === change.progress) continue;
    changed = true;
    if (progress === null) {
      next.delete(planId);
      setCredentials(planId, null);
      continue;
    }
    const pruned = prunedChange(change, progress);
    if (!runningDrops.has(planId) && botMutationView(progress, []).complete) {
      next.delete(planId);
      setCredentials(planId, null);
      done.set(planId, pruned);
    } else next.set(planId, pruned);
  }
  if (!changed) return;
  appAtomRegistry.set(finishedAtom, done);
  appAtomRegistry.set(changesAtom, next);
  await writeChanges().catch(() => undefined);
}

async function run(
  change: BotChange,
  destinations: readonly BotMutationDestination[],
): Promise<BotChangeRun> {
  if (appAtomRegistry.get(runningAtom).has(change.planId)) return { kind: "busy" };
  setRunning(change.planId, true);
  const dropped = new Set<EnvironmentId>();
  runningDrops.set(change.planId, dropped);
  const retained = (progress: BotMutationProgress) =>
    withoutBotMutationEnvironments(progress, dropped);
  try {
    const result = await runBotMutationPlan(change.progress, {
      send: (environmentId, input) =>
        dropped.has(environmentId)
          ? Promise.reject(new Error("Environment removed"))
          : send(environmentId, input),
      destinations,
      credentials: credentialsFor(change.planId),
      persist: async (next) => {
        await loadBotChanges();
        const kept = retained(next);
        if (kept === null) return;
        setChange(prunedChange(change, kept));
        await writeChanges();
      },
    });
    const { saved } = result;
    const progress = retained(result.progress);
    if (progress === null) return { kind: "busy" };
    const next = prunedChange(change, progress);
    if (!saved) {
      setChange(next);
      return { kind: "storage", change: next };
    }
    const view = botMutationView(progress, destinations, credentialsFor(change.planId));
    if (view.complete) await dropChange(change.planId, next).catch(() => undefined);
    else setChange(next);
    return { kind: "ran", change: next, view };
  } finally {
    runningDrops.delete(change.planId);
    setRunning(change.planId, false);
  }
}

/**
 * Plans a reviewed request with fresh IDs, writes it before anything is sent, then sends what the
 * destinations allow. `newTriggerId` lets an editor keep its own draft IDs for created triggers.
 */
export async function submitBotChange(input: {
  readonly request: Omit<BotMutationRequest, "planId">;
  readonly label: string;
  readonly destinations: readonly BotMutationDestination[];
  readonly newTriggerId?: () => ScheduledTaskId;
  /** A New Bot request's trigger order, recorded so a restart can rebuild its correction. */
  readonly origins?: NewBotRequest["origins"];
  /**
   * The exact settled changes this one corrects, as read at review. They leave the file in the
   * same write that first records this change; if any moved on since, nothing is planned.
   */
  readonly supersedes?: readonly BotChange[];
}): Promise<BotChangeRun> {
  const planId = randomUUID();
  const planned = planBotMutation(
    { ...input.request, planId },
    {
      newOperationId: () => randomUUID(),
      newTriggerId: input.newTriggerId ?? (() => ScheduledTaskId.make(randomUUID())),
    },
  );
  if (!planned.ok) return { kind: "issues", issues: planned.issues };
  const triggerKeys =
    input.origins === undefined ? undefined : newBotStepKeys(planned.plan, input.origins);
  if (triggerKeys === null) return { kind: "issues", issues: [] };
  const change: BotChange = {
    planId,
    label: input.label,
    createdAt: Date.now(),
    progress: startBotMutationProgress(planned.plan),
    ...(triggerKeys === undefined ? {} : { triggerKeys }),
  };
  const superseded = input.supersedes ?? [];
  await loadBotChanges();
  const next = supersedeBotChanges({
    current: appAtomRegistry.get(changesAtom),
    change,
    superseded,
    running: appAtomRegistry.get(runningAtom),
    destinations: input.destinations,
  });
  if (next === null) return { kind: "busy" };
  setCredentials(planId, planned.credentials);
  appAtomRegistry.set(changesAtom, next);
  try {
    await writeChanges();
  } catch {
    appAtomRegistry.set(
      changesAtom,
      restoreSupersededBotChanges(appAtomRegistry.get(changesAtom), planId, superseded),
    );
    setCredentials(planId, null);
    await writeChanges().catch(() => undefined);
    return { kind: "storage", change: null };
  }
  for (const older of superseded) setCredentials(older.planId, null);
  // Removing a connection during the first write may have pruned this plan.
  const latest = appAtomRegistry.get(changesAtom).get(planId);
  if (!latest) return { kind: "busy" };
  return run(latest, input.destinations);
}

/** Resends only unresolved steps, with their own operations, against the destinations known now. */
export async function retryBotChange(
  planId: string,
  destinations: readonly BotMutationDestination[],
): Promise<BotChangeRun> {
  await loadBotChanges();
  const change = appAtomRegistry.get(changesAtom).get(planId);
  if (change === undefined) return { kind: "storage", change: null };
  return run(change, destinations);
}

/** The change a run left behind and how it stands, when it was planned at all. */
export function botChangeRunState(
  outcome: BotChangeRun,
  destinations: readonly BotMutationDestination[],
): { readonly change: BotChange; readonly view: BotMutationView } | null {
  if (outcome.kind === "ran") return { change: outcome.change, view: outcome.view };
  if (outcome.kind !== "storage" || outcome.change === null) return null;
  const { change } = outcome;
  return {
    change,
    view: botMutationView(change.progress, destinations, credentialsFor(change.planId)),
  };
}

/** Forgets a change on this device. Whatever a host already applied stays applied. */
export function discardBotChange(planId: string): Promise<void> {
  const done = new Map(appAtomRegistry.get(finishedAtom));
  if (done.delete(planId)) appAtomRegistry.set(finishedAtom, done);
  return dropChange(planId);
}

export function readBotChange(planId: string): BotChange | null {
  return appAtomRegistry.get(changesAtom).get(planId) ?? null;
}

export function useBotChanges(): ReadonlyMap<string, BotChange> {
  useEffect(() => {
    void loadBotChanges();
  }, []);
  return useAtomValue(changesAtom);
}

export function useBotChange(planId: string): {
  readonly change: BotChange | null;
  readonly finished: boolean;
  readonly running: boolean;
} {
  const changes = useBotChanges();
  const finished = useAtomValue(finishedAtom);
  const running = useAtomValue(runningAtom);
  const open = changes.get(planId);
  const done = finished.get(planId);
  return {
    change: open ?? done ?? null,
    finished: open === undefined && done !== undefined,
    running: running.has(planId),
  };
}

export interface BotChangeHost {
  readonly destination: BotMutationDestination;
  /** The host's live catalog, or null until it loads. */
  readonly catalog: ScheduledTaskListResult | null;
}

const changeHosts = Atom.family((key: string) =>
  Atom.make((get): readonly BotChangeHost[] =>
    (key === "" ? [] : (key.split("\n") as EnvironmentId[])).map((environmentId) => {
      const result = get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }));
      const catalog = result._tag === "Success" ? result.value : null;
      return {
        destination: botMutationDestination({
          environmentId,
          connected:
            get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected",
          canMutate: get(serverEnvironment.mutateBot.permissionAtom(environmentId)),
          catalog: catalog ?? undefined,
        }),
        catalog,
      };
    }),
  ).pipe(Atom.withLabel(`nitro:bot-change-hosts:${key}`)),
);

/**
 * Live connection, grant, feature version and catalog for the given hosts. Pass only hosts in the
 * current Settings scope: anything left out is held as unavailable and never sent.
 */
export function useBotChangeHosts(
  environmentIds: readonly EnvironmentId[],
): readonly BotChangeHost[] {
  return useAtomValue(changeHosts(changeHostsKey(environmentIds)));
}

/** The same hosts read now, for a decision made after a confirmation the user may sit on. */
export function readBotChangeHosts(
  environmentIds: readonly EnvironmentId[],
): readonly BotChangeHost[] {
  return appAtomRegistry.get(changeHosts(changeHostsKey(environmentIds)));
}

const changeHostsKey = (environmentIds: readonly EnvironmentId[]) =>
  [...new Set(environmentIds)].toSorted().join("\n");
