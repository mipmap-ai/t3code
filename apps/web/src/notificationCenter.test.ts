import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  findTimelineRowIndexForRunId,
  type MessagesTimelineRow,
} from "./components/chat/MessagesTimeline.logic";
import {
  forgetTimelinePosition,
  readTimelinePosition,
  rememberTimelinePosition,
} from "./components/chat/timelineScrollAnchoring";
import {
  buildNotificationCenterItemId,
  clearNotificationTimelineReveals,
  consumeNotificationTimelineReveal,
  countUnreadNotifications,
  dismissNotificationById,
  markAllNotificationsRead,
  markGuideNotificationsRead,
  markNotificationReadById,
  markPickBatchNotificationsRead,
  markThreadNotificationsRead,
  type NotificationCenterItem,
  peekNotificationTimelineReveal,
  pruneNotificationItems,
  requestNotificationTimelineReveal,
  resolveNotificationCategory,
  subscribeNotificationTimelineReveal,
  upsertNotificationCenterItem,
} from "./notificationCenter";

const ENV_ONE = EnvironmentId.make("env-1");
const ENV_TWO = EnvironmentId.make("env-2");
const PROJECT_ONE = ProjectId.make("proj-1");
const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const THREAD_CHILD = ThreadId.make("thread-child");
const RUN_ONE = RunId.make("run-1");
const RUN_TWO = RunId.make("run-2");
const BATCH_ONE = TurnItemId.make("batch-1");

function makeItem(overrides: Partial<NotificationCenterItem> = {}): NotificationCenterItem {
  return {
    id: "env-1:thread-a:completion:run-1",
    environmentId: ENV_ONE,
    threadId: THREAD_A,
    projectId: PROJECT_ONE,
    threadTitle: "Alpha thread",
    category: "completion",
    createdAt: "2026-11-30T10:00:00.000Z",
    readAt: null,
    ...overrides,
  };
}

describe("resolveNotificationCategory", () => {
  it("maps completion and every attention status to its category", () => {
    expect(resolveNotificationCategory("completion", "ready")).toBe("completion");
    expect(resolveNotificationCategory("input", "approval")).toBe("approval");
    expect(resolveNotificationCategory("input", "limited")).toBe("limited");
    expect(resolveNotificationCategory("input", "failed")).toBe("failed");
    expect(resolveNotificationCategory("input", "request")).toBe("request");
    expect(resolveNotificationCategory("input", "input")).toBe("input");
  });
});

describe("buildNotificationCenterItemId", () => {
  it("keys completions by run id and attention alerts by attention key", () => {
    expect(
      buildNotificationCenterItemId({
        environmentId: ENV_ONE,
        threadId: THREAD_A,
        kind: "completion",
        attention: null,
        latestRunId: "run-42",
        completedAt: 1234,
        createdAt: "2026-11-30T10:00:00.000Z",
      }),
    ).toBe("env-1:thread-a:completion:run-42");

    expect(
      buildNotificationCenterItemId({
        environmentId: ENV_ONE,
        threadId: THREAD_A,
        kind: "input",
        attention: "approval:req-9",
        latestRunId: "run-42",
        completedAt: null,
        createdAt: "2026-11-30T10:00:00.000Z",
      }),
    ).toBe("env-1:thread-a:attention:approval:req-9");
  });
});

describe("notification center state transitions", () => {
  it("prepends new items, deduplicates matching ids, supersedes prior unread attention on completion without touching picks, and caps length", () => {
    const approval = makeItem({
      id: "env-1:thread-a:attention:approval:req-1",
      category: "approval",
      createdAt: "2026-11-30T10:00:00.000Z",
      target: { kind: "thread", runId: RUN_ONE, childThread: null },
    });
    const picksOnSameThread = makeItem({
      id: "env-1:picks:batch-1",
      threadId: THREAD_A,
      category: "picks",
      createdAt: "2026-11-30T10:00:30.000Z",
      target: {
        kind: "picks",
        batchId: BATCH_ONE,
        batchTitle: "Icon picks",
        firstPrompt: "Which icon reads best?",
      },
    });
    const otherUnread = makeItem({
      id: "env-1:thread-b:attention:input:req-2",
      threadId: THREAD_B,
      threadTitle: "Beta thread",
      category: "input",
      createdAt: "2026-11-30T10:01:00.000Z",
    });
    const completed = makeItem({
      id: "env-1:thread-a:completion:run-1",
      category: "completion",
      createdAt: "2026-11-30T10:02:00.000Z",
      target: { kind: "thread", runId: RUN_ONE, childThread: null },
    });

    const list = upsertNotificationCenterItem(
      [otherUnread, picksOnSameThread, approval],
      completed,
    );
    expect(list).toEqual([
      completed,
      otherUnread,
      picksOnSameThread,
      { ...approval, readAt: "2026-11-30T10:02:00.000Z" },
    ]);
    expect(countUnreadNotifications(list)).toBe(3);

    const deduped = upsertNotificationCenterItem(list, {
      ...otherUnread,
      threadTitle: "Beta thread renamed",
      createdAt: "2026-11-30T10:03:00.000Z",
    });
    expect(deduped.map((item) => item.id)).toEqual([
      otherUnread.id,
      completed.id,
      picksOnSameThread.id,
      approval.id,
    ]);
    expect(deduped[0]?.threadTitle).toBe("Beta thread renamed");

    const capped = upsertNotificationCenterItem(deduped, makeItem({ id: "extra" }), 2);
    expect(capped.map((item) => item.id)).toEqual(["extra", otherUnread.id]);
  });

  it("marks notifications read by parent thread, child subagent thread, guide runKey, or pick batchId", () => {
    const subagentAlert = makeItem({
      id: "subagent-1",
      threadId: THREAD_A,
      category: "approval",
      target: {
        kind: "thread",
        runId: RUN_ONE,
        childThread: {
          environmentId: ENV_ONE,
          threadId: THREAD_CHILD,
          title: "Database reviewer",
          sideChat: false,
        },
      },
    });
    const guideFailed = makeItem({
      id: "guide:env-1:org/repo#12:failed:1",
      threadId: null,
      threadTitle: "Add retry policy",
      category: "guide-failed",
      target: {
        kind: "pull-request-guide",
        runKey: "env-1:org/repo#12",
        repository: "org/repo",
        number: 12,
        host: null,
      },
    });
    const guideReady = makeItem({
      id: "guide:env-1:org/repo#12:ready:2",
      threadId: null,
      threadTitle: "Add retry policy",
      category: "guide-ready",
      createdAt: "2026-11-30T10:04:00.000Z",
      target: {
        kind: "pull-request-guide",
        runKey: "env-1:org/repo#12",
        repository: "org/repo",
        number: 12,
        host: null,
      },
    });
    const pickAlert = makeItem({
      id: "env-1:picks:batch-1",
      threadId: THREAD_A,
      category: "picks",
      target: {
        kind: "picks",
        batchId: BATCH_ONE,
        batchTitle: "Logo options",
        firstPrompt: "Which logo feels cleaner?",
      },
    });

    const supersededGuides = upsertNotificationCenterItem([guideFailed], guideReady);
    expect(supersededGuides).toEqual([
      guideReady,
      { ...guideFailed, readAt: "2026-11-30T10:04:00.000Z" },
    ]);

    const initial = [subagentAlert, guideReady, pickAlert];
    const afterChildOpen = markThreadNotificationsRead(
      initial,
      ENV_ONE,
      THREAD_CHILD,
      "2026-11-30T10:05:00.000Z",
    );
    expect(afterChildOpen).toEqual([
      { ...subagentAlert, readAt: "2026-11-30T10:05:00.000Z" },
      guideReady,
      pickAlert,
    ]);

    const afterGuideRead = markGuideNotificationsRead(
      afterChildOpen,
      "env-1:org/repo#12",
      "2026-11-30T10:06:00.000Z",
    );
    expect(afterGuideRead).toEqual([
      { ...subagentAlert, readAt: "2026-11-30T10:05:00.000Z" },
      { ...guideReady, readAt: "2026-11-30T10:06:00.000Z" },
      pickAlert,
    ]);

    const afterPicksRead = markPickBatchNotificationsRead(
      afterGuideRead,
      ENV_ONE,
      BATCH_ONE,
      "2026-11-30T10:07:00.000Z",
    );
    expect(countUnreadNotifications(afterPicksRead)).toBe(0);
    expect(markNotificationReadById(afterPicksRead, "subagent-1", "2026-11-30T10:08:00.000Z")).toBe(
      afterPicksRead,
    );
    expect(markAllNotificationsRead(afterPicksRead, "2026-11-30T10:08:00.000Z")).toBe(
      afterPicksRead,
    );
  });

  it("dismisses individual items and prunes matching environments", () => {
    const one = makeItem({ id: "one", environmentId: ENV_ONE });
    const two = makeItem({ id: "two", environmentId: ENV_TWO });
    const items = [one, two];

    expect(dismissNotificationById(items, "missing")).toBe(items);
    expect(dismissNotificationById(items, "one")).toEqual([two]);
    expect(pruneNotificationItems(items, (item) => item.environmentId === ENV_TWO)).toEqual([one]);
  });
});

describe("timeline reveal and scroll target helpers", () => {
  it("publishes, peeks, and consumes timeline reveal requests by thread key", () => {
    clearNotificationTimelineReveals();
    const seen: Array<{ threadKey: string; runId: RunId | null }> = [];
    const unsubscribe = subscribeNotificationTimelineReveal((request) => {
      seen.push({ threadKey: request.threadKey, runId: request.runId });
    });

    const published = requestNotificationTimelineReveal({
      threadKey: "env-1:thread-a",
      runId: RUN_ONE,
    });
    expect(seen).toEqual([{ threadKey: "env-1:thread-a", runId: RUN_ONE }]);
    expect(peekNotificationTimelineReveal("env-1:thread-a")).toEqual(published);

    consumeNotificationTimelineReveal("env-1:thread-a", published.requestId + 99);
    expect(peekNotificationTimelineReveal("env-1:thread-a")).toEqual(published);

    consumeNotificationTimelineReveal("env-1:thread-a", published.requestId);
    expect(peekNotificationTimelineReveal("env-1:thread-a")).toBeNull();
    unsubscribe();
  });

  it("forgets saved mid-thread scroll positions and locates the assistant reply row for an earlier runId", () => {
    rememberTimelinePosition(
      "env-1:thread-a",
      {
        rowId: "msg-1",
        offsetWithinRow: 12,
        scrollOffset: 240,
        atEnd: false,
      },
      false,
    );
    expect(readTimelinePosition("env-1:thread-a")?.atEnd).toBe(false);
    forgetTimelinePosition("env-1:thread-a");
    expect(readTimelinePosition("env-1:thread-a")).toBeUndefined();

    const rows: ReadonlyArray<MessagesTimelineRow> = [
      {
        kind: "message",
        id: "user-1",
        createdAt: "2026-11-30T10:00:00.000Z",
        message: {
          id: MessageId.make("user-1"),
          role: "user",
          text: "First prompt",
          runId: RUN_ONE,
          createdAt: "2026-11-30T10:00:00.000Z",
          updatedAt: "2026-11-30T10:00:00.000Z",
          streaming: false,
        },
        showAssistantMeta: false,
        showAssistantCopyButton: false,
        assistantCopyStreaming: false,
      },
      {
        kind: "message",
        id: "assistant-1",
        createdAt: "2026-11-30T10:00:05.000Z",
        message: {
          id: MessageId.make("assistant-1"),
          role: "assistant",
          text: "First answer",
          runId: RUN_ONE,
          createdAt: "2026-11-30T10:00:05.000Z",
          updatedAt: "2026-11-30T10:00:05.000Z",
          streaming: false,
        },
        showAssistantMeta: true,
        showAssistantCopyButton: true,
        assistantCopyStreaming: false,
      },
      {
        kind: "message",
        id: "assistant-2",
        createdAt: "2026-11-30T10:01:05.000Z",
        message: {
          id: MessageId.make("assistant-2"),
          role: "assistant",
          text: "Second answer",
          runId: RUN_TWO,
          createdAt: "2026-11-30T10:01:05.000Z",
          updatedAt: "2026-11-30T10:01:05.000Z",
          streaming: false,
        },
        showAssistantMeta: true,
        showAssistantCopyButton: true,
        assistantCopyStreaming: false,
      },
    ];

    expect(findTimelineRowIndexForRunId(rows, RUN_ONE)).toBe(1);
    expect(findTimelineRowIndexForRunId(rows, RUN_TWO)).toBe(2);
    expect(findTimelineRowIndexForRunId(rows, RunId.make("missing"))).toBe(-1);
    expect(vi.isMockFunction(findTimelineRowIndexForRunId)).toBe(false);
  });
});
