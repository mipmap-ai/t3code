import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import { MAX_TURN_BOOKMARKS_PER_THREAD } from "@t3tools/contracts/turnBookmarks";
import {
  assistantCitationsToPlainText,
  splitsSurrogatePair,
} from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { useSyncExternalStore } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { markdownPlainText } from "./components/chat/timelineMinimapItems";
import { resolveStorage } from "./lib/storage";

const TURN_BOOKMARKS_STORAGE_KEY = "t3code:turn-bookmarks:v1";
const MAX_BOOKMARK_PREVIEW_LENGTH = 240;
const MAX_MARKDOWN_PARSE_SLICE = 1_500;
const BOOKMARK_HIGHLIGHT_DURATION_MS = 1_500;

export interface TurnBookmark {
  readonly messageId: MessageId;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly userPrompt: string | null;
  readonly assistantPreview: string | null;
}

export interface ResolvedTurnBookmark extends TurnBookmark {
  readonly turnNumber: number | null;
}

export interface ToggleTurnBookmarkInput {
  readonly messageId: MessageId;
  readonly updatedAt: string;
  readonly userPrompt?: string | null | undefined;
  readonly assistantPreview?: string | null | undefined;
  readonly nowIso?: string | undefined;
}

export interface TurnBookmarkServerSnapshot {
  readonly revision: number;
  readonly bookmarks: ReadonlyArray<TurnBookmark>;
}

export interface TurnBookmarkRemoteTransport {
  readonly subscribe: (
    threadRef: ScopedThreadRef,
    onSnapshot: (snapshot: TurnBookmarkServerSnapshot) => void,
  ) => () => void;
  readonly upsert: (
    threadRef: ScopedThreadRef,
    bookmarks: ReadonlyArray<TurnBookmark>,
    options?: { readonly preserveExisting?: boolean },
  ) => Promise<TurnBookmarkServerSnapshot | null>;
  readonly remove: (
    threadRef: ScopedThreadRef,
    messageId: MessageId,
  ) => Promise<TurnBookmarkServerSnapshot | null>;
  readonly clearThread: (threadRef: ScopedThreadRef) => Promise<TurnBookmarkServerSnapshot | null>;
}

interface PersistedTurnBookmarkState {
  byThreadKey: Record<string, ReadonlyArray<TurnBookmark>>;
  serverSyncedThreads: Record<string, true>;
}

export interface TurnBookmarkStoreState extends PersistedTurnBookmarkState {
  toggle: (threadRef: ScopedThreadRef, input: ToggleTurnBookmarkInput) => boolean;
  remove: (threadRef: ScopedThreadRef, messageId: MessageId) => void;
  clearThread: (threadRef: ScopedThreadRef) => void;
}

const EMPTY_TURN_BOOKMARKS: ReadonlyArray<TurnBookmark> = [];

function sliceSafeCodePoints(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const end = splitsSurrogatePair(value, maxLength) ? maxLength - 1 : maxLength;
  return value.slice(0, end);
}

function normalizeStoredPreview(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length === 0) return null;
  return sliceSafeCodePoints(compact, MAX_BOOKMARK_PREVIEW_LENGTH);
}

function sanitizeBookmarkList(rawEntries: ReadonlyArray<unknown>): TurnBookmark[] {
  const seen = new Set<string>();
  const validEntries: TurnBookmark[] = [];
  for (const rawEntry of rawEntries) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const candidate = new Map(Object.entries(rawEntry));
    const rawIdValue = candidate.get("messageId");
    const rawMessageId = typeof rawIdValue === "string" ? rawIdValue.trim() : "";
    if (rawMessageId.length === 0 || seen.has(rawMessageId)) continue;
    seen.add(rawMessageId);
    const rawCreatedAt = candidate.get("createdAt");
    const createdAt =
      typeof rawCreatedAt === "string" && rawCreatedAt.trim().length > 0
        ? rawCreatedAt
        : new Date(0).toISOString();
    const rawUpdatedAt = candidate.get("updatedAt");
    const updatedAt =
      typeof rawUpdatedAt === "string" && rawUpdatedAt.trim().length > 0 ? rawUpdatedAt : createdAt;
    const rawUserPrompt = candidate.get("userPrompt");
    const rawAssistantPreview = candidate.get("assistantPreview");
    validEntries.push({
      messageId: MessageId.make(rawMessageId),
      createdAt,
      updatedAt,
      userPrompt: normalizeStoredPreview(typeof rawUserPrompt === "string" ? rawUserPrompt : null),
      assistantPreview: normalizeStoredPreview(
        typeof rawAssistantPreview === "string" ? rawAssistantPreview : null,
      ),
    });
  }
  return validEntries;
}

function areBookmarkListsEqual(
  left: ReadonlyArray<TurnBookmark>,
  right: ReadonlyArray<TurnBookmark>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      !a ||
      !b ||
      a.messageId !== b.messageId ||
      a.createdAt !== b.createdAt ||
      a.updatedAt !== b.updatedAt ||
      a.userPrompt !== b.userPrompt ||
      a.assistantPreview !== b.assistantPreview
    ) {
      return false;
    }
  }
  return true;
}

export function formatTurnBookmarkUserPrompt(rawPrompt: string | null | undefined): string | null {
  if (typeof rawPrompt !== "string" || isAttachmentOnlyBootstrapPrompt(rawPrompt)) {
    return null;
  }
  const stripped = assistantCitationsToPlainText(
    replaceComposerContextReferences(rawPrompt, (reference) => reference.label),
  );
  const plain = markdownPlainText(sliceSafeCodePoints(stripped, MAX_MARKDOWN_PARSE_SLICE), {
    escapeHtml: true,
    singleTilde: false,
  });
  return normalizeStoredPreview(plain);
}

export function formatTurnBookmarkAssistantPreview(
  rawAssistantText: string | null | undefined,
): string | null {
  if (typeof rawAssistantText !== "string") return null;
  const plain = markdownPlainText(sliceSafeCodePoints(rawAssistantText, MAX_MARKDOWN_PARSE_SLICE));
  return normalizeStoredPreview(plain);
}

export interface TurnBookmarkTurnItem {
  readonly item:
    | {
        readonly type: "user_message";
        readonly text: string;
        readonly status?: string | undefined;
        readonly inputIntent?: string | undefined;
      }
    | {
        readonly type: "assistant_message";
        readonly messageId: MessageId;
        readonly text?: string | undefined;
      }
    | {
        readonly type: Exclude<
          OrchestrationV2TurnItem["type"],
          "user_message" | "assistant_message"
        >;
      };
}

function isNonPendingUserTurnStart(
  item: TurnBookmarkTurnItem["item"],
): item is Extract<TurnBookmarkTurnItem["item"], { readonly type: "user_message" }> {
  return (
    item.type === "user_message" &&
    !(item.inputIntent === "queued_turn" && item.status === "pending")
  );
}

export function resolveUserPromptForAssistantMessage(
  turnItems: ReadonlyArray<TurnBookmarkTurnItem>,
  messageId: MessageId,
): string | null {
  let latestRawUserPrompt: string | null = null;
  for (const { item } of turnItems) {
    if (isNonPendingUserTurnStart(item)) {
      latestRawUserPrompt = item.text;
      continue;
    }
    if (item.type === "assistant_message" && item.messageId === messageId) {
      return formatTurnBookmarkUserPrompt(latestRawUserPrompt);
    }
  }
  return null;
}

function resolveOrderedThreadBookmarkIds(
  bookmarks: ReadonlyArray<TurnBookmark>,
  turnItems: ReadonlyArray<TurnBookmarkTurnItem>,
): MessageId[] {
  if (bookmarks.length === 0) return [];
  const bookmarkedIds = new Set(bookmarks.map((entry) => entry.messageId));
  const orderIndexByMessageId = new Map<MessageId, number>();
  for (const [index, { item }] of turnItems.entries()) {
    if (item.type === "assistant_message" && bookmarkedIds.has(item.messageId)) {
      orderIndexByMessageId.set(item.messageId, index);
    }
  }

  const unloaded: Array<{ readonly messageId: MessageId; readonly sortTime: number }> = [];
  const loaded: Array<{ readonly messageId: MessageId; readonly orderIndex: number }> = [];
  for (const bookmark of bookmarks) {
    const orderIndex = orderIndexByMessageId.get(bookmark.messageId);
    if (orderIndex === undefined) {
      const parsedTime = Date.parse(bookmark.updatedAt || bookmark.createdAt);
      unloaded.push({
        messageId: bookmark.messageId,
        sortTime: Number.isFinite(parsedTime) ? parsedTime : 0,
      });
    } else {
      loaded.push({ messageId: bookmark.messageId, orderIndex });
    }
  }
  unloaded.sort((left, right) => left.sortTime - right.sortTime);
  loaded.sort((left, right) => left.orderIndex - right.orderIndex);
  return [...unloaded.map((item) => item.messageId), ...loaded.map((item) => item.messageId)];
}

export function resolveOrderedThreadBookmarks(
  bookmarks: ReadonlyArray<TurnBookmark>,
  turnItems: ReadonlyArray<TurnBookmarkTurnItem>,
): ResolvedTurnBookmark[] {
  if (bookmarks.length === 0) return [];
  const bookmarkedIds = new Set(bookmarks.map((entry) => entry.messageId));
  const liveByMessageId = new Map<
    MessageId,
    {
      readonly orderIndex: number;
      readonly turnNumber: number | null;
      readonly rawUserPrompt: string | null;
      readonly rawAssistantText: string | undefined;
    }
  >();

  let turnCount = 0;
  let currentRawUserPrompt: string | null = null;
  for (const [index, { item }] of turnItems.entries()) {
    if (isNonPendingUserTurnStart(item)) {
      turnCount += 1;
      currentRawUserPrompt = item.text;
      continue;
    }
    if (item.type === "assistant_message" && bookmarkedIds.has(item.messageId)) {
      liveByMessageId.set(item.messageId, {
        orderIndex: index,
        turnNumber: turnCount > 0 ? turnCount : null,
        rawUserPrompt: currentRawUserPrompt,
        rawAssistantText: item.text,
      });
    }
  }

  const unloaded: Array<{ readonly entry: ResolvedTurnBookmark; readonly sortTime: number }> = [];
  const loaded: Array<{ readonly entry: ResolvedTurnBookmark; readonly orderIndex: number }> = [];

  for (const bookmark of bookmarks) {
    const live = liveByMessageId.get(bookmark.messageId);
    if (!live) {
      const parsedTime = Date.parse(bookmark.updatedAt || bookmark.createdAt);
      unloaded.push({
        entry: { ...bookmark, turnNumber: null },
        sortTime: Number.isFinite(parsedTime) ? parsedTime : 0,
      });
      continue;
    }
    const liveUserPrompt = formatTurnBookmarkUserPrompt(live.rawUserPrompt);
    const liveAssistantPreview = formatTurnBookmarkAssistantPreview(live.rawAssistantText);
    loaded.push({
      entry: {
        ...bookmark,
        turnNumber: live.turnNumber,
        userPrompt: liveUserPrompt ?? bookmark.userPrompt,
        assistantPreview: liveAssistantPreview ?? bookmark.assistantPreview,
      },
      orderIndex: live.orderIndex,
    });
  }

  unloaded.sort((left, right) => left.sortTime - right.sortTime);
  loaded.sort((left, right) => left.orderIndex - right.orderIndex);

  return [...unloaded.map((item) => item.entry), ...loaded.map((item) => item.entry)];
}

export function resolveAdjacentTurnBookmark(input: {
  readonly orderedMessageIds: ReadonlyArray<MessageId>;
  readonly currentMessageId: MessageId | null;
  readonly direction: "previous" | "next";
}): MessageId | null {
  const { orderedMessageIds, currentMessageId, direction } = input;
  const count = orderedMessageIds.length;
  if (count === 0) return null;
  const currentIndex = currentMessageId === null ? -1 : orderedMessageIds.indexOf(currentMessageId);
  if (currentIndex === -1) {
    return direction === "previous"
      ? (orderedMessageIds[count - 1] ?? null)
      : (orderedMessageIds[0] ?? null);
  }
  const delta = direction === "previous" ? -1 : 1;
  return orderedMessageIds[(currentIndex + delta + count) % count] ?? null;
}

export function migratePersistedTurnBookmarkState(persisted: unknown): PersistedTurnBookmarkState {
  if (!persisted || typeof persisted !== "object") {
    return { byThreadKey: {}, serverSyncedThreads: {} };
  }
  const persistedFields = new Map(Object.entries(persisted));
  const rawByThread = persistedFields.get("byThreadKey");
  const rawServerSynced = persistedFields.get("serverSyncedThreads");

  const byThreadKey: Record<string, ReadonlyArray<TurnBookmark>> = {};
  if (rawByThread && typeof rawByThread === "object" && !Array.isArray(rawByThread)) {
    for (const [threadKey, rawEntries] of Object.entries(rawByThread)) {
      if (parseScopedThreadKey(threadKey) === null || !Array.isArray(rawEntries)) {
        continue;
      }
      const validEntries = sanitizeBookmarkList(rawEntries);
      if (validEntries.length > 0) {
        byThreadKey[threadKey] = validEntries;
      }
    }
  }

  const serverSyncedThreads: Record<string, true> = {};
  if (rawServerSynced && typeof rawServerSynced === "object" && !Array.isArray(rawServerSynced)) {
    for (const [threadKey, flag] of Object.entries(rawServerSynced)) {
      if (parseScopedThreadKey(threadKey) !== null && flag === true) {
        serverSyncedThreads[threadKey] = true;
      }
    }
  }

  return { byThreadKey, serverSyncedThreads };
}

export interface TurnBookmarkRevealRequest {
  readonly source?: "bot";
  readonly requestId: number;
  readonly threadKey: string;
  readonly messageId: MessageId;
}

let nextBookmarkRevealId = 0;
const pendingBookmarkReveals = new Map<string, TurnBookmarkRevealRequest>();
const lastRevealedBookmarkByThread = new Map<string, MessageId>();
const bookmarkRevealListeners = new Set<() => void>();

const highlightedBookmarkByThread = new Map<string, MessageId>();
const highlightTimersByThread = new Map<string, ReturnType<typeof setTimeout>>();
const highlightListeners = new Set<() => void>();

const MAX_TRACKED_THREAD_REVISIONS = 256;

let remoteTransport: TurnBookmarkRemoteTransport | null = null;
let transportGeneration = 0;
interface ThreadSyncLease {
  readonly threadRef: ScopedThreadRef;
  count: number;
  unsubscribe: (() => void) | null;
}
type RemoteMutationMode = "write" | "migrate" | "clear";

const syncLeasesByThread = new Map<string, ThreadSyncLease>();
const inFlightMutationsByThread = new Map<string, number>();
const mutationQueueByThread = new Map<string, Promise<void>>();
const latestServerSnapshotByThread = new Map<string, TurnBookmarkServerSnapshot>();
const minRevisionByThread = new Map<string, number>();
const unmigratedLocalByThread = new Map<string, ReadonlyArray<TurnBookmark>>();

function emitRevealChange(): void {
  for (const listener of bookmarkRevealListeners) listener();
}

function emitHighlightChange(): void {
  for (const listener of highlightListeners) listener();
}

function matchingPaneKeysForThread(threadKey: string): string[] {
  return [threadKey, `duplicate:${threadKey}`];
}

function pruneBookmarkRuntimeState(threadKey: string, messageId?: MessageId): void {
  let revealChanged = false;
  let highlightChanged = false;
  for (const paneKey of matchingPaneKeysForThread(threadKey)) {
    const pending = pendingBookmarkReveals.get(paneKey);
    if (pending && (messageId === undefined || pending.messageId === messageId)) {
      pendingBookmarkReveals.delete(paneKey);
      revealChanged = true;
    }
    const last = lastRevealedBookmarkByThread.get(paneKey);
    if (last !== undefined && (messageId === undefined || last === messageId)) {
      lastRevealedBookmarkByThread.delete(paneKey);
    }
    const highlighted = highlightedBookmarkByThread.get(paneKey);
    if (highlighted !== undefined && (messageId === undefined || highlighted === messageId)) {
      const timer = highlightTimersByThread.get(paneKey);
      if (timer !== undefined) {
        clearTimeout(timer);
        highlightTimersByThread.delete(paneKey);
      }
      highlightedBookmarkByThread.delete(paneKey);
      highlightChanged = true;
    }
  }
  if (revealChanged) {
    emitRevealChange();
  }
  if (highlightChanged) {
    emitHighlightChange();
  }
}

function rememberMinThreadRevision(key: string, revision: number): void {
  const current = minRevisionByThread.get(key);
  const next = current !== undefined && current > revision ? current : revision;
  minRevisionByThread.delete(key);
  minRevisionByThread.set(key, next);
  while (minRevisionByThread.size > MAX_TRACKED_THREAD_REVISIONS) {
    const oldestKey = minRevisionByThread.keys().next().value;
    if (oldestKey === undefined) break;
    minRevisionByThread.delete(oldestKey);
  }
}

function recordServerSnapshot(
  key: string,
  incoming: TurnBookmarkServerSnapshot,
): TurnBookmarkServerSnapshot | null {
  const minRevision = minRevisionByThread.get(key);
  if (minRevision !== undefined && incoming.revision < minRevision) {
    return latestServerSnapshotByThread.get(key) ?? null;
  }
  const sanitized: TurnBookmarkServerSnapshot = {
    revision: incoming.revision,
    bookmarks: sanitizeBookmarkList(incoming.bookmarks),
  };
  rememberMinThreadRevision(key, sanitized.revision);
  latestServerSnapshotByThread.set(key, sanitized);
  return sanitized;
}

function commitThreadBookmarksState(
  threadRef: ScopedThreadRef,
  nextBookmarks: ReadonlyArray<TurnBookmark>,
  markServerSynced: boolean,
): void {
  const key = scopedThreadKey(threadRef);
  const previous = selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, threadRef);
  const nextIds = new Set(nextBookmarks.map((item) => item.messageId));
  for (const oldEntry of previous) {
    if (!nextIds.has(oldEntry.messageId)) {
      pruneBookmarkRuntimeState(key, oldEntry.messageId);
    }
  }

  useTurnBookmarkStore.setState((state) => {
    const currentEntries = selectThreadBookmarks(state.byThreadKey, threadRef);
    const alreadySynced = state.serverSyncedThreads[key] === true;
    const shouldHaveSyncedFlag = markServerSynced ? nextBookmarks.length > 0 : alreadySynced;
    if (
      areBookmarkListsEqual(currentEntries, nextBookmarks) &&
      alreadySynced === shouldHaveSyncedFlag
    ) {
      return state;
    }
    let nextByThreadKey = state.byThreadKey;
    if (!areBookmarkListsEqual(currentEntries, nextBookmarks)) {
      if (nextBookmarks.length === 0) {
        if (key in state.byThreadKey) {
          const { [key]: _removed, ...rest } = state.byThreadKey;
          nextByThreadKey = rest;
        }
      } else {
        nextByThreadKey = { ...state.byThreadKey, [key]: nextBookmarks };
      }
    }
    let nextServerSyncedThreads: Record<string, true> = state.serverSyncedThreads;
    if (shouldHaveSyncedFlag && !alreadySynced) {
      nextServerSyncedThreads = { ...state.serverSyncedThreads, [key]: true };
    } else if (!shouldHaveSyncedFlag && alreadySynced) {
      const { [key]: _removedSync, ...restSynced } = state.serverSyncedThreads;
      nextServerSyncedThreads = restSynced;
    }
    return {
      byThreadKey: nextByThreadKey,
      serverSyncedThreads: nextServerSyncedThreads,
    };
  });
}

function clearThreadLocalAndSyncedState(key: string): void {
  latestServerSnapshotByThread.delete(key);
  unmigratedLocalByThread.delete(key);
  useTurnBookmarkStore.setState((state) => {
    const hasEntries = Boolean(state.byThreadKey && key in state.byThreadKey);
    const hasSynced = Boolean(state.serverSyncedThreads && key in state.serverSyncedThreads);
    if (!hasEntries && !hasSynced) return state;
    const { [key]: _removedEntries, ...restByThread } = state.byThreadKey;
    const { [key]: _removedSync, ...restSynced } = state.serverSyncedThreads;
    return {
      byThreadKey: restByThread,
      serverSyncedThreads: restSynced,
    };
  });
}

function seedUnmigratedLocalIfNeeded(threadRef: ScopedThreadRef): void {
  const key = scopedThreadKey(threadRef);
  const state = useTurnBookmarkStore.getState();
  if (state.serverSyncedThreads[key] === true) {
    unmigratedLocalByThread.delete(key);
    return;
  }
  if (!unmigratedLocalByThread.has(key)) {
    const existingLocal = selectThreadBookmarks(state.byThreadKey, threadRef);
    if (existingLocal.length > 0) {
      unmigratedLocalByThread.set(key, existingLocal);
    }
  }
}

function removeUnmigratedLocalEntry(key: string, messageId: MessageId): void {
  const current = unmigratedLocalByThread.get(key);
  if (!current) return;
  const filtered = current.filter((entry) => entry.messageId !== messageId);
  if (filtered.length === 0) {
    unmigratedLocalByThread.delete(key);
  } else {
    unmigratedLocalByThread.set(key, filtered);
  }
}

function maybeScheduleUnmigratedLocalUpload(
  threadRef: ScopedThreadRef,
  serverSnapshot: TurnBookmarkServerSnapshot,
): boolean {
  const key = scopedThreadKey(threadRef);
  const state = useTurnBookmarkStore.getState();
  if (state.serverSyncedThreads[key] === true) {
    unmigratedLocalByThread.delete(key);
    return false;
  }
  seedUnmigratedLocalIfNeeded(threadRef);
  const pendingLocal = unmigratedLocalByThread.get(key);
  if (!pendingLocal || pendingLocal.length === 0) {
    unmigratedLocalByThread.delete(key);
    return false;
  }
  const serverIds = new Set(serverSnapshot.bookmarks.map((item) => item.messageId));
  const unmigratedLocal = pendingLocal
    .filter((entry) => !serverIds.has(entry.messageId))
    .slice(-MAX_TURN_BOOKMARKS_PER_THREAD);
  if (unmigratedLocal.length === 0) {
    unmigratedLocalByThread.delete(key);
    return false;
  }
  const consideredIds = new Set(pendingLocal.map((entry) => entry.messageId));
  const merged = [...serverSnapshot.bookmarks, ...unmigratedLocal];
  commitThreadBookmarksState(threadRef, merged, false);
  enqueueRemoteThreadMutation(
    threadRef,
    "migrate",
    (transport) => transport.upsert(threadRef, unmigratedLocal, { preserveExisting: true }),
    () => {
      const remainingLocal = (unmigratedLocalByThread.get(key) ?? []).filter(
        (entry) => !consideredIds.has(entry.messageId),
      );
      if (remainingLocal.length === 0) {
        unmigratedLocalByThread.delete(key);
      } else {
        unmigratedLocalByThread.set(key, remainingLocal);
      }
    },
  );
  return true;
}

function enqueueRemoteThreadMutation(
  threadRef: ScopedThreadRef,
  mode: RemoteMutationMode,
  task: (transport: TurnBookmarkRemoteTransport) => Promise<TurnBookmarkServerSnapshot | null>,
  onSuccess?: () => void,
): void {
  const transport = remoteTransport;
  if (!transport) return;
  const generation = transportGeneration;
  const key = scopedThreadKey(threadRef);
  inFlightMutationsByThread.set(key, (inFlightMutationsByThread.get(key) ?? 0) + 1);
  let succeeded = false;
  const previousQueue = mutationQueueByThread.get(key) ?? Promise.resolve();
  const nextQueue = previousQueue
    .catch(() => {})
    .then(async () => {
      const currentTransport = remoteTransport;
      if (generation !== transportGeneration || currentTransport !== transport) return;
      const snapshot = await task(currentTransport).catch(() => null);
      if (generation !== transportGeneration || remoteTransport !== transport) return;
      if (snapshot !== null) {
        succeeded = true;
        onSuccess?.();
        if (mode === "clear") {
          rememberMinThreadRevision(key, snapshot.revision);
        } else {
          recordServerSnapshot(key, snapshot);
        }
      }
    })
    .finally(() => {
      if (generation !== transportGeneration) return;
      const remaining = (inFlightMutationsByThread.get(key) ?? 1) - 1;
      if (remaining > 0) {
        inFlightMutationsByThread.set(key, remaining);
        return;
      }
      inFlightMutationsByThread.delete(key);
      if (mutationQueueByThread.get(key) === nextQueue) {
        mutationQueueByThread.delete(key);
      }

      if (mode === "clear") {
        clearThreadLocalAndSyncedState(key);
        return;
      }

      if (mode === "migrate" && !succeeded) {
        // Keep unmigrated local v1 bookmarks intact when migration fails (offline or read-only).
        if (!syncLeasesByThread.has(key)) {
          latestServerSnapshotByThread.delete(key);
        }
        return;
      }

      const serverKnown = latestServerSnapshotByThread.get(key);
      if (serverKnown !== undefined) {
        if (mode !== "migrate" && maybeScheduleUnmigratedLocalUpload(threadRef, serverKnown)) {
          return;
        }
        commitThreadBookmarksState(threadRef, serverKnown.bookmarks, true);
      }
      if (!syncLeasesByThread.has(key)) {
        latestServerSnapshotByThread.delete(key);
      }
    });
  mutationQueueByThread.set(key, nextQueue);
}

function applyServerTurnBookmarksSnapshot(
  threadRef: ScopedThreadRef,
  incoming: TurnBookmarkServerSnapshot,
): void {
  const key = scopedThreadKey(threadRef);
  seedUnmigratedLocalIfNeeded(threadRef);
  const authoritative = recordServerSnapshot(key, incoming);
  if (authoritative === null) {
    return;
  }
  if ((inFlightMutationsByThread.get(key) ?? 0) > 0) {
    return;
  }
  if (maybeScheduleUnmigratedLocalUpload(threadRef, authoritative)) {
    return;
  }
  commitThreadBookmarksState(threadRef, authoritative.bookmarks, true);
}

export function setTurnBookmarkRemoteTransport(
  transport: TurnBookmarkRemoteTransport | null,
): void {
  if (remoteTransport === transport) return;
  transportGeneration += 1;
  for (const lease of syncLeasesByThread.values()) {
    lease.unsubscribe?.();
    lease.unsubscribe = null;
  }
  inFlightMutationsByThread.clear();
  mutationQueueByThread.clear();
  latestServerSnapshotByThread.clear();
  minRevisionByThread.clear();
  unmigratedLocalByThread.clear();
  remoteTransport = transport;
  if (transport) {
    for (const lease of syncLeasesByThread.values()) {
      lease.unsubscribe = transport.subscribe(lease.threadRef, (snapshot) => {
        applyServerTurnBookmarksSnapshot(lease.threadRef, snapshot);
      });
    }
  }
}

export function retainTurnBookmarkThreadSync(threadRef: ScopedThreadRef): () => void {
  const key = scopedThreadKey(threadRef);
  const existing = syncLeasesByThread.get(key);
  if (existing) {
    existing.count += 1;
  } else {
    const lease: ThreadSyncLease = {
      threadRef,
      count: 1,
      unsubscribe: null,
    };
    syncLeasesByThread.set(key, lease);
    if (remoteTransport) {
      lease.unsubscribe = remoteTransport.subscribe(threadRef, (snapshot) => {
        applyServerTurnBookmarksSnapshot(threadRef, snapshot);
      });
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = syncLeasesByThread.get(key);
    if (!current) return;
    current.count -= 1;
    if (current.count <= 0) {
      current.unsubscribe?.();
      current.unsubscribe = null;
      syncLeasesByThread.delete(key);
      if ((inFlightMutationsByThread.get(key) ?? 0) === 0) {
        latestServerSnapshotByThread.delete(key);
      }
    }
  };
}

export const useTurnBookmarkStore = create<TurnBookmarkStoreState>()(
  persist(
    (set, get) => ({
      byThreadKey: {},
      serverSyncedThreads: {},
      toggle: (threadRef, input) => {
        const key = scopedThreadKey(threadRef);
        seedUnmigratedLocalIfNeeded(threadRef);
        const existing = selectThreadBookmarks(get().byThreadKey, threadRef);
        const alreadyBookmarked = existing.some((entry) => entry.messageId === input.messageId);
        if (alreadyBookmarked) {
          removeUnmigratedLocalEntry(key, input.messageId);
          const remaining = existing.filter((entry) => entry.messageId !== input.messageId);
          set((state) => {
            if (remaining.length === 0) {
              const { [key]: _removed, ...rest } = state.byThreadKey;
              return { byThreadKey: rest };
            }
            return { byThreadKey: { ...state.byThreadKey, [key]: remaining } };
          });
          pruneBookmarkRuntimeState(key, input.messageId);
          enqueueRemoteThreadMutation(threadRef, "write", (transport) =>
            transport.remove(threadRef, input.messageId),
          );
          return false;
        }
        const createdAt = input.nowIso ?? new Date().toISOString();
        const nextEntry: TurnBookmark = {
          messageId: input.messageId,
          createdAt,
          updatedAt: input.updatedAt || createdAt,
          userPrompt: normalizeStoredPreview(input.userPrompt),
          assistantPreview: normalizeStoredPreview(input.assistantPreview),
        };
        if (get().serverSyncedThreads[key] !== true) {
          const pendingLocal = unmigratedLocalByThread.get(key) ?? [];
          if (!pendingLocal.some((entry) => entry.messageId === nextEntry.messageId)) {
            unmigratedLocalByThread.set(key, [...pendingLocal, nextEntry]);
          }
        }
        set((state) => ({
          byThreadKey: {
            ...state.byThreadKey,
            [key]: [...selectThreadBookmarks(state.byThreadKey, threadRef), nextEntry],
          },
        }));
        enqueueRemoteThreadMutation(
          threadRef,
          "write",
          (transport) => transport.upsert(threadRef, [nextEntry]),
          () => {
            removeUnmigratedLocalEntry(key, nextEntry.messageId);
          },
        );
        return true;
      },
      remove: (threadRef, messageId) => {
        const key = scopedThreadKey(threadRef);
        seedUnmigratedLocalIfNeeded(threadRef);
        let removed = false;
        set((state) => {
          const existing = selectThreadBookmarks(state.byThreadKey, threadRef);
          if (existing.length === 0) return state;
          const remaining = existing.filter((entry) => entry.messageId !== messageId);
          if (remaining.length === existing.length) return state;
          removed = true;
          if (remaining.length === 0) {
            const { [key]: _removed, ...rest } = state.byThreadKey;
            return { byThreadKey: rest };
          }
          return { byThreadKey: { ...state.byThreadKey, [key]: remaining } };
        });
        if (removed) {
          removeUnmigratedLocalEntry(key, messageId);
          pruneBookmarkRuntimeState(key, messageId);
          enqueueRemoteThreadMutation(threadRef, "write", (transport) =>
            transport.remove(threadRef, messageId),
          );
        }
      },
      clearThread: (threadRef) => {
        const key = scopedThreadKey(threadRef);
        clearThreadLocalAndSyncedState(key);
        pruneBookmarkRuntimeState(key);
        enqueueRemoteThreadMutation(threadRef, "clear", (transport) =>
          transport.clearThread(threadRef),
        );
      },
    }),
    {
      name: TURN_BOOKMARKS_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({
        byThreadKey: state.byThreadKey,
        serverSyncedThreads: state.serverSyncedThreads,
      }),
      migrate: (persisted) => migratePersistedTurnBookmarkState(persisted),
      merge: (persisted, current) => ({
        ...current,
        ...migratePersistedTurnBookmarkState(persisted),
      }),
    },
  ),
);

export function selectThreadBookmarks(
  byThreadKey: Readonly<Record<string, ReadonlyArray<TurnBookmark>>> | null | undefined,
  ref: ScopedThreadRef | null | undefined,
): ReadonlyArray<TurnBookmark> {
  if (!ref || !byThreadKey || typeof byThreadKey !== "object") return EMPTY_TURN_BOOKMARKS;
  const candidate = byThreadKey[scopedThreadKey(ref)];
  return Array.isArray(candidate) ? candidate : EMPTY_TURN_BOOKMARKS;
}

interface ThreadStoreBinding {
  activeConsumers: number;
  readonly subscribe: (onStoreChange: () => void) => () => void;
  readonly getSnapshot: () => ReadonlyArray<TurnBookmark>;
}

const EMPTY_THREAD_STORE_BINDING: ThreadStoreBinding = {
  activeConsumers: 0,
  subscribe: (onStoreChange) => useTurnBookmarkStore.subscribe(onStoreChange),
  getSnapshot: () => EMPTY_TURN_BOOKMARKS,
};

const threadStoreBindingsByKey = new Map<string, ThreadStoreBinding>();

function getThreadStoreBinding(
  environmentId: ScopedThreadRef["environmentId"] | null,
  threadId: ScopedThreadRef["threadId"] | null,
): ThreadStoreBinding {
  if (environmentId === null || threadId === null) {
    return EMPTY_THREAD_STORE_BINDING;
  }
  const threadRef: ScopedThreadRef = { environmentId, threadId };
  const key = scopedThreadKey(threadRef);
  const existing = threadStoreBindingsByKey.get(key);
  if (existing) {
    return existing;
  }
  const binding: ThreadStoreBinding = {
    activeConsumers: 0,
    subscribe: (onStoreChange) => {
      if (!threadStoreBindingsByKey.has(key)) {
        threadStoreBindingsByKey.set(key, binding);
      }
      binding.activeConsumers += 1;
      const unsubscribeStore = useTurnBookmarkStore.subscribe(onStoreChange);
      const releaseSync = retainTurnBookmarkThreadSync(threadRef);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        releaseSync();
        unsubscribeStore();
        binding.activeConsumers -= 1;
        if (binding.activeConsumers <= 0 && threadStoreBindingsByKey.get(key) === binding) {
          threadStoreBindingsByKey.delete(key);
        }
      };
    },
    getSnapshot: () =>
      selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, threadRef),
  };
  return binding;
}

function getEmptyServerTurnBookmarks(): ReadonlyArray<TurnBookmark> {
  return EMPTY_TURN_BOOKMARKS;
}

export function useThreadTurnBookmarks(
  threadRef: ScopedThreadRef | null | undefined,
): ReadonlyArray<TurnBookmark> {
  const binding = getThreadStoreBinding(
    threadRef?.environmentId ?? null,
    threadRef?.threadId ?? null,
  );
  return useSyncExternalStore(binding.subscribe, binding.getSnapshot, getEmptyServerTurnBookmarks);
}

export function isTurnMessageBookmarked(
  byThreadKey: Readonly<Record<string, ReadonlyArray<TurnBookmark>>> | null | undefined,
  ref: ScopedThreadRef | null | undefined,
  messageId: MessageId,
): boolean {
  const entries = selectThreadBookmarks(byThreadKey, ref);
  return entries.some((entry) => entry?.messageId === messageId);
}

export function requestTurnBookmarkReveal(input: {
  readonly source?: "bot";
  readonly threadKey: string;
  readonly messageId: MessageId;
}): TurnBookmarkRevealRequest {
  nextBookmarkRevealId += 1;
  const request: TurnBookmarkRevealRequest = {
    requestId: nextBookmarkRevealId,
    ...(input.source ? { source: input.source } : {}),
    threadKey: input.threadKey,
    messageId: input.messageId,
  };
  pendingBookmarkReveals.set(input.threadKey, request);
  lastRevealedBookmarkByThread.set(input.threadKey, input.messageId);
  emitRevealChange();
  return request;
}

export function peekTurnBookmarkReveal(threadKey: string): TurnBookmarkRevealRequest | null {
  return pendingBookmarkReveals.get(threadKey) ?? null;
}

export function consumeTurnBookmarkReveal(threadKey: string, requestId: number): void {
  const existing = pendingBookmarkReveals.get(threadKey);
  if (existing?.requestId === requestId) {
    pendingBookmarkReveals.delete(threadKey);
    emitRevealChange();
  }
}

function subscribeTurnBookmarkReveal(listener: () => void): () => void {
  bookmarkRevealListeners.add(listener);
  return () => {
    bookmarkRevealListeners.delete(listener);
  };
}

export function usePendingTurnBookmarkReveal(threadKey: string): TurnBookmarkRevealRequest | null {
  return useSyncExternalStore(
    subscribeTurnBookmarkReveal,
    () => pendingBookmarkReveals.get(threadKey) ?? null,
    () => null,
  );
}

export function stepTurnBookmark(
  threadRef: ScopedThreadRef,
  direction: "previous" | "next",
  turnItems: ReadonlyArray<TurnBookmarkTurnItem>,
  revealTargetKey?: string,
): boolean {
  const stored = selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, threadRef);
  if (stored.length === 0) return false;
  const orderedIds = resolveOrderedThreadBookmarkIds(stored, turnItems);
  const targetKey = revealTargetKey ?? scopedThreadKey(threadRef);
  const nextMessageId = resolveAdjacentTurnBookmark({
    orderedMessageIds: orderedIds,
    currentMessageId: lastRevealedBookmarkByThread.get(targetKey) ?? null,
    direction,
  });
  if (nextMessageId === null) return false;
  requestTurnBookmarkReveal({ threadKey: targetKey, messageId: nextMessageId });
  return true;
}

export function triggerTurnBookmarkHighlight(threadKey: string, messageId: MessageId): void {
  const previousTimer = highlightTimersByThread.get(threadKey);
  if (previousTimer !== undefined) {
    clearTimeout(previousTimer);
  }
  highlightedBookmarkByThread.set(threadKey, messageId);
  emitHighlightChange();
  const timer = setTimeout(() => {
    highlightTimersByThread.delete(threadKey);
    if (highlightedBookmarkByThread.get(threadKey) === messageId) {
      highlightedBookmarkByThread.delete(threadKey);
      emitHighlightChange();
    }
  }, BOOKMARK_HIGHLIGHT_DURATION_MS);
  highlightTimersByThread.set(threadKey, timer);
}

export function refreshTurnBookmarkHighlight(threadKey: string, messageId: MessageId): void {
  if (highlightedBookmarkByThread.get(threadKey) !== messageId) {
    return;
  }
  triggerTurnBookmarkHighlight(threadKey, messageId);
}

function subscribeTurnBookmarkHighlight(listener: () => void): () => void {
  highlightListeners.add(listener);
  return () => {
    highlightListeners.delete(listener);
  };
}

export function peekTurnBookmarkHighlight(threadKey: string): MessageId | null {
  return highlightedBookmarkByThread.get(threadKey) ?? null;
}

export function useIsTurnBookmarkHighlighted(threadKey: string, messageId: MessageId): boolean {
  return useSyncExternalStore(
    subscribeTurnBookmarkHighlight,
    () => peekTurnBookmarkHighlight(threadKey) === messageId,
    () => false,
  );
}

export async function flushTurnBookmarkRemoteMutations(threadRef: ScopedThreadRef): Promise<void> {
  await (mutationQueueByThread.get(scopedThreadKey(threadRef)) ?? Promise.resolve());
}

export function clearTurnBookmarkReveals(): void {
  const hadReveals = pendingBookmarkReveals.size > 0;
  transportGeneration += 1;
  pendingBookmarkReveals.clear();
  lastRevealedBookmarkByThread.clear();
  latestServerSnapshotByThread.clear();
  minRevisionByThread.clear();
  unmigratedLocalByThread.clear();
  inFlightMutationsByThread.clear();
  mutationQueueByThread.clear();
  if (hadReveals) {
    emitRevealChange();
  }
  for (const timer of highlightTimersByThread.values()) {
    clearTimeout(timer);
  }
  highlightTimersByThread.clear();
  if (highlightedBookmarkByThread.size > 0) {
    highlightedBookmarkByThread.clear();
    emitHighlightChange();
  }
}
