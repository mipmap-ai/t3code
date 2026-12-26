import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  type ThreadTagColor,
  type ThreadTagColors,
  ThreadTagName,
  type ThreadTagSuggestResult,
  type ThreadTagSuggestion,
  type ThreadTagSuggestionCandidate,
  threadTagKey,
} from "@t3tools/contracts/threadTags";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState, useSyncExternalStore } from "react";

import {
  pendingScopedWritesAtom,
  settlePendingScopedWrites,
  withPendingScopedWrites,
} from "../components/settings/scopedSettings";
import {
  buildSidebarTagLayout,
  orderTagColorRegistries,
} from "../components/sidebar/threadTagSections.logic";
import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useServerConfigs, useTagCatalogThreadShells } from "./entities";
import { localEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";
import { useOrchestrationCommand } from "./use-orchestration-command";

/** Each environment's tag colors in precedence order: this computer's first, then catalog order. */
const threadTagColorRegistriesAtom = Atom.make((get): ReadonlyArray<ThreadTagColors> => {
  const environmentIds = [...get(environmentCatalog.catalogValueAtom).entries.keys()];
  const pendingWrites = get(pendingScopedWritesAtom);
  return orderTagColorRegistries({
    localEnvironmentId: get(localEnvironmentIdAtom),
    environmentIds,
    colorsByEnvironment: new Map(
      environmentIds.flatMap((environmentId) => {
        const settings = get(serverEnvironment.settingsValueAtom(environmentId));
        return settings === null
          ? []
          : [
              [
                environmentId,
                withPendingScopedWrites(environmentId, settings, pendingWrites).threadTagColors,
              ] as const,
            ];
      }),
    ),
  });
}).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-thread-tag-color-registries"));

export function useThreadTagColorRegistries(): ReadonlyArray<ThreadTagColors> {
  return useAtomValue(threadTagColorRegistriesAtom);
}

/** Older servers match tags by exact spelling and keep no colors, so tags are read-only there. */
export function useThreadTagEditingSupported(environmentId: EnvironmentId): boolean {
  return useServerConfigs().get(environmentId)?.environment.capabilities.threadTags === true;
}

export function readThreadTagEditingSupported(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .threadTags === true
  );
}

export interface ThreadTagCatalogEntry {
  readonly key: string;
  readonly label: string;
  readonly color: ThreadTagColor;
  readonly exampleTitles: ReadonlyArray<string>;
}

const decodeTagName = Schema.decodeUnknownOption(ThreadTagName);

interface TagSuggestionStoreEntry {
  readonly expiresAt?: number;
  readonly loading: boolean;
  readonly suggestions: ReadonlyArray<ThreadTagSuggestion>;
}

const EMPTY_SUGGESTION_ENTRY: TagSuggestionStoreEntry = { loading: false, suggestions: [] };
const LOADING_SUGGESTION_ENTRY: TagSuggestionStoreEntry = { loading: true, suggestions: [] };
const tagSuggestionsEntries = new Map<string, TagSuggestionStoreEntry>();
const tagSuggestionsInFlight = new Set<string>();
const tagSuggestionsListeners = new Set<() => void>();

function notifyTagSuggestions() {
  for (const listener of tagSuggestionsListeners) {
    listener();
  }
}

function subscribeTagSuggestions(listener: () => void) {
  tagSuggestionsListeners.add(listener);
  return () => {
    tagSuggestionsListeners.delete(listener);
  };
}

type SuggestTagsRunner = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly threadId: ScopedThreadRef["threadId"];
    readonly availableTags: ReadonlyArray<ThreadTagSuggestionCandidate>;
  };
}) => Promise<AsyncResult.AsyncResult<ThreadTagSuggestResult, unknown>>;

function requestTagSuggestions(
  cacheKey: string,
  threadRef: ScopedThreadRef,
  candidates: ReadonlyArray<ThreadTagSuggestionCandidate>,
  runSuggest: SuggestTagsRunner,
) {
  const now = Date.now();
  if (
    tagSuggestionsInFlight.has(cacheKey) ||
    (tagSuggestionsEntries.get(cacheKey)?.expiresAt ?? 0) > now
  )
    return;
  for (const [key, entry] of tagSuggestionsEntries) {
    if (entry.expiresAt !== undefined && entry.expiresAt <= now) tagSuggestionsEntries.delete(key);
  }
  tagSuggestionsInFlight.add(cacheKey);
  tagSuggestionsEntries.set(cacheKey, LOADING_SUGGESTION_ENTRY);
  notifyTagSuggestions();
  void runSuggest({
    environmentId: threadRef.environmentId,
    input: {
      threadId: threadRef.threadId,
      availableTags: candidates,
    },
  })
    .then((result) => {
      tagSuggestionsInFlight.delete(cacheKey);
      const available = AsyncResult.isSuccess(result) && result.value.source === "jev";
      const next = available ? result.value.suggestions : [];
      tagSuggestionsEntries.set(cacheKey, {
        loading: false,
        suggestions: next,
        expiresAt: Date.now() + (available ? 60000 : 10000),
      });
      notifyTagSuggestions();
    })
    .catch(() => {
      tagSuggestionsInFlight.delete(cacheKey);
      tagSuggestionsEntries.set(cacheKey, {
        ...EMPTY_SUGGESTION_ENTRY,
        expiresAt: Date.now() + 10000,
      });
      notifyTagSuggestions();
    });
}

/** Every tag on a thread in any connected environment, merged by name. */
export function useThreadTagCatalog(enabled: boolean): ReadonlyArray<ThreadTagCatalogEntry> {
  const shells = useTagCatalogThreadShells(enabled);
  const colorRegistries = useThreadTagColorRegistries();
  const exampleTitlesByKey = new Map<string, Array<string>>();
  for (const shell of shells) {
    for (const rawTag of shell.tags ?? []) {
      const key = threadTagKey(rawTag);
      const list = exampleTitlesByKey.get(key) ?? [];
      if (list.length < 3 && shell.title && !list.includes(shell.title)) {
        list.push(shell.title);
      }
      exampleTitlesByKey.set(key, list);
    }
  }
  return buildSidebarTagLayout({
    statusGroups: [
      {
        section: "active",
        threads: shells.map((shell) => ({
          key: scopedThreadKey({ environmentId: shell.environmentId, threadId: shell.id }),
          tags: shell.tags,
        })),
      },
    ],
    colorRegistries,
  }).tags.map(({ key, label, color }) => ({
    key,
    label,
    color,
    exampleTitles: exampleTitlesByKey.get(key) ?? [],
  }));
}

export interface ResolvedThreadTagSuggestion extends ThreadTagCatalogEntry {
  readonly score: number;
}

export function useThreadTagSuggestions(
  threadRef: ScopedThreadRef,
  catalog: ReadonlyArray<ThreadTagCatalogEntry>,
  initialAppliedKeys: ReadonlyArray<string>,
): {
  readonly loading: boolean;
  readonly suggestions: ReadonlyArray<ResolvedThreadTagSuggestion>;
} {
  const suggestCommand = useAtomCommand(threadEnvironment.suggestTags, { reportFailure: false });
  const [appliedAtOpen] = useState<ReadonlySet<string>>(() => new Set(initialAppliedKeys));

  const candidates = catalog.flatMap((entry) => {
    if (appliedAtOpen.has(entry.key)) return [];
    const parsed = decodeTagName(entry.label);
    if (parsed._tag === "None") return [];
    return [{ label: parsed.value, exampleTitles: entry.exampleTitles }];
  });

  const cacheKey = JSON.stringify([
    threadRef.environmentId,
    threadRef.threadId,
    candidates.map((c) => threadTagKey(c.label)),
  ]);
  const subscribe = (listener: () => void) => {
    const unsubscribe = subscribeTagSuggestions(listener);
    if (candidates.length > 0)
      requestTagSuggestions(cacheKey, threadRef, candidates, suggestCommand);
    return unsubscribe;
  };
  const entry = useSyncExternalStore(
    subscribe,
    () =>
      candidates.length === 0
        ? EMPTY_SUGGESTION_ENTRY
        : (tagSuggestionsEntries.get(cacheKey) ?? LOADING_SUGGESTION_ENTRY),
    () => EMPTY_SUGGESTION_ENTRY,
  );

  const byKey = new Map(catalog.map((item) => [item.key, item] as const));
  const suggestions = entry.suggestions.flatMap((suggestion) => {
    const matched = byKey.get(threadTagKey(suggestion.tag));
    return matched ? [{ ...matched, score: suggestion.score }] : [];
  });

  return { loading: entry.loading, suggestions };
}

export function useThreadTagCommands() {
  const setTag = useOrchestrationCommand(threadEnvironment.setTag, { reportFailure: true });
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  return {
    setTag: (threadRef: ScopedThreadRef, tag: ThreadTagName, tagged: boolean) =>
      setTag({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, tag, tagged },
      }),
    /**
     * The color goes to the thread's environment, so every client of it shows the same one. It
     * shows here as a pending write until that environment pushes it back, so the new section never
     * renders in the hashed color first.
     */
    createTag: async (threadRef: ScopedThreadRef, tag: ThreadTagName, color: ThreadTagColor) => {
      const { environmentId } = threadRef;
      const save = {};
      const patch = { threadTagColors: { [threadTagKey(tag)]: color } };
      const settle = (saved?: ServerSettings) =>
        appAtomRegistry.update(pendingScopedWritesAtom, (writes) =>
          settlePendingScopedWrites(
            writes,
            { save, environmentId },
            (id) => appAtomRegistry.get(serverEnvironment.settingsValueAtom(id)) ?? undefined,
            saved,
          ),
        );
      appAtomRegistry.update(pendingScopedWritesAtom, (writes) => [
        ...writes,
        { save, environmentId, patch },
      ]);
      const saved = await updateSettings({ environmentId, input: { patch } }).catch(
        (error: unknown) => {
          settle();
          throw error;
        },
      );
      settle(saved._tag === "Success" ? saved.value : undefined);
      return setTag({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, tag, tagged: true },
      });
    },
  };
}

const watchTargetsAtom = Atom.make((get) => {
  const targets = new Map<EnvironmentId, Readonly<Record<string, boolean>>>();
  for (const [id, config] of get(environmentServerConfigsAtom)) {
    if (
      config.environment.capabilities.tagWatch &&
      get(serverEnvironment.updateSettings.permissionAtom(id))
    ) {
      targets.set(id, config.settings.watchedThreadTags);
    }
  }
  return targets;
}).pipe(Atom.withEquality(Equal.equals));

export function useTagWatch(key: string | null) {
  const targets = useAtomValue(watchTargetsAtom);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const [pending, setPending] = useState(false);
  if (!key || !targets.size) return null;
  const watching = Array.from(targets.values()).some((tags) => tags[key] === true);
  const toggle = async () => {
    if (pending) return;
    setPending(true);
    await Promise.all(
      Array.from(targets.keys(), (environmentId) =>
        update({ environmentId, input: { patch: { watchedThreadTags: { [key]: !watching } } } }),
      ),
    ).finally(() => setPending(false));
  };
  return { watching, toggle, pending };
}
