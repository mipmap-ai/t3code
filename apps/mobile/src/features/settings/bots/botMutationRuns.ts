import {
  botMutationPersister,
  botMutationView,
  encodeBotMutationProgress,
  loadBotMutations,
  runBotMutationPlan,
  type BotMutationCredential,
  type BotMutationCredentials,
  type BotMutationDestination,
  type BotMutationProgress,
  type BotMutationStorage,
} from "@t3tools/client-runtime/bot-mutations";
import type { BotMutationInput, EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../../../state/atom-registry";
import { expoBotMutationStorage } from "./botMutationStore";
import { applyNewBotProgress, type NewBotDraft } from "./botNewBot";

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

export type BotMutationRunOutcome = "ran" | "busy" | "storage_failed" | "missing";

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
  try {
    if (!entry.stored) {
      try {
        await storage.write(planId, encodeBotMutationProgress(entry.progress));
      } catch {
        setEntry(planId, (current) => ({ ...current, running: false, storageFailed: true }));
        return "storage_failed";
      }
      setEntry(planId, (current) => ({ ...current, stored: true }));
    }
    const run = await runBotMutationPlan(entry.progress, {
      send: send as Parameters<typeof runBotMutationPlan>[1]["send"],
      destinations,
      credentials: entry.credentials,
      persist: async (progress) => {
        await persist(progress);
        setEntry(planId, (current) => ({ ...current, progress }));
      },
    });
    setEntry(planId, (current) => ({
      ...current,
      progress: run.progress,
      running: false,
      storageFailed: !run.saved,
    }));
    linkNewBotProgress(run.progress, entry.origins);
    if (botMutationView(run.progress, destinations, entry.credentials).complete)
      await storage.remove(planId).catch(() => undefined);
    return run.saved ? "ran" : "storage_failed";
  } catch {
    setEntry(planId, (current) => ({ ...current, running: false }));
    return "busy";
  }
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
