import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

import type { ThreadNotificationKind } from "./components/ThreadNotificationCoordinator.logic";
import {
  readLocalStorageValue,
  useLocalStorage,
  writeLocalStorageValue,
} from "./hooks/useLocalStorage";
import { isFeatureEnabled } from "./featureControls";

export const NOTIFICATION_CENTER_STORAGE_KEY = "t3code:notification-center:v1";
const MAX_NOTIFICATION_CENTER_ITEMS = 50;

const NotificationCategorySchema = Schema.Literals([
  "approval",
  "input",
  "request",
  "limited",
  "failed",
  "completion",
  "guide-ready",
  "guide-failed",
  "picks",
  "usage-reset",
]);
export type NotificationCategory = typeof NotificationCategorySchema.Type;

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

const EMPTY_NOTIFICATION_CENTER_ITEMS: ReadonlyArray<NotificationCenterItem> = [];

export interface NotificationTimelineRevealRequest {
  readonly requestId: number;
  readonly threadKey: string;
  readonly runId: RunId | null;
}

let nextRevealRequestId = 0;
const pendingTimelineReveals = new Map<string, NotificationTimelineRevealRequest>();
const timelineRevealListeners = new Set<(request: NotificationTimelineRevealRequest) => void>();

export function requestNotificationTimelineReveal(input: {
  readonly threadKey: string;
  readonly runId: RunId | null;
}): NotificationTimelineRevealRequest {
  nextRevealRequestId += 1;
  const request: NotificationTimelineRevealRequest = {
    requestId: nextRevealRequestId,
    threadKey: input.threadKey,
    runId: input.runId,
  };
  pendingTimelineReveals.set(input.threadKey, request);
  for (const listener of timelineRevealListeners) listener(request);
  return request;
}

export function peekNotificationTimelineReveal(
  threadKey: string,
): NotificationTimelineRevealRequest | null {
  return pendingTimelineReveals.get(threadKey) ?? null;
}

export function consumeNotificationTimelineReveal(threadKey: string, requestId: number): void {
  const existing = pendingTimelineReveals.get(threadKey);
  if (existing?.requestId === requestId) {
    pendingTimelineReveals.delete(threadKey);
  }
}

export function subscribeNotificationTimelineReveal(
  listener: (request: NotificationTimelineRevealRequest) => void,
): () => void {
  timelineRevealListeners.add(listener);
  return () => {
    timelineRevealListeners.delete(listener);
  };
}

export function clearNotificationTimelineReveals(): void {
  pendingTimelineReveals.clear();
}

function isThreadTargetItem(item: NotificationCenterItem): boolean {
  return item.target === undefined || item.target.kind === "thread";
}

export function resolveNotificationCategory(
  kind: ThreadNotificationKind,
  status: string | null | undefined,
): NotificationCategory {
  if (kind === "completion") return "completion";
  switch (status) {
    case "approval":
      return "approval";
    case "limited":
      return "limited";
    case "failed":
      return "failed";
    case "request":
      return "request";
    default:
      return "input";
  }
}

export function buildNotificationCenterItemId(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly kind: ThreadNotificationKind;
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
  next: NotificationCenterItem,
  maxItems = MAX_NOTIFICATION_CENTER_ITEMS,
): ReadonlyArray<NotificationCenterItem> {
  const updated: NotificationCenterItem[] = [next];
  for (const existing of items) {
    if (existing.id === next.id) continue;
    const supersedesThreadAttention =
      next.category === "completion" &&
      next.threadId !== null &&
      isThreadTargetItem(existing) &&
      existing.environmentId === next.environmentId &&
      existing.threadId === next.threadId &&
      existing.category !== "completion" &&
      existing.readAt === null;
    const supersedesGuideFailure =
      next.category === "guide-ready" &&
      next.target?.kind === "pull-request-guide" &&
      existing.target?.kind === "pull-request-guide" &&
      existing.target.runKey === next.target.runKey &&
      existing.readAt === null;
    if (supersedesThreadAttention || supersedesGuideFailure) {
      updated.push({ ...existing, readAt: next.createdAt });
    } else {
      updated.push(existing);
    }
    if (updated.length >= maxItems) break;
  }
  return updated.slice(0, maxItems);
}

export function markThreadNotificationsRead(
  items: ReadonlyArray<NotificationCenterItem>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  readAt: string,
): ReadonlyArray<NotificationCenterItem> {
  let changed = false;
  const next = items.map((item) => {
    if (item.readAt !== null || !isThreadTargetItem(item)) {
      return item;
    }
    const matchesParent = item.environmentId === environmentId && item.threadId === threadId;
    const matchesChild =
      item.target?.kind === "thread" &&
      item.target.childThread?.environmentId === environmentId &&
      item.target.childThread.threadId === threadId;
    if (matchesParent || matchesChild) {
      changed = true;
      return { ...item, readAt };
    }
    return item;
  });
  return changed ? next : items;
}

export function markGuideNotificationsRead(
  items: ReadonlyArray<NotificationCenterItem>,
  runKey: string,
  readAt: string,
): ReadonlyArray<NotificationCenterItem> {
  let changed = false;
  const next = items.map((item) => {
    if (
      item.readAt === null &&
      item.target?.kind === "pull-request-guide" &&
      item.target.runKey === runKey
    ) {
      changed = true;
      return { ...item, readAt };
    }
    return item;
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
      item.readAt === null &&
      item.environmentId === environmentId &&
      item.target?.kind === "picks" &&
      item.target.batchId === batchId
    ) {
      changed = true;
      return { ...item, readAt };
    }
    return item;
  });
  return changed ? next : items;
}

export function markNotificationReadById(
  items: ReadonlyArray<NotificationCenterItem>,
  id: string,
  readAt: string,
): ReadonlyArray<NotificationCenterItem> {
  let changed = false;
  const next = items.map((item) => {
    if (item.id === id && item.readAt === null) {
      changed = true;
      return { ...item, readAt };
    }
    return item;
  });
  return changed ? next : items;
}

export function markAllNotificationsRead(
  items: ReadonlyArray<NotificationCenterItem>,
  readAt: string,
): ReadonlyArray<NotificationCenterItem> {
  let changed = false;
  const next = items.map((item) => {
    if (item.readAt === null) {
      changed = true;
      return { ...item, readAt };
    }
    return item;
  });
  return changed ? next : items;
}

export function dismissNotificationById(
  items: ReadonlyArray<NotificationCenterItem>,
  id: string,
): ReadonlyArray<NotificationCenterItem> {
  const next = items.filter((item) => item.id !== id);
  return next.length === items.length ? items : next;
}

export function pruneNotificationItems(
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

function updateStoredNotifications(
  updater: (
    current: ReadonlyArray<NotificationCenterItem>,
  ) => ReadonlyArray<NotificationCenterItem>,
): void {
  const current = readLocalStorageValue(
    NOTIFICATION_CENTER_STORAGE_KEY,
    EMPTY_NOTIFICATION_CENTER_ITEMS,
    NotificationCenterItemsSchema,
  );
  const next = updater(current);
  if (next !== current) {
    writeLocalStorageValue(
      NOTIFICATION_CENTER_STORAGE_KEY,
      next,
      EMPTY_NOTIFICATION_CENTER_ITEMS,
      NotificationCenterItemsSchema,
    );
  }
}

export function recordNotificationCenterItem(item: NotificationCenterItem): void {
  if (!isFeatureEnabled("notificationCenter")) {
    return;
  }
  writeLocalStorageValue(
    NOTIFICATION_CENTER_STORAGE_KEY,
    (current) => upsertNotificationCenterItem(current, item),
    EMPTY_NOTIFICATION_CENTER_ITEMS,
    NotificationCenterItemsSchema,
  );
}

export function markStoredNotificationRead(id: string, readAt: string): void {
  updateStoredNotifications((current) => markNotificationReadById(current, id, readAt));
}

export function markStoredThreadNotificationsRead(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  readAt: string,
): void {
  updateStoredNotifications((current) =>
    markThreadNotificationsRead(current, environmentId, threadId, readAt),
  );
}

export function markStoredGuideNotificationsRead(runKey: string, readAt: string): void {
  updateStoredNotifications((current) => markGuideNotificationsRead(current, runKey, readAt));
}

export function markStoredPickBatchNotificationsRead(
  environmentId: EnvironmentId,
  batchId: TurnItemId,
  readAt: string,
): void {
  updateStoredNotifications((current) =>
    markPickBatchNotificationsRead(current, environmentId, batchId, readAt),
  );
}

export function pruneStoredNotifications(
  shouldRemove: (item: NotificationCenterItem) => boolean,
): void {
  updateStoredNotifications((current) => pruneNotificationItems(current, shouldRemove));
}

export function useNotificationCenter() {
  const [items, setItems] = useLocalStorage(
    NOTIFICATION_CENTER_STORAGE_KEY,
    EMPTY_NOTIFICATION_CENTER_ITEMS,
    NotificationCenterItemsSchema,
  );
  const unreadCount = countUnreadNotifications(items);

  return {
    items,
    unreadCount,
    markRead: (id: string, readAt?: string) => {
      const stamp = readAt ?? new Date().toISOString();
      setItems((current) => markNotificationReadById(current, id, stamp));
    },
    markThreadRead: (environmentId: EnvironmentId, threadId: ThreadId, readAt?: string) => {
      const stamp = readAt ?? new Date().toISOString();
      setItems((current) => markThreadNotificationsRead(current, environmentId, threadId, stamp));
    },
    markGuideRead: (runKey: string, readAt?: string) => {
      const stamp = readAt ?? new Date().toISOString();
      setItems((current) => markGuideNotificationsRead(current, runKey, stamp));
    },
    markPickBatchRead: (environmentId: EnvironmentId, batchId: TurnItemId, readAt?: string) => {
      const stamp = readAt ?? new Date().toISOString();
      setItems((current) => markPickBatchNotificationsRead(current, environmentId, batchId, stamp));
    },
    markAllRead: (readAt?: string) => {
      const stamp = readAt ?? new Date().toISOString();
      setItems((current) => markAllNotificationsRead(current, stamp));
    },
    dismiss: (id: string) => {
      setItems((current) => dismissNotificationById(current, id));
    },
    clearAll: () => {
      setItems(EMPTY_NOTIFICATION_CENTER_ITEMS);
    },
  };
}
