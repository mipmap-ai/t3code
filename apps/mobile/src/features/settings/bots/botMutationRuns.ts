import {
  botMutationPersister,
  botMutationView,
  decodeBotMutationProgress,
  encodeBotMutationProgress,
  loadBotMutations,
  planBotMutation,
  runBotMutationPlan,
  startBotMutationProgress,
  type BotMutationCredential,
  type BotMutationCredentials,
  type BotMutationDestination,
  type BotMutationPlannedStep,
  type BotMutationProgress,
  type BotMutationStorage,
} from "@t3tools/client-runtime/bot-mutations";
import {
  botMutationOperationIds,
  withoutBotMutationEnvironments,
} from "@t3tools/client-runtime/bot-mutation-environments";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  BotMutationInput,
  BotMutationResult,
  BotMutationStep,
} from "@t3tools/contracts/botFleet";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../../state/atom-registry";
import { exactHostTriggerRequest } from "./botGuardedTriggers";
import { expoBotMutationStorage } from "./botMutationStore";
import {
  applyNewBotProgress,
  newBotDraftFromProgress,
  newBotHasChanges,
  type NewBotCloudMode,
  type NewBotDraft,
} from "./botNewBot";

/** A reviewed plan this client is saving or has left unfinished. */
export interface BotMutationEntry {
  readonly progress: BotMutationProgress;
  /** Signing secrets by operation id. Memory only: never stored, re-entered after a restart. */
  readonly credentials: BotMutationCredentials;
  readonly running: boolean;
  /** New Bot trigger keys by operation id; absent for removals and plans recovered from disk. */
  readonly origins?: ReadonlyMap<string, string>;
  /** Written to disk at least once, so a restart can find it. */
  readonly stored: boolean;
  /** The last run stopped because progress could not be saved on this device. */
  readonly storageFailed: boolean;
  readonly recovered: boolean;
}

export interface NewBotSession {
  readonly draft: NewBotDraft;
  /** The reviewed plan being saved for this draft; the draft is read-only while one is set. */
  readonly planId: string | null;
  /**
   * The refused plan this draft corrects. Its stored file stays until the corrected plan is
   * stored, so a restart in between still finds what the hosts already applied.
   */
  readonly supersedes?: string;
}

export const newBotSessionAtom = Atom.make<NewBotSession | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("bot-mutations:new-bot"),
);

export const botMutationsAtom = Atom.make<ReadonlyMap<string, BotMutationEntry>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("bot-mutations:plans"),
);

let storage: BotMutationStorage = expoBotMutationStorage;
/** Tests swap the document store for memory. */
export function setBotMutationStorageForTests(next: BotMutationStorage) {
  storage = next;
  recovery = null;
}

export const readNewBotSession = () => appAtomRegistry.get(newBotSessionAtom);
export const setNewBotSession = (session: NewBotSession | null) =>
  appAtomRegistry.set(newBotSessionAtom, session);
export const updateNewBotDraft = (update: (draft: NewBotDraft) => NewBotDraft) => {
  const session = readNewBotSession();
  if (session === null || session.planId !== null) return;
  setNewBotSession({ ...session, draft: update(session.draft) });
};

export const readBotMutation = (planId: string) =>
  appAtomRegistry.get(botMutationsAtom).get(planId);

function setEntry(planId: string, update: (entry: BotMutationEntry) => BotMutationEntry | null) {
  const current = appAtomRegistry.get(botMutationsAtom);
  const entry = current.get(planId);
  if (entry === undefined) return;
  const next = new Map(current);
  const updated = update(entry);
  if (updated === null) next.delete(planId);
  else next.set(planId, updated);
  appAtomRegistry.set(botMutationsAtom, next);
}

/** Holds a freshly reviewed plan in memory. Nothing is written or sent until the user saves. */
export function startBotMutation(
  progress: BotMutationProgress,
  credentials: BotMutationCredentials,
  origins?: ReadonlyMap<string, string>,
) {
  const next = new Map(appAtomRegistry.get(botMutationsAtom));
  next.set(progress.plan.planId, {
    progress,
    credentials,
    running: false,
    ...(origins ? { origins } : {}),
    stored: false,
    storageFailed: false,
    recovered: false,
  });
  appAtomRegistry.set(botMutationsAtom, next);
}

export function setBotMutationCredential(
  planId: string,
  operationId: string,
  credential: BotMutationCredential | null,
) {
  setEntry(planId, (entry) => {
    const credentials = new Map(entry.credentials);
    if (credential === null) credentials.delete(operationId);
    else credentials.set(operationId, credential);
    return { ...entry, credentials };
  });
}

let recovery: Promise<void> | null = null;

/**
 * Reads unfinished plans from disk once per launch. Nothing is sent: each one waits for the user
 * to open it and press Retry, and only hosts in the current scope can be reached then.
 */
export function recoverBotMutations(): Promise<void> {
  recovery ??= (async () => {
    const loaded = await loadBotMutations(storage);
    const next = new Map(appAtomRegistry.get(botMutationsAtom));
    for (const progress of loaded.progress)
      if (!next.has(progress.plan.planId))
        next.set(progress.plan.planId, {
          progress,
          credentials: new Map(),
          running: false,
          stored: true,
          storageFailed: false,
          recovered: true,
        });
    appAtomRegistry.set(botMutationsAtom, next);
    // Files that do not decode cleanly are never partly recovered.
    await Promise.all(
      loaded.invalid.map((planId) => storage.remove(planId).catch(() => undefined)),
    );
  })().catch(() => {
    recovery = null;
  });
  return recovery;
}

function linkNewBotProgress(progress: BotMutationProgress, origins?: ReadonlyMap<string, string>) {
  const session = readNewBotSession();
  if (origins === undefined || session?.planId !== progress.plan.planId) return;
  setNewBotSession({ ...session, draft: applyNewBotProgress(session.draft, progress, origins) });
}

/** Once a corrected plan is on disk, the refused plan it replaces is no longer needed. */
async function retireSupersededPlan(planId: string) {
  const session = readNewBotSession();
  if (session?.planId !== planId || session.supersedes === undefined) return;
  const { supersedes, ...rest } = session;
  await storage.remove(supersedes).catch(() => undefined);
  setEntry(supersedes, () => null);
  setNewBotSession(rest);
}

export type BotMutationRunOutcome = "ran" | "busy" | "storage_failed" | "missing";

/** Environments removed while a plan was sending. The run owns that plan's file until it stops. */
const runningDrops = new Map<string, Set<EnvironmentId>>();

/** The entry at `progress`, without the credentials and trigger keys of hosts it no longer has. */
function prunedEntry(entry: BotMutationEntry, progress: BotMutationProgress): BotMutationEntry {
  if (progress.plan.hosts.length === entry.progress.plan.hosts.length)
    return { ...entry, progress };
  const operations = botMutationOperationIds(progress);
  const keep = <V>(map: ReadonlyMap<string, V>) =>
    new Map([...map].filter(([operationId]) => operations.has(operationId)));
  return {
    ...entry,
    progress,
    credentials: keep(entry.credentials),
    ...(entry.origins ? { origins: keep(entry.origins) } : {}),
  };
}

function forgetPlan(planId: string) {
  setEntry(planId, () => null);
  const session = readNewBotSession();
  if (session?.planId === planId) setNewBotSession({ ...session, planId: null });
}

/**
 * Saves the plan's progress before anything is sent, then sends what the gates allow. Every
 * answer is written to disk before the next send; a finished plan's file is removed.
 */
export async function runBotMutation(
  planId: string,
  destinations: readonly BotMutationDestination[],
  send: (environmentId: EnvironmentId, input: BotMutationInput) => Promise<unknown>,
): Promise<BotMutationRunOutcome> {
  const entry = readBotMutation(planId);
  if (entry === undefined) return "missing";
  if (entry.running) return "busy";
  setEntry(planId, (current) => ({ ...current, running: true, storageFailed: false }));
  const persist = botMutationPersister(storage);
  const dropped = new Set<EnvironmentId>();
  runningDrops.set(planId, dropped);
  const retained = (progress: BotMutationProgress) =>
    withoutBotMutationEnvironments(progress, dropped);
  // A removal during a write can be overtaken by it, so the file is rewritten until none arrive.
  const settle = async (progress: BotMutationProgress, saved: boolean) => {
    let kept = retained(progress);
    for (let seen = 0; seen !== dropped.size;) {
      seen = dropped.size;
      kept = retained(progress);
      if (kept === null) await storage.remove(planId).catch(() => undefined);
      else if (saved)
        saved = await persist(kept).then(
          () => true,
          () => false,
        );
    }
    runningDrops.delete(planId);
    return { kept, saved };
  };
  try {
    if (!entry.stored) {
      try {
        await storage.write(planId, encodeBotMutationProgress(entry.progress));
      } catch {
        runningDrops.delete(planId);
        setEntry(planId, (current) => ({ ...current, running: false, storageFailed: true }));
        return "storage_failed";
      }
      setEntry(planId, (current) => ({ ...current, stored: true }));
      await retireSupersededPlan(planId);
    }
    const run = await runBotMutationPlan(entry.progress, {
      send: ((environmentId, input) =>
        dropped.has(environmentId)
          ? Promise.reject(new Error("Environment removed"))
          : send(environmentId, input)) as Parameters<typeof runBotMutationPlan>[1]["send"],
      destinations,
      credentials: entry.credentials,
      persist: async (progress) => {
        const kept = retained(progress);
        if (kept === null) return;
        await persist(kept);
        setEntry(planId, (current) => {
          const latest = retained(progress);
          return latest === null ? null : prunedEntry(current, latest);
        });
      },
    });
    const { kept: progress, saved } = await settle(run.progress, run.saved);
    if (progress === null) {
      forgetPlan(planId);
      return "missing";
    }
    setEntry(planId, (current) => ({
      ...prunedEntry(current, progress),
      running: false,
      storageFailed: !saved,
    }));
    const latest = readBotMutation(planId) ?? entry;
    linkNewBotProgress(progress, latest.origins);
    if (botMutationView(progress, destinations, latest.credentials).complete)
      await storage.remove(planId).catch(() => undefined);
    return saved ? "ran" : "storage_failed";
  } catch {
    const { kept } = await settle(readBotMutation(planId)?.progress ?? entry.progress, true);
    if (kept === null) forgetPlan(planId);
    else setEntry(planId, (current) => ({ ...current, running: false }));
    return "busy";
  }
}

/**
 * A removed environment takes its steps, answers and secrets out of every stored plan, here and
 * on disk; other hosts keep theirs with the same operations. Plans left with no host are forgotten.
 */
export async function dropBotMutationEnvironment(environmentId: EnvironmentId) {
  for (const dropped of runningDrops.values()) dropped.add(environmentId);
  await recoverBotMutations();
  // Memory first, in one pass, so a run started meanwhile already sends the pruned plan.
  const files = new Map<string, BotMutationProgress | null>();
  for (const [planId, entry] of appAtomRegistry.get(botMutationsAtom)) {
    const progress = withoutBotMutationEnvironments(entry.progress, [environmentId]);
    if (progress === entry.progress) continue;
    if (progress === null) forgetPlan(planId);
    else setEntry(planId, (current) => prunedEntry(current, progress));
    if (entry.stored && !runningDrops.has(planId)) files.set(planId, progress);
  }
  const memory = appAtomRegistry.get(botMutationsAtom);
  // A launch whose recovery failed has not read these into memory.
  for (const planId of await storage.list().catch(() => [])) {
    if (memory.has(planId) || files.has(planId)) continue;
    const text = await storage.read(planId).catch(() => null);
    const stored = text === null ? null : decodeBotMutationProgress(text);
    const progress = stored && withoutBotMutationEnvironments(stored, [environmentId]);
    if (stored !== null && progress !== stored) files.set(planId, progress);
  }
  for (const [planId, progress] of files)
    await (
      progress === null || botMutationView(progress, []).complete
        ? storage.remove(planId)
        : botMutationPersister(storage)(progress)
    ).catch(() => undefined);
}

/** Forgets a plan here and on disk. What hosts already applied stays applied. */
export async function discardBotMutation(planId: string) {
  const entry = readBotMutation(planId);
  if (entry?.running) return false;
  await storage.remove(planId).catch(() => undefined);
  setEntry(planId, () => null);
  const session = readNewBotSession();
  if (session?.planId === planId) setNewBotSession({ ...session, planId: null });
  return true;
}

export type NewBotCorrection = "opened" | "draft_open" | "draft_saving" | "unavailable";

/**
 * Opens New Bot to fix the refused steps of a create plan. The live draft is used when this
 * device still holds it; after a restart the draft is rebuilt from the stored plan and answers.
 * Another unsaved draft is never replaced without `replace`, and one being saved never is.
 */
export function correctNewBotMutation(
  planId: string,
  fallback: { readonly name: string; readonly cloudMode: NewBotCloudMode },
  options?: { readonly replace?: boolean },
): NewBotCorrection {
  const entry = readBotMutation(planId);
  if (entry === undefined || entry.running) return "unavailable";
  const session = readNewBotSession();
  if (session?.planId === planId && entry.origins !== undefined) {
    // Applied steps are already recorded in the live draft.
    setNewBotSession({ draft: session.draft, planId: null, supersedes: planId });
    return "opened";
  }
  if (session !== null && session.supersedes !== planId) {
    if (session.planId !== null) return "draft_saving";
    if (newBotHasChanges(session.draft) && options?.replace !== true) return "draft_open";
  }
  const draft = newBotDraftFromProgress(entry.progress, fallback);
  if (draft === null) return "unavailable";
  setNewBotSession({ draft, planId: null, supersedes: planId });
  return "opened";
}

/** A stored exact-host trigger change with this same step that has no answer yet. */
function unansweredExactHostPlan(environmentId: EnvironmentId, planned: BotMutationPlannedStep) {
  const shape = canonical({ step: planned.step, credential: planned.credential });
  for (const entry of appAtomRegistry.get(botMutationsAtom).values()) {
    const [host, ...others] = entry.progress.plan.hosts;
    const [step, ...more] = host?.steps ?? [];
    if (host?.environmentId !== environmentId || others.length > 0 || step === undefined) continue;
    if (more.length > 0 || entry.progress.records.get(step.operationId)?.status === "answered")
      continue;
    if (canonical({ step: step.step, credential: step.credential }) === shape)
      return { planId: entry.progress.plan.planId, operationId: step.operationId };
  }
  return null;
}

const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : 1)))
      : inner,
  );

export type ExactHostTriggerRun =
  | { readonly kind: "answered"; readonly result: BotMutationResult }
  /** Sent without an answer: kept on disk under unfinished changes, and resent as the same operation. */
  | { readonly kind: "uncertain"; readonly planId: string }
  | { readonly kind: "not_sent"; readonly reason: "storage" | "busy" | "held" | "invalid" };

/**
 * One guarded trigger write from the exact-host editor, through the shared runner and the stored
 * codec. An earlier unanswered send of the same change is resumed with its operation id, even
 * after the editor closed or the app restarted, so a write the host made comes back as its receipt.
 * Answered and never-sent changes leave nothing behind.
 */
export async function runExactHostTrigger(input: {
  readonly environmentId: EnvironmentId;
  readonly step: BotMutationStep;
  readonly cloudAny: boolean;
  readonly destination: BotMutationDestination;
  readonly send: (environmentId: EnvironmentId, input: BotMutationInput) => Promise<unknown>;
  readonly newId: () => string;
}): Promise<ExactHostTriggerRun> {
  await recoverBotMutations();
  const built = exactHostTriggerRequest({
    planId: input.newId(),
    environmentId: input.environmentId,
    step: input.step,
    cloudAny: input.cloudAny,
  });
  if (built === null) return { kind: "not_sent", reason: "invalid" };
  const planned = planBotMutation(built.request, { ...built.ids, newOperationId: input.newId });
  const fresh = planned.ok ? planned.plan.hosts[0]?.steps[0] : undefined;
  if (!planned.ok || fresh === undefined) return { kind: "not_sent", reason: "invalid" };
  const credential = planned.credentials.get(fresh.operationId);
  const earlier = unansweredExactHostPlan(input.environmentId, fresh);
  const planId = earlier?.planId ?? planned.plan.planId;
  const operationId = earlier?.operationId ?? fresh.operationId;
  if (earlier === null)
    startBotMutation(startBotMutationProgress(planned.plan), planned.credentials);
  else if (credential !== undefined) setBotMutationCredential(planId, operationId, credential);
  const outcome = await runBotMutation(planId, [input.destination], input.send);
  const record = readBotMutation(planId)?.progress.records.get(operationId);
  if (record?.status === "sent") return { kind: "uncertain", planId };
  if (outcome === "busy" && earlier !== null && record === undefined)
    return { kind: "not_sent", reason: "busy" };
  await discardBotMutation(planId);
  if (record?.status === "answered") return { kind: "answered", result: record.result };
  return {
    kind: "not_sent",
    reason: outcome === "storage_failed" ? "storage" : outcome === "busy" ? "busy" : "held",
  };
}
