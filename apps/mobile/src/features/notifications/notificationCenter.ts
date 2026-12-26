import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import { writeFileAtomically } from "../../lib/atomic-file";

export const NOTIFICATION_CENTER_FILENAME = "notification-center.json";
const MAX_NOTIFICATION_CENTER_ITEMS = 50;

export const NotificationCategorySchema = Schema.Literals([
  "approval",
  "input",
  "request",
  "limited",
  "failed",
  "completion",
  "guide-ready",
  "guide-failed",
  "picks",
]);
export type NotificationCategory = typeof NotificationCategorySchema.Type;

export type NotificationFilter = "all" | "unread" | "action";

const NotificationChildThreadSchema = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  title: Schema.String,
  sideChat: Schema.Boolean,
});
export type NotificationChildThread = typeof NotificationChildThreadSchema.Type;

const ThreadNotificationTargetSchema = Schema.Struct({
  kind: Schema.Literal("thread"),
  runId: Schema.NullOr(RunId),
  childThread: Schema.NullOr(NotificationChildThreadSchema),
});

const PullRequestGuideNotificationTargetSchema = Schema.Struct({
  kind: Schema.Literal("pull-request-guide"),
  runKey: Schema.String,
  repository: Schema.String,
  number: Schema.Number,
  host: Schema.NullOr(Schema.String),
});

const PicksNotificationTargetSchema = Schema.Struct({
  kind: Schema.Literal("picks"),
  batchId: TurnItemId,
  batchTitle: Schema.String,
  firstPrompt: Schema.String,
});

const NotificationTargetSchema = Schema.Union([
  ThreadNotificationTargetSchema,
  PullRequestGuideNotificationTargetSchema,
  PicksNotificationTargetSchema,
]);
export type NotificationTarget = typeof NotificationTargetSchema.Type;

const NotificationCenterItemSchema = Schema.Struct({
  id: Schema.String,
  environmentId: EnvironmentId,
  threadId: Schema.NullOr(ThreadId),
  projectId: ProjectId,
  threadTitle: Schema.String,
  category: NotificationCategorySchema,
  createdAt: Schema.String,
  readAt: Schema.NullOr(Schema.String),
  target: Schema.optionalKey(NotificationTargetSchema),
});
export type NotificationCenterItem = typeof NotificationCenterItemSchema.Type;

export const NotificationCenterItemsSchema = Schema.Array(NotificationCenterItemSchema);

const decodeItemsJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(NotificationCenterItemsSchema),
);
const encodeItemsJson = Schema.encodeSync(Schema.fromJsonString(NotificationCenterItemsSchema));

const EMPTY_ITEMS: ReadonlyArray<NotificationCenterItem> = [];

export function isActionNotificationCategory(category: NotificationCategory): boolean {
  return (
    category === "approval" ||
    category === "input" ||
    category === "request" ||
    category === "picks"
  );
}

export function buildNotificationCenterItemId(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly kind: "completion" | "attention";
  readonly attention: string | null;
  readonly latestRunId: string | null | undefined;
  readonly completedAt: number | null;
  readonly createdAt: string;
}): string {
  const base = `${input.environmentId}:${input.threadId}`;
  if (input.kind === "completion") {
    const token =
      input.latestRunId ??
      (input.completedAt !== null ? String(input.completedAt) : input.createdAt);
    return `${base}:completion:${token}`;
  }
  return `${base}:attention:${input.attention ?? input.createdAt}`;
}

export function upsertNotificationCenterItem(
  items: ReadonlyArray<NotificationCenterItem>,
  incoming: NotificationCenterItem,
  maxItems = MAX_NOTIFICATION_CENTER_ITEMS,
): ReadonlyArray<NotificationCenterItem> {
  const withoutExisting = items.filter((item) => item.id !== incoming.id);
  const next = [incoming, ...withoutExisting];
  next.sort((left, right) => {
    const leftTime = Date.parse(left.createdAt);
    const rightTime = Date.parse(right.createdAt);
    if (Number.isNaN(leftTime) || Number.isNaN(rightTime)) {
      return right.createdAt.localeCompare(left.createdAt);
    }
    return rightTime - leftTime;
  });
  return next.slice(0, maxItems);
}

export function markNotificationRead(
  items: ReadonlyArray<NotificationCenterItem>,
  id: string,
  readAt: string,
): ReadonlyArray<NotificationCenterItem> {
  let changed = false;
  const next = items.map((item) => {
    if (item.id !== id || item.readAt !== null) return item;
    changed = true;
    return { ...item, readAt };
  });
  return changed ? next : items;
}

export function markThreadNotificationsRead(
  items: ReadonlyArray<NotificationCenterItem>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  readAt: string,
): ReadonlyArray<NotificationCenterItem> {
  let changed = false;
  const next = items.map((item) => {
    const isThreadTarget = item.target === undefined || item.target.kind === "thread";
    if (
      !isThreadTarget ||
      item.environmentId !== environmentId ||
      item.threadId !== threadId ||
      item.readAt !== null
    ) {
      return item;
    }
    changed = true;
    return { ...item, readAt };
  });
  return changed ? next : items;
}

export function markPickBatchNotificationsRead(
  items: ReadonlyArray<NotificationCenterItem>,
  environmentId: EnvironmentId,
  batchId: TurnItemId,
  readAt: string,
): ReadonlyArray<NotificationCenterItem> {
  let changed = false;
  const next = items.map((item) => {
    if (
      item.target?.kind !== "picks" ||
      item.environmentId !== environmentId ||
      item.target.batchId !== batchId ||
      item.readAt !== null
    ) {
      return item;
    }
    changed = true;
    return { ...item, readAt };
  });
  return changed ? next : items;
}

export function markGuideNotificationsRead(
  items: ReadonlyArray<NotificationCenterItem>,
  environmentId: EnvironmentId,
  runKey: string,
  readAt: string,
): ReadonlyArray<NotificationCenterItem> {
  let changed = false;
  const next = items.map((item) => {
    if (
      item.target?.kind !== "pull-request-guide" ||
      item.environmentId !== environmentId ||
      item.target.runKey !== runKey ||
      item.readAt !== null
    ) {
      return item;
    }
    changed = true;
    return { ...item, readAt };
  });
  return changed ? next : items;
}

export function markAllNotificationsRead(
  items: ReadonlyArray<NotificationCenterItem>,
  readAt: string,
): ReadonlyArray<NotificationCenterItem> {
  let changed = false;
  const next = items.map((item) => {
    if (item.readAt !== null) return item;
    changed = true;
    return { ...item, readAt };
  });
  return changed ? next : items;
}

export function dismissNotification(
  items: ReadonlyArray<NotificationCenterItem>,
  id: string,
): ReadonlyArray<NotificationCenterItem> {
  const next = items.filter((item) => item.id !== id);
  return next.length === items.length ? items : next;
}

export function restoreNotification(
  items: ReadonlyArray<NotificationCenterItem>,
  item: NotificationCenterItem,
  index: number,
  maxItems = MAX_NOTIFICATION_CENTER_ITEMS,
): ReadonlyArray<NotificationCenterItem> {
  if (items.some((existing) => existing.id === item.id)) return items;
  const clamped = Math.max(0, Math.min(index, items.length));
  const next = [...items.slice(0, clamped), item, ...items.slice(clamped)];
  return next.slice(0, maxItems);
}

export function clearAllNotifications(
  items: ReadonlyArray<NotificationCenterItem>,
): ReadonlyArray<NotificationCenterItem> {
  return items.length === 0 ? items : EMPTY_ITEMS;
}

export function pruneNotifications(
  items: ReadonlyArray<NotificationCenterItem>,
  shouldRemove: (item: NotificationCenterItem) => boolean,
): ReadonlyArray<NotificationCenterItem> {
  const next = items.filter((item) => !shouldRemove(item));
  return next.length === items.length ? items : next;
}

export function countUnreadNotifications(items: ReadonlyArray<NotificationCenterItem>): number {
  let count = 0;
  for (const item of items) {
    if (item.readAt === null) count += 1;
  }
  return count;
}

export function countActionNotifications(items: ReadonlyArray<NotificationCenterItem>): number {
  let count = 0;
  for (const item of items) {
    if (isActionNotificationCategory(item.category)) count += 1;
  }
  return count;
}

export function filterNotificationItems(
  items: ReadonlyArray<NotificationCenterItem>,
  filter: NotificationFilter,
): ReadonlyArray<NotificationCenterItem> {
  if (filter === "all") return items;
  if (filter === "unread") return items.filter((item) => item.readAt === null);
  return items.filter((item) => isActionNotificationCategory(item.category));
}

export interface NotificationDaySections {
  readonly today: ReadonlyArray<NotificationCenterItem>;
  readonly earlier: ReadonlyArray<NotificationCenterItem>;
}

export function groupNotificationItemsByDay(
  items: ReadonlyArray<NotificationCenterItem>,
  nowMs: number,
): NotificationDaySections {
  const nowDate = new Date(nowMs);
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime();
  const today: Array<NotificationCenterItem> = [];
  const earlier: Array<NotificationCenterItem> = [];
  for (const item of items) {
    const parsed = Date.parse(item.createdAt);
    if (!Number.isNaN(parsed) && parsed >= startOfToday) {
      today.push(item);
    } else {
      earlier.push(item);
    }
  }
  return { today, earlier };
}

export function parseActiveNotificationPath(pathname: string): {
  readonly thread: { readonly environmentId: string; readonly threadId: string } | null;
  readonly pickBatch: { readonly environmentId: string; readonly batchId: string } | null;
} {
  const threadMatch = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (threadMatch?.[1] && threadMatch[2]) {
    try {
      return {
        thread: {
          environmentId: decodeURIComponent(threadMatch[1]),
          threadId: decodeURIComponent(threadMatch[2]),
        },
        pickBatch: null,
      };
    } catch {
      return { thread: null, pickBatch: null };
    }
  }
  const pickMatch = /^\/picks\/([^/]+)\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (pickMatch?.[1] && pickMatch[3]) {
    try {
      return {
        thread: null,
        pickBatch: {
          environmentId: decodeURIComponent(pickMatch[1]),
          batchId: decodeURIComponent(pickMatch[3]),
        },
      };
    } catch {
      return { thread: null, pickBatch: null };
    }
  }
  return { thread: null, pickBatch: null };
}

let storedItems: ReadonlyArray<NotificationCenterItem> = EMPTY_ITEMS;
let openState = false;
let hydrationPromise: Promise<void> | null = null;
const itemListeners = new Set<() => void>();
const openListeners = new Set<() => void>();

function emitItems(): void {
  for (const listener of itemListeners) listener();
}

function emitOpen(): void {
  for (const listener of openListeners) listener();
}

function persistItems(next: ReadonlyArray<NotificationCenterItem>): void {
  void (async () => {
    try {
      const { File, Paths } = await import("expo-file-system");
      const file = new File(Paths.document, NOTIFICATION_CENTER_FILENAME);
      await writeFileAtomically(file, encodeItemsJson(next));
    } catch {
      // Ignore persistence failures on unsupported test/runtime environments.
    }
  })();
}

function setItems(next: ReadonlyArray<NotificationCenterItem>): void {
  if (next === storedItems) return;
  storedItems = next;
  emitItems();
  persistItems(next);
}

export function hydrateNotificationCenter(): Promise<void> {
  hydrationPromise ??= (async () => {
    try {
      const { File, Paths } = await import("expo-file-system");
      const file = new File(Paths.document, NOTIFICATION_CENTER_FILENAME);
      if (!file.exists) return;
      const raw = await file.text();
      if (!raw.trim()) return;
      const decoded = decodeItemsJson(raw);
      if (decoded.length === 0) return;
      // Merge anything recorded before hydration completed on top of hydrated items.
      let merged: ReadonlyArray<NotificationCenterItem> = decoded;
      for (let i = storedItems.length - 1; i >= 0; i -= 1) {
        const item = storedItems[i];
        if (item !== undefined) merged = upsertNotificationCenterItem(merged, item);
      }
      storedItems = merged;
      emitItems();
    } catch {
      // Corrupt or unavailable storage starts empty.
    }
  })();
  return hydrationPromise;
}

export function getStoredNotificationCenterItems(): ReadonlyArray<NotificationCenterItem> {
  return storedItems;
}

export function recordNotificationCenterItem(item: NotificationCenterItem): void {
  setItems(upsertNotificationCenterItem(storedItems, item));
}

export function markStoredNotificationRead(id: string, readAt = new Date().toISOString()): void {
  setItems(markNotificationRead(storedItems, id, readAt));
}

export function markStoredThreadNotificationsRead(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  readAt = new Date().toISOString(),
): void {
  setItems(markThreadNotificationsRead(storedItems, environmentId, threadId, readAt));
}

export function markStoredPickBatchNotificationsRead(
  environmentId: EnvironmentId,
  batchId: TurnItemId,
  readAt = new Date().toISOString(),
): void {
  setItems(markPickBatchNotificationsRead(storedItems, environmentId, batchId, readAt));
}

export function markStoredGuideNotificationsRead(
  environmentId: EnvironmentId,
  runKey: string,
  readAt = new Date().toISOString(),
): void {
  setItems(markGuideNotificationsRead(storedItems, environmentId, runKey, readAt));
}

export function markAllStoredNotificationsRead(readAt = new Date().toISOString()): void {
  setItems(markAllNotificationsRead(storedItems, readAt));
}

export function dismissStoredNotification(id: string): {
  readonly item: NotificationCenterItem;
  readonly index: number;
} | null {
  const index = storedItems.findIndex((item) => item.id === id);
  if (index === -1) return null;
  const item = storedItems[index];
  if (item === undefined) return null;
  setItems(dismissNotification(storedItems, id));
  return { item, index };
}

export function restoreStoredNotification(item: NotificationCenterItem, index: number): void {
  setItems(restoreNotification(storedItems, item, index));
}

export function clearAllStoredNotifications(): ReadonlyArray<NotificationCenterItem> {
  const previous = storedItems;
  setItems(clearAllNotifications(storedItems));
  return previous;
}

export function restoreAllStoredNotifications(
  previous: ReadonlyArray<NotificationCenterItem>,
): void {
  setItems(previous);
}

export function pruneStoredNotifications(
  shouldRemove: (item: NotificationCenterItem) => boolean,
): void {
  setItems(pruneNotifications(storedItems, shouldRemove));
}

/** Test helper: resets in-memory store without touching disk. */
export function resetNotificationCenterForTest(): void {
  storedItems = EMPTY_ITEMS;
  openState = false;
  hydrationPromise = null;
  emitItems();
  emitOpen();
}

export function openNotificationCenter(): void {
  if (openState) return;
  openState = true;
  emitOpen();
}

export function closeNotificationCenter(): void {
  if (!openState) return;
  openState = false;
  emitOpen();
}

export function toggleNotificationCenter(): void {
  openState = !openState;
  emitOpen();
}

function subscribeItems(listener: () => void): () => void {
  itemListeners.add(listener);
  return () => {
    itemListeners.delete(listener);
  };
}

function subscribeOpen(listener: () => void): () => void {
  openListeners.add(listener);
  return () => {
    openListeners.delete(listener);
  };
}

export function useNotificationCenterItems(): ReadonlyArray<NotificationCenterItem> {
  return useSyncExternalStore(
    subscribeItems,
    getStoredNotificationCenterItems,
    getStoredNotificationCenterItems,
  );
}

export function useNotificationCenterUnreadCount(): number {
  const items = useNotificationCenterItems();
  return countUnreadNotifications(items);
}

export function useNotificationCenterOpen(): boolean {
  return useSyncExternalStore(
    subscribeOpen,
    () => openState,
    () => openState,
  );
}
