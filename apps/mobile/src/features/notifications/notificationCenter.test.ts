import {
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import {
  buildNotificationCenterItemId,
  clearAllNotifications,
  countActionNotifications,
  countUnreadNotifications,
  dismissNotification,
  filterNotificationItems,
  groupNotificationItemsByDay,
  markAllNotificationsRead,
  markGuideNotificationsRead,
  markNotificationRead,
  markPickBatchNotificationsRead,
  markThreadNotificationsRead,
  type NotificationCenterItem,
  parseActiveNotificationPath,
  restoreNotification,
  upsertNotificationCenterItem,
} from "./notificationCenter";

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("proj-1");
const THREAD_1 = ThreadId.make("thread-1");
const THREAD_2 = ThreadId.make("thread-2");
const RUN_1 = RunId.make("run-1");
const BATCH_1 = TurnItemId.make("batch-1");

function makeItem(overrides: Partial<NotificationCenterItem> = {}): NotificationCenterItem {
  return {
    id: "n-1",
    environmentId: ENV_ID,
    threadId: THREAD_1,
    projectId: PROJECT_ID,
    threadTitle: "Fix OAuth refresh",
    category: "completion",
    createdAt: "2026-11-30T15:00:00.000Z",
    readAt: null,
    target: {
      kind: "thread",
      runId: RUN_1,
      childThread: null,
    },
    ...overrides,
  };
}

describe("mobile notificationCenter", () => {
  it("upserts, deduplicates by id, sorts newest first, and caps length", () => {
    const older = makeItem({ id: "a", createdAt: "2026-11-30T10:00:00.000Z" });
    const newer = makeItem({ id: "b", createdAt: "2026-11-30T12:00:00.000Z" });
    const updatedOlder = makeItem({
      id: "a",
      createdAt: "2026-11-30T14:00:00.000Z",
      threadTitle: "Updated title",
    });

    let items = upsertNotificationCenterItem([], older, 2);
    items = upsertNotificationCenterItem(items, newer, 2);
    expect(items.map((item) => item.id)).toEqual(["b", "a"]);

    items = upsertNotificationCenterItem(items, updatedOlder, 2);
    expect(items.map((item) => item.id)).toEqual(["a", "b"]);
    expect(items[0]?.threadTitle).toBe("Updated title");

    const third = makeItem({ id: "c", createdAt: "2026-11-30T16:00:00.000Z" });
    items = upsertNotificationCenterItem(items, third, 2);
    expect(items.map((item) => item.id)).toEqual(["c", "a"]);
  });

  it("filters by all, unread, and needs-action categories and computes counts", () => {
    const items: ReadonlyArray<NotificationCenterItem> = [
      makeItem({ id: "1", category: "approval", readAt: null }),
      makeItem({
        id: "2",
        category: "picks",
        readAt: "2026-11-30T15:05:00.000Z",
        target: {
          kind: "picks",
          batchId: BATCH_1,
          batchTitle: "Icon variants",
          firstPrompt: "Which icon reads better?",
        },
      }),
      makeItem({ id: "3", category: "completion", readAt: null }),
      makeItem({ id: "4", category: "failed", readAt: "2026-11-30T15:10:00.000Z" }),
    ];

    expect(countUnreadNotifications(items)).toBe(2);
    expect(countActionNotifications(items)).toBe(2);
    expect(filterNotificationItems(items, "all").map((i) => i.id)).toEqual(["1", "2", "3", "4"]);
    expect(filterNotificationItems(items, "unread").map((i) => i.id)).toEqual(["1", "3"]);
    expect(filterNotificationItems(items, "action").map((i) => i.id)).toEqual(["1", "2"]);
  });

  it("groups notifications into today and earlier relative to local midnight", () => {
    const now = new Date(2026, 10, 30, 18, 0, 0).getTime();
    const todayIso = new Date(2026, 10, 30, 9, 30, 0).toISOString();
    const yesterdayIso = new Date(2026, 10, 29, 23, 59, 0).toISOString();

    const grouped = groupNotificationItemsByDay(
      [
        makeItem({ id: "today", createdAt: todayIso }),
        makeItem({ id: "earlier", createdAt: yesterdayIso }),
      ],
      now,
    );

    expect(grouped.today.map((i) => i.id)).toEqual(["today"]);
    expect(grouped.earlier.map((i) => i.id)).toEqual(["earlier"]);
  });

  it("marks single, thread, pick-batch, guide, and all notifications read", () => {
    const readAt = "2026-11-30T16:00:00.000Z";
    const threadItem = makeItem({ id: "t1", threadId: THREAD_1 });
    const otherThreadItem = makeItem({ id: "t2", threadId: THREAD_2 });
    const pickItem = makeItem({
      id: "p1",
      threadId: THREAD_1,
      category: "picks",
      target: {
        kind: "picks",
        batchId: BATCH_1,
        batchTitle: "Icons",
        firstPrompt: "Pick one",
      },
    });
    const guideItem = makeItem({
      id: "g1",
      threadId: null,
      category: "guide-ready",
      target: {
        kind: "pull-request-guide",
        runKey: "guide-run-1",
        repository: "pingdotgg/t3code",
        number: 418,
        host: null,
      },
    });

    const all = [threadItem, otherThreadItem, pickItem, guideItem];

    // Thread read only marks thread-target items for that thread, not Picks items.
    const afterThreadRead = markThreadNotificationsRead(all, ENV_ID, THREAD_1, readAt);
    expect(afterThreadRead.find((i) => i.id === "t1")?.readAt).toBe(readAt);
    expect(afterThreadRead.find((i) => i.id === "p1")?.readAt).toBeNull();
    expect(afterThreadRead.find((i) => i.id === "t2")?.readAt).toBeNull();

    const afterPickRead = markPickBatchNotificationsRead(afterThreadRead, ENV_ID, BATCH_1, readAt);
    expect(afterPickRead.find((i) => i.id === "p1")?.readAt).toBe(readAt);

    const afterGuideRead = markGuideNotificationsRead(afterPickRead, ENV_ID, "guide-run-1", readAt);
    expect(afterGuideRead.find((i) => i.id === "g1")?.readAt).toBe(readAt);

    const afterSingle = markNotificationRead(all, "t2", readAt);
    expect(afterSingle.find((i) => i.id === "t2")?.readAt).toBe(readAt);

    const afterAll = markAllNotificationsRead(all, readAt);
    expect(countUnreadNotifications(afterAll)).toBe(0);
  });

  it("dismisses, restores at original index for undo, and clears all", () => {
    const items = [makeItem({ id: "a" }), makeItem({ id: "b" }), makeItem({ id: "c" })];
    const dismissed = dismissNotification(items, "b");
    expect(dismissed.map((i) => i.id)).toEqual(["a", "c"]);

    const restored = restoreNotification(dismissed, items[1]!, 1);
    expect(restored.map((i) => i.id)).toEqual(["a", "b", "c"]);

    expect(clearAllNotifications(restored)).toEqual([]);
  });

  it("builds stable item ids for completion and attention notifications", () => {
    expect(
      buildNotificationCenterItemId({
        environmentId: ENV_ID,
        threadId: THREAD_1,
        kind: "completion",
        attention: null,
        latestRunId: RUN_1,
        completedAt: 123,
        createdAt: "2026-11-30T15:00:00.000Z",
      }),
    ).toBe("env-1:thread-1:completion:run-1");

    expect(
      buildNotificationCenterItemId({
        environmentId: ENV_ID,
        threadId: THREAD_1,
        kind: "attention",
        attention: "run-1:approval",
        latestRunId: RUN_1,
        completedAt: null,
        createdAt: "2026-11-30T15:00:00.000Z",
      }),
    ).toBe("env-1:thread-1:attention:run-1:approval");
  });

  it("parses active thread and pick-batch pathnames for auto-read tracking", () => {
    expect(parseActiveNotificationPath("/threads/env-1/thread-1")).toEqual({
      thread: { environmentId: "env-1", threadId: "thread-1" },
      pickBatch: null,
    });
    expect(parseActiveNotificationPath("/picks/env-1/thread-1/batch-1")).toEqual({
      thread: null,
      pickBatch: { environmentId: "env-1", batchId: "batch-1" },
    });
    expect(parseActiveNotificationPath("/")).toEqual({
      thread: null,
      pickBatch: null,
    });
  });
});
