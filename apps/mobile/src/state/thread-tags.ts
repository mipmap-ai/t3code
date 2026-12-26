import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  ThreadTagName,
  threadTagKey,
  type ThreadTagColor,
  type ThreadTagColors,
  type ThreadTagSuggestResult,
  type ThreadTagSuggestion,
  type ThreadTagSuggestionCandidate,
} from "@t3tools/contracts/threadTags";
import * as Equal from "effect/Equal";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useState, useSyncExternalStore } from "react";

import { environmentCatalog } from "../connection/catalog";
import {
  collectMobileThreadTags,
  type MobileThreadTagEntry,
} from "../features/supernova/mobileThreadTags.logic";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentThreadShells, threadEnvironment } from "./threads";
import { useAtomCommand } from "./use-atom-command";

const mobileThreadTagColorRegistriesAtom = Atom.make((get): ReadonlyArray<ThreadTagColors> => {
  const environmentIds = [...get(environmentCatalog.catalogValueAtom).entries.keys()];
  const registries: ThreadTagColors[] = [];
  for (const environmentId of environmentIds) {
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    if (settings?.threadTagColors) {
      registries.push(settings.threadTagColors);
    }
  }
  return registries;
}).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("mobile-thread-tag-color-registries"));

export function useMobileThreadTagColorRegistries(): ReadonlyArray<ThreadTagColors> {
  return useAtomValue(mobileThreadTagColorRegistriesAtom);
}

export function useMobileThreadTagEditingSupported(
  environmentId: EnvironmentId | null | undefined,
): boolean {
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  if (!environmentId) return false;
  return serverConfigs.get(environmentId)?.environment.capabilities.threadTags === true;
}

export function useMobileThreadTagCatalog(): ReadonlyArray<MobileThreadTagEntry> {
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const colorRegistries = useMobileThreadTagColorRegistries();
  return collectMobileThreadTags(shells, colorRegistries);
}

const decodeMobileTagName = Schema.decodeUnknownOption(ThreadTagName);

interface MobileTagSuggestionStoreEntry {
  readonly loading: boolean;
  readonly suggestions: ReadonlyArray<ThreadTagSuggestion>;
}

const EMPTY_MOBILE_SUGGESTION_ENTRY: MobileTagSuggestionStoreEntry = {
  loading: false,
  suggestions: [],
};
const LOADING_MOBILE_SUGGESTION_ENTRY: MobileTagSuggestionStoreEntry = {
  loading: true,
  suggestions: [],
};
const mobileTagSuggestionsEntries = new Map<string, MobileTagSuggestionStoreEntry>();
const mobileTagSuggestionsInFlight = new Set<string>();
const mobileTagSuggestionsListeners = new Set<() => void>();

function notifyMobileTagSuggestions() {
  for (const listener of mobileTagSuggestionsListeners) {
    listener();
  }
}

function subscribeMobileTagSuggestions(listener: () => void) {
  mobileTagSuggestionsListeners.add(listener);
  return () => {
    mobileTagSuggestionsListeners.delete(listener);
  };
}

type MobileSuggestTagsRunner = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly threadId: ScopedThreadRef["threadId"];
    readonly availableTags: ReadonlyArray<ThreadTagSuggestionCandidate>;
  };
}) => Promise<AsyncResult.AsyncResult<ThreadTagSuggestResult, unknown>>;

function requestMobileTagSuggestions(
  cacheKey: string,
  threadRef: ScopedThreadRef,
  candidates: ReadonlyArray<ThreadTagSuggestionCandidate>,
  runSuggest: MobileSuggestTagsRunner,
) {
  if (mobileTagSuggestionsEntries.has(cacheKey) || mobileTagSuggestionsInFlight.has(cacheKey)) {
    return;
  }
  mobileTagSuggestionsInFlight.add(cacheKey);
  void runSuggest({
    environmentId: threadRef.environmentId,
    input: {
      threadId: threadRef.threadId,
      availableTags: candidates,
    },
  })
    .then((result) => {
      mobileTagSuggestionsInFlight.delete(cacheKey);
      const next = AsyncResult.isSuccess(result) ? result.value.suggestions : [];
      mobileTagSuggestionsEntries.set(cacheKey, { loading: false, suggestions: next });
      notifyMobileTagSuggestions();
    })
    .catch(() => {
      mobileTagSuggestionsInFlight.delete(cacheKey);
      mobileTagSuggestionsEntries.set(cacheKey, EMPTY_MOBILE_SUGGESTION_ENTRY);
      notifyMobileTagSuggestions();
    });
}

export interface ResolvedMobileThreadTagSuggestion extends MobileThreadTagEntry {
  readonly score: number;
}

export function useMobileThreadTagSuggestions(
  visible: boolean,
  threadRef: ScopedThreadRef | null,
  catalog: ReadonlyArray<MobileThreadTagEntry>,
  threadTags: ReadonlyArray<string>,
): {
  readonly loading: boolean;
  readonly suggestions: ReadonlyArray<ResolvedMobileThreadTagSuggestion>;
} {
  const shells = useAtomValue(environmentThreadShells.threadShellsAtom);
  const suggestCommand = useAtomCommand(threadEnvironment.suggestTags, { reportFailure: false });

  const sessionKey = visible && threadRef ? `${threadRef.environmentId}:${threadRef.threadId}` : "";
  const [appliedSnapshot, setAppliedSnapshot] = useState<{
    readonly key: string;
    readonly applied: ReadonlySet<string>;
  }>({ key: "", applied: new Set() });

  const appliedKeys =
    sessionKey === ""
      ? new Set<string>()
      : appliedSnapshot.key === sessionKey
        ? appliedSnapshot.applied
        : new Set(threadTags.map(threadTagKey));

  if (sessionKey !== "" && appliedSnapshot.key !== sessionKey) {
    setAppliedSnapshot({ key: sessionKey, applied: appliedKeys });
  }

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

  const candidates =
    !visible || !threadRef
      ? []
      : catalog.flatMap((entry) => {
          if (appliedKeys.has(entry.key)) return [];
          const parsed = decodeMobileTagName(entry.label);
          if (parsed._tag === "None") return [];
          return [
            {
              label: parsed.value,
              exampleTitles: exampleTitlesByKey.get(entry.key) ?? [],
            },
          ];
        });

  const cacheKey =
    sessionKey !== ""
      ? `${sessionKey}:${candidates.map((candidate) => threadTagKey(candidate.label)).join(",")}`
      : "";

  const entry = useSyncExternalStore(
    (listener) => {
      const unsubscribe = subscribeMobileTagSuggestions(listener);
      if (visible && threadRef && candidates.length > 0 && cacheKey) {
        requestMobileTagSuggestions(cacheKey, threadRef, candidates, suggestCommand);
      }
      return unsubscribe;
    },
    () =>
      !visible || !threadRef || candidates.length === 0 || !cacheKey
        ? EMPTY_MOBILE_SUGGESTION_ENTRY
        : (mobileTagSuggestionsEntries.get(cacheKey) ?? LOADING_MOBILE_SUGGESTION_ENTRY),
    () => EMPTY_MOBILE_SUGGESTION_ENTRY,
  );

  const byKey = new Map(catalog.map((item) => [item.key, item] as const));
  const suggestions = entry.suggestions.flatMap((suggestion) => {
    const matched = byKey.get(threadTagKey(suggestion.tag));
    return matched ? [{ ...matched, score: suggestion.score }] : [];
  });

  return { loading: entry.loading, suggestions };
}

export function useMobileThreadTagCommands() {
  const setTagCommand = useAtomCommand(threadEnvironment.setTag, { reportFailure: true });
  const updateSettingsCommand = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: true,
  });

  return {
    setTag: async (threadRef: ScopedThreadRef, tag: string, tagged: boolean) => {
      const brandedTag = ThreadTagName.make(tag.trim());
      return setTagCommand({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, tag: brandedTag, tagged },
      });
    },
    createTag: async (threadRef: ScopedThreadRef, tag: string, color: ThreadTagColor) => {
      const trimmed = tag.trim();
      const brandedTag = ThreadTagName.make(trimmed);
      const tagColorPatch = Object.fromEntries([[threadTagKey(trimmed), color]]);
      const colorResult = await updateSettingsCommand({
        environmentId: threadRef.environmentId,
        input: { patch: { threadTagColors: tagColorPatch } },
      });
      if (!AsyncResult.isSuccess(colorResult)) {
        return false;
      }
      const tagResult = await setTagCommand({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, tag: brandedTag, tagged: true },
      });
      return AsyncResult.isSuccess(tagResult);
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
