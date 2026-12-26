import {
  botMutationView,
  decodeBotMutationProgress,
  encodeBotMutationProgress,
  loadBotMutations,
  runBotMutationPlan,
  type BotMutationCredential,
  type BotMutationCredentials,
  type BotMutationProgress,
  type BotMutationRunOptions,
  type BotMutationStorage,
} from "@t3tools/client-runtime/bot-mutations";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useSyncExternalStore } from "react";

const PREFIX = "t3code:bot-mutation:v1:";

/** One key per reviewed plan, written only through the shared recovery codec. */
function webBotMutationStorage(storage: Storage): BotMutationStorage {
  return {
    read: async (planId) => storage.getItem(PREFIX + planId),
    write: async (planId, encoded) => storage.setItem(PREFIX + planId, encoded),
    remove: async (planId) => storage.removeItem(PREFIX + planId),
    list: async () => {
      const ids: string[] = [];
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index);
        if (key?.startsWith(PREFIX)) ids.push(key.slice(PREFIX.length));
      }
      return ids;
    },
  };
}

// A trigger row owns its first attempt. Only unresolved work needs a recovery panel.
export const TRIGGER_ROW_ACTION = Symbol("trigger row action");

export interface BotMutationEntry {
  readonly progress: BotMutationProgress;
  /** In memory only; re-entered per destination after a restart. */
  readonly credentials: BotMutationCredentials;
  readonly running: boolean;
  /** Progress could not be saved, so the run stopped before sending more. */
  readonly saveFailed: boolean;
  /** Loaded from storage rather than started in this session. */
  readonly recovered: boolean;
  /** The editor state that produced the plan, kept in memory to correct refused steps. */
  readonly context: unknown;
}

export type BotMutationSend = BotMutationRunOptions["send"];
export type BotMutationRunInput = Pick<BotMutationRunOptions, "send" | "destinations">;

/** The plan without one environment; null when nothing would be left. */
export function withoutEnvironment(
  progress: BotMutationProgress,
  environmentId: EnvironmentId,
): BotMutationProgress | null {
  const hosts = progress.plan.hosts.filter((host) => host.environmentId !== environmentId);
  if (hosts.length === 0) return null;
  const operations = new Set(hosts.flatMap((host) => host.steps.map((step) => step.operationId)));
  return {
    plan: { ...progress.plan, hosts },
    records: new Map([...progress.records].filter(([operationId]) => operations.has(operationId))),
  };
}

/**
 * Reviewed Bot changes that may still have steps to send, shared by every Bots surface. Progress
 * is written before each send and after each answer; finished or discarded plans are removed.
 */
export function createBotMutationStore(storage: BotMutationStorage) {
  let entries: ReadonlyMap<string, BotMutationEntry> = new Map();
  let loaded: Promise<void> | null = null;
  // A connection can be removed while another host is still saving this plan.
  const runningDrops = new Map<string, Set<EnvironmentId>>();
  const listeners = new Set<() => void>();

  const set = (next: ReadonlyMap<string, BotMutationEntry>) => {
    entries = next;
    for (const listener of listeners) listener();
  };
  const update = (planId: string, change: (entry: BotMutationEntry) => BotMutationEntry | null) => {
    const current = entries.get(planId);
    if (!current) return;
    const next = new Map(entries);
    const value = change(current);
    if (value === null) next.delete(planId);
    else next.set(planId, value);
    set(next);
  };

  const load = () => {
    loaded ??= (async () => {
      const { progress, invalid } = await loadBotMutations(storage);
      // A record this client cannot fully decode is never partly recovered.
      await Promise.all(invalid.map((planId) => storage.remove(planId)));
      const next = new Map(entries);
      for (const item of progress) {
        if (botMutationView(item, []).complete) {
          await storage.remove(item.plan.planId);
          continue;
        }
        if (!next.has(item.plan.planId))
          next.set(item.plan.planId, {
            progress: item,
            credentials: new Map(),
            running: false,
            saveFailed: false,
            recovered: true,
            context: undefined,
          });
      }
      set(next);
    })().catch(() => undefined);
    return loaded;
  };

  /** Stores the reviewed plan before anything is sent. */
  const begin = async (
    progress: BotMutationProgress,
    credentials: BotMutationCredentials,
    context?: unknown,
  ) => {
    await load();
    await storage.write(progress.plan.planId, encodeBotMutationProgress(progress));
    set(
      new Map(entries).set(progress.plan.planId, {
        progress,
        credentials,
        running: false,
        saveFailed: false,
        recovered: false,
        context,
      }),
    );
  };

  /**
   * Sends what the gates allow and resolves with the newest progress. A finished plan leaves
   * storage and memory; anything unresolved stays for an explicit retry.
   */
  const run = async (
    planId: string,
    input: BotMutationRunInput,
  ): Promise<BotMutationProgress | null> => {
    const entry = entries.get(planId);
    if (!entry || entry.running) return null;
    const dropped = new Set<EnvironmentId>();
    runningDrops.set(planId, dropped);
    const retained = (next: BotMutationProgress) => {
      let current: BotMutationProgress | null = next;
      for (const id of dropped) {
        current = withoutEnvironment(current, id);
        if (!current) return null;
      }
      return current;
    };
    update(planId, (value) => ({ ...value, running: true, saveFailed: false }));
    let progress = entry.progress;
    let saveFailed = false;
    try {
      const result = await runBotMutationPlan(entry.progress, {
        ...input,
        send: async (id, request) => {
          if (dropped.has(id)) throw new Error("Environment removed");
          return input.send(id, request);
        },
        credentials: entry.credentials,
        persist: async (next) => {
          const kept = retained(next);
          if (!kept) return;
          await storage.write(planId, encodeBotMutationProgress(kept));
          update(planId, (value) => {
            const current = retained(next);
            return current ? { ...value, progress: current } : null;
          });
        },
      });
      progress = result.progress;
      saveFailed = !result.saved;
    } catch {
      progress = entries.get(planId)?.progress ?? progress;
    } finally {
      runningDrops.delete(planId);
    }
    const kept = retained(progress);
    if (!kept) return null;
    progress = kept;
    if (!saveFailed && botMutationView(progress, []).complete) {
      await storage.remove(planId).catch(() => undefined);
      update(planId, () => null);
      return progress;
    }
    update(planId, (value) => ({
      ...value,
      progress,
      running: false,
      saveFailed,
      context: value.context === TRIGGER_ROW_ACTION ? undefined : value.context,
    }));
    return progress;
  };

  const setCredential = (
    planId: string,
    operationId: string,
    credential: BotMutationCredential | null,
  ) =>
    update(planId, (value) => {
      const credentials = new Map(value.credentials);
      if (credential === null) credentials.delete(operationId);
      else credentials.set(operationId, credential);
      return { ...value, credentials };
    });

  /** Stops tracking a plan. Steps a host already applied stay applied. */
  const discard = async (planId: string) => {
    if (entries.get(planId)?.running) return;
    await storage.remove(planId);
    update(planId, () => null);
  };

  /** A removed environment takes its steps with it; other hosts' steps stay recoverable. */
  const dropEnvironment = async (environmentId: EnvironmentId) => {
    for (const dropped of runningDrops.values()) dropped.add(environmentId);
    await load();
    for (const planId of entries.keys()) {
      const entry = entries.get(planId);
      if (!entry || !entry.progress.plan.hosts.some((host) => host.environmentId === environmentId))
        continue;
      const next = withoutEnvironment(entry.progress, environmentId);
      if (!next || (!entry.running && botMutationView(next, []).complete)) {
        update(planId, () => null);
        await storage.remove(planId);
        continue;
      }
      const operations = new Set(
        next.plan.hosts.flatMap((host) => host.steps.map((step) => step.operationId)),
      );
      update(planId, (value) => ({
        ...value,
        progress: next,
        credentials: new Map([...value.credentials].filter(([id]) => operations.has(id))),
        context: undefined,
      }));
      await storage.write(planId, encodeBotMutationProgress(next));
    }
    // Other tabs can add plans after this store has loaded.
    for (const planId of await storage.list()) {
      if (entries.has(planId)) continue;
      const text = await storage.read(planId);
      const progress = text === null ? null : decodeBotMutationProgress(text);
      if (!progress?.plan.hosts.some((host) => host.environmentId === environmentId)) continue;
      const next = withoutEnvironment(progress, environmentId);
      if (!next || botMutationView(next, []).complete) await storage.remove(planId);
      else await storage.write(planId, encodeBotMutationProgress(next));
    }
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => entries,
    load,
    begin,
    run,
    setCredential,
    discard,
    dropEnvironment,
  };
}

export type BotMutationStore = ReturnType<typeof createBotMutationStore>;

let browserStore: BotMutationStore | null = null;

/** In localStorage, so a restart keeps unfinished plans; never any credential. */
export function browserBotMutationStore(): BotMutationStore {
  if (browserStore === null) {
    browserStore = createBotMutationStore(webBotMutationStorage(window.localStorage));
    void browserStore.load();
  }
  return browserStore;
}

export function useBotMutationEntries(): ReadonlyMap<string, BotMutationEntry> {
  const store = browserBotMutationStore();
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
