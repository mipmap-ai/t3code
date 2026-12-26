import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { MessagesTimelineRow } from "./components/chat/MessagesTimeline.logic";
import { deriveTimelineMinimapItems } from "./components/chat/timelineMinimapItems";
import {
  buildKeybindingRows,
  commandLabel,
  filterKeybindingRows,
  groupKeybindingRows,
} from "./components/settings/KeybindingsSettings.logic";
import {
  clearTurnBookmarkReveals,
  consumeTurnBookmarkReveal,
  flushTurnBookmarkRemoteMutations,
  formatTurnBookmarkAssistantPreview,
  formatTurnBookmarkUserPrompt,
  isTurnMessageBookmarked,
  migratePersistedTurnBookmarkState,
  peekTurnBookmarkHighlight,
  peekTurnBookmarkReveal,
  refreshTurnBookmarkHighlight,
  resolveAdjacentTurnBookmark,
  resolveOrderedThreadBookmarks,
  resolveUserPromptForAssistantMessage,
  retainTurnBookmarkThreadSync,
  selectThreadBookmarks,
  setTurnBookmarkRemoteTransport,
  stepTurnBookmark,
  triggerTurnBookmarkHighlight,
  type TurnBookmark,
  type TurnBookmarkRemoteTransport,
  type TurnBookmarkServerSnapshot,
  type TurnBookmarkTurnItem,
  useTurnBookmarkStore,
} from "./turnBookmarkStore";

const ENV_ID = EnvironmentId.make("env-1");
const THREAD_A = scopeThreadRef(ENV_ID, ThreadId.make("thread-a"));
const THREAD_B = scopeThreadRef(ENV_ID, ThreadId.make("thread-b"));
const MSG_1 = MessageId.make("msg-assistant-1");
const MSG_2 = MessageId.make("msg-assistant-2");
const MSG_OLD = MessageId.make("msg-assistant-old");

function makeUserItem(text: string, options?: { pendingQueued?: boolean }): TurnBookmarkTurnItem {
  return {
    item: {
      type: "user_message",
      text,
      status: options?.pendingQueued ? "pending" : "completed",
      ...(options?.pendingQueued ? { inputIntent: "queued_turn" } : {}),
    },
  };
}

function makeAssistantItem(messageId: MessageId, text: string): TurnBookmarkTurnItem {
  return {
    item: {
      type: "assistant_message",
      messageId,
      text,
    },
  };
}

function makeMessageRow(
  id: string,
  messageId: MessageId,
  role: "user" | "assistant",
  text: string,
): MessagesTimelineRow {
  return {
    kind: "message",
    id,
    createdAt: "2026-12-10T10:00:00.000Z",
    message: {
      id: messageId,
      role,
      text,
      runId: null,
      createdAt: "2026-12-10T10:00:00.000Z",
      updatedAt: "2026-12-10T10:00:00.000Z",
      streaming: false,
    },
    showAssistantMeta: role === "assistant",
    showAssistantCopyButton: role === "assistant",
    assistantCopyStreaming: false,
  };
}

describe("turnBookmarkStore", () => {
  beforeEach(() => {
    setTurnBookmarkRemoteTransport(null);
    useTurnBookmarkStore.setState({ byThreadKey: {}, serverSyncedThreads: {} });
    clearTurnBookmarkReveals();
  });

  it("toggles, removes, and clears bookmarks per scoped thread while pruning pending reveals", () => {
    const store = useTurnBookmarkStore.getState();

    const addedFirst = store.toggle(THREAD_A, {
      messageId: MSG_1,
      updatedAt: "2026-12-10T10:03:00.000Z",
      userPrompt: "Show Effect Layer wiring",
      assistantPreview: "Gate refresh behind Effect.makeSemaphore(1).",
      nowIso: "2026-12-10T10:04:00.000Z",
    });
    expect(addedFirst).toEqual(true);

    store.toggle(THREAD_A, {
      messageId: MSG_2,
      updatedAt: "2026-12-10T10:06:00.000Z",
      userPrompt: "Second prompt",
      assistantPreview: "Second answer",
      nowIso: "2026-12-10T10:06:00.000Z",
    });

    store.toggle(THREAD_B, {
      messageId: MSG_2,
      updatedAt: "2026-12-10T10:05:00.000Z",
      userPrompt: "Other thread prompt",
      assistantPreview: "Other thread answer",
      nowIso: "2026-12-10T10:05:00.000Z",
    });

    expect(selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A)).toEqual([
      {
        messageId: MSG_1,
        createdAt: "2026-12-10T10:04:00.000Z",
        updatedAt: "2026-12-10T10:03:00.000Z",
        userPrompt: "Show Effect Layer wiring",
        assistantPreview: "Gate refresh behind Effect.makeSemaphore(1).",
      },
      {
        messageId: MSG_2,
        createdAt: "2026-12-10T10:06:00.000Z",
        updatedAt: "2026-12-10T10:06:00.000Z",
        userPrompt: "Second prompt",
        assistantPreview: "Second answer",
      },
    ]);
    expect(
      isTurnMessageBookmarked(useTurnBookmarkStore.getState().byThreadKey, THREAD_A, MSG_1),
    ).toEqual(true);

    stepTurnBookmark(THREAD_A, "next", []);
    expect(peekTurnBookmarkReveal("env-1:thread-a")).not.toEqual(null);

    useTurnBookmarkStore.getState().remove(THREAD_A, MSG_1);
    expect(peekTurnBookmarkReveal("env-1:thread-a")).toEqual(null);
    expect(selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A)).toEqual([
      {
        messageId: MSG_2,
        createdAt: "2026-12-10T10:06:00.000Z",
        updatedAt: "2026-12-10T10:06:00.000Z",
        userPrompt: "Second prompt",
        assistantPreview: "Second answer",
      },
    ]);

    const toggledOff = useTurnBookmarkStore.getState().toggle(THREAD_A, {
      messageId: MSG_2,
      updatedAt: "2026-12-10T10:06:00.000Z",
    });
    expect(toggledOff).toEqual(false);
    expect(selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A)).toEqual(
      [],
    );
    expect("env-1:thread-a" in useTurnBookmarkStore.getState().byThreadKey).toEqual(false);

    useTurnBookmarkStore.getState().clearThread(THREAD_B);
    expect(useTurnBookmarkStore.getState().byThreadKey).toEqual({});
  });

  it("formats user prompts and assistant markdown into plain text previews", () => {
    const quote = serializeAssistantCitation({
      version: 1,
      environmentId: ENV_ID,
      threadId: THREAD_A.threadId,
      messageId: MSG_1,
      text: "Quoted line",
      start: 0,
      end: 11,
      prefix: "",
      suffix: "",
    });
    const fileChip = formatComposerContextReference({
      kind: "file",
      contextId: toComposerContextId("auth"),
      label: "auth.ts",
    });

    expect(formatTurnBookmarkUserPrompt(`${quote}\nCheck ${fileChip} in ~2 days`)).toEqual(
      "Quoted line Check auth.ts in ~2 days",
    );
    expect(
      formatTurnBookmarkAssistantPreview(
        "## Summary\nUse `Effect.Semaphore(1)` in [rpc.ts](src/rpc.ts).",
      ),
    ).toEqual("Summary Use Effect.Semaphore(1) in rpc.ts.");
  });

  it("orders loaded bookmarks by turn order, enriches turn numbers, and keeps unloaded earlier bookmarks ahead", () => {
    const turnItems: TurnBookmarkTurnItem[] = [
      makeUserItem("First turn question"),
      makeAssistantItem(MSG_1, "First **markdown** answer"),
      makeUserItem("Pending queued follow-up", { pendingQueued: true }),
      makeUserItem("Second turn question"),
      makeAssistantItem(MSG_2, "Second `code` answer"),
    ];

    expect(resolveUserPromptForAssistantMessage(turnItems, MSG_2)).toEqual("Second turn question");

    const ordered = resolveOrderedThreadBookmarks(
      [
        {
          messageId: MSG_2,
          createdAt: "2026-12-10T10:10:00.000Z",
          updatedAt: "2026-12-10T10:09:00.000Z",
          userPrompt: "Stale prompt",
          assistantPreview: "Stale preview",
        },
        {
          messageId: MSG_OLD,
          createdAt: "2026-12-10T09:00:00.000Z",
          updatedAt: "2026-12-10T09:00:00.000Z",
          userPrompt: "Unloaded earlier prompt",
          assistantPreview: "Unloaded earlier answer",
        },
        {
          messageId: MSG_1,
          createdAt: "2026-12-10T10:11:00.000Z",
          updatedAt: "2026-12-10T10:02:00.000Z",
          userPrompt: null,
          assistantPreview: null,
        },
      ],
      turnItems,
    );

    expect(ordered).toEqual([
      {
        messageId: MSG_OLD,
        createdAt: "2026-12-10T09:00:00.000Z",
        updatedAt: "2026-12-10T09:00:00.000Z",
        userPrompt: "Unloaded earlier prompt",
        assistantPreview: "Unloaded earlier answer",
        turnNumber: null,
      },
      {
        messageId: MSG_1,
        createdAt: "2026-12-10T10:11:00.000Z",
        updatedAt: "2026-12-10T10:02:00.000Z",
        userPrompt: "First turn question",
        assistantPreview: "First markdown answer",
        turnNumber: 1,
      },
      {
        messageId: MSG_2,
        createdAt: "2026-12-10T10:10:00.000Z",
        updatedAt: "2026-12-10T10:09:00.000Z",
        userPrompt: "Second turn question",
        assistantPreview: "Second code answer",
        turnNumber: 2,
      },
    ]);
  });

  it("steps forward and backward through thread bookmarks with wrap-around and isolated duplicate-pane target keys", () => {
    expect(
      resolveAdjacentTurnBookmark({
        orderedMessageIds: [],
        currentMessageId: null,
        direction: "next",
      }),
    ).toEqual(null);

    const turnItems: TurnBookmarkTurnItem[] = [
      makeUserItem("First"),
      makeAssistantItem(MSG_1, "First answer"),
      makeUserItem("Second"),
      makeAssistantItem(MSG_2, "Second answer"),
    ];

    useTurnBookmarkStore.getState().toggle(THREAD_A, {
      messageId: MSG_1,
      updatedAt: "2026-12-10T10:01:00.000Z",
    });
    useTurnBookmarkStore.getState().toggle(THREAD_A, {
      messageId: MSG_2,
      updatedAt: "2026-12-10T10:02:00.000Z",
    });

    expect(stepTurnBookmark(THREAD_A, "next", turnItems)).toEqual(true);
    const firstReveal = peekTurnBookmarkReveal("env-1:thread-a");
    expect(firstReveal).toEqual({
      requestId: expect.any(Number),
      threadKey: "env-1:thread-a",
      messageId: MSG_1,
    });

    expect(stepTurnBookmark(THREAD_A, "next", turnItems, "duplicate:env-1:thread-a")).toEqual(true);
    const dupReveal = peekTurnBookmarkReveal("duplicate:env-1:thread-a");
    expect(dupReveal).toEqual({
      requestId: expect.any(Number),
      threadKey: "duplicate:env-1:thread-a",
      messageId: MSG_1,
    });

    expect(stepTurnBookmark(THREAD_A, "next", turnItems)).toEqual(true);
    const secondReveal = peekTurnBookmarkReveal("env-1:thread-a");
    expect(secondReveal).toEqual({
      requestId: expect.any(Number),
      threadKey: "env-1:thread-a",
      messageId: MSG_2,
    });
    expect((secondReveal?.requestId ?? 0) > (firstReveal?.requestId ?? 0)).toEqual(true);

    expect(stepTurnBookmark(THREAD_A, "next", turnItems)).toEqual(true);
    expect(peekTurnBookmarkReveal("env-1:thread-a")?.messageId).toEqual(MSG_1);

    expect(stepTurnBookmark(THREAD_A, "previous", turnItems)).toEqual(true);
    const latest = peekTurnBookmarkReveal("env-1:thread-a");
    expect(latest).toEqual({
      requestId: expect.any(Number),
      threadKey: "env-1:thread-a",
      messageId: MSG_2,
    });
    expect((latest?.requestId ?? 0) > (secondReveal?.requestId ?? 0)).toEqual(true);

    consumeTurnBookmarkReveal("env-1:thread-a", latest?.requestId ?? -1);
    expect(peekTurnBookmarkReveal("env-1:thread-a")).toEqual(null);
  });

  it("sanitizes corrupt same-version persisted storage during both migrate and merge", () => {
    const corruptPayload = {
      toggle: "corrupted-method",
      byThreadKey: {
        invalid_unscoped_key: [{ messageId: "m1", createdAt: "t1", updatedAt: "t1" }],
        "env-1:thread-b": "not-an-array",
        "env-1:thread-a": [
          null,
          { messageId: "   " },
          {
            messageId: "msg-assistant-1",
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:01:00.000Z",
            userPrompt: "  Clean   prompt  ",
            assistantPreview: "  Clean   answer ",
          },
          {
            messageId: "msg-assistant-1",
            createdAt: "2026-12-10T10:05:00.000Z",
            updatedAt: "2026-12-10T10:05:00.000Z",
          },
        ],
      },
      serverSyncedThreads: {
        invalid_unscoped: true,
        "env-1:thread-a": true,
        "env-1:thread-b": "yes",
      },
    };

    expect(migratePersistedTurnBookmarkState(corruptPayload)).toEqual({
      byThreadKey: {
        "env-1:thread-a": [
          {
            messageId: MSG_1,
            createdAt: "2026-12-10T10:00:00.000Z",
            updatedAt: "2026-12-10T10:01:00.000Z",
            userPrompt: "Clean prompt",
            assistantPreview: "Clean answer",
          },
        ],
      },
      serverSyncedThreads: {
        "env-1:thread-a": true,
      },
    });

    const mergeOption = useTurnBookmarkStore.persist.getOptions().merge;
    const merged = mergeOption?.(corruptPayload, useTurnBookmarkStore.getState());
    expect(typeof merged?.toggle).toEqual("function");
    expect(merged?.byThreadKey).toEqual({
      "env-1:thread-a": [
        {
          messageId: MSG_1,
          createdAt: "2026-12-10T10:00:00.000Z",
          updatedAt: "2026-12-10T10:01:00.000Z",
          userPrompt: "Clean prompt",
          assistantPreview: "Clean answer",
        },
      ],
    });
    expect(selectThreadBookmarks(null, THREAD_A)).toEqual([]);
  });

  it("marks bookmarked turns on derived timeline minimap items", () => {
    const rows: ReadonlyArray<MessagesTimelineRow> = [
      makeMessageRow("row-u1", MessageId.make("u1"), "user", "Prompt 1"),
      makeMessageRow("row-a1", MSG_1, "assistant", "Answer 1"),
      makeMessageRow("row-u2", MessageId.make("u2"), "user", "Prompt 2"),
      makeMessageRow("row-a2", MSG_2, "assistant", "Answer 2"),
    ];

    expect(deriveTimelineMinimapItems(rows, new Set([MSG_2]))).toEqual([
      {
        id: "row-u1",
        rowIndex: 0,
        userText: "Prompt 1",
        assistantText: "Answer 1",
      },
      {
        id: "row-u2",
        rowIndex: 2,
        userText: "Prompt 2",
        assistantText: "Answer 2",
        bookmarked: true,
      },
    ]);
  });

  it("refreshes active bookmark highlights without clobbering newer or removed bookmarks", () => {
    vi.useFakeTimers();
    try {
      const store = useTurnBookmarkStore.getState();
      store.toggle(THREAD_A, {
        messageId: MSG_1,
        updatedAt: "2026-12-10T10:03:00.000Z",
        userPrompt: "First",
        assistantPreview: "First answer",
      });
      store.toggle(THREAD_A, {
        messageId: MSG_2,
        updatedAt: "2026-12-10T10:06:00.000Z",
        userPrompt: "Second",
        assistantPreview: "Second answer",
      });

      triggerTurnBookmarkHighlight("env-1:thread-a", MSG_1);
      expect(peekTurnBookmarkHighlight("env-1:thread-a")).toEqual(MSG_1);

      vi.advanceTimersByTime(1000);
      refreshTurnBookmarkHighlight("env-1:thread-a", MSG_1);
      vi.advanceTimersByTime(1000);
      expect(peekTurnBookmarkHighlight("env-1:thread-a")).toEqual(MSG_1);
      vi.advanceTimersByTime(600);
      expect(peekTurnBookmarkHighlight("env-1:thread-a")).toEqual(null);

      triggerTurnBookmarkHighlight("env-1:thread-a", MSG_1);
      triggerTurnBookmarkHighlight("env-1:thread-a", MSG_2);
      refreshTurnBookmarkHighlight("env-1:thread-a", MSG_1);
      expect(peekTurnBookmarkHighlight("env-1:thread-a")).toEqual(MSG_2);

      store.remove(THREAD_A, MSG_2);
      expect(peekTurnBookmarkHighlight("env-1:thread-a")).toEqual(null);
      refreshTurnBookmarkHighlight("env-1:thread-a", MSG_2);
      expect(peekTurnBookmarkHighlight("env-1:thread-a")).toEqual(null);
    } finally {
      vi.useRealTimers();
    }
  });

  it("syncs monotonic server snapshots, preserves v1 local bookmarks on failed migration, ignores stale RPC revisions, and clears serverSyncedThreads on delete", async () => {
    const listeners = new Set<(snapshot: TurnBookmarkServerSnapshot) => void>();
    const upserts: Array<{
      readonly bookmarks: ReadonlyArray<TurnBookmark>;
      readonly preserveExisting: boolean | undefined;
    }> = [];
    let rejectWrites = true;
    let revision = 0;
    let serverRows: ReadonlyArray<TurnBookmark> = [];

    let delayedUpsertPromise: Promise<TurnBookmarkServerSnapshot | null> | null = null;

    const transport: TurnBookmarkRemoteTransport = {
      subscribe: (_threadRef, onSnapshot) => {
        listeners.add(onSnapshot);
        onSnapshot({ revision, bookmarks: serverRows });
        return () => {
          listeners.delete(onSnapshot);
        };
      },
      upsert: async (_threadRef, bookmarks, options) => {
        upserts.push({ bookmarks, preserveExisting: options?.preserveExisting });
        if (rejectWrites) return null;
        if (delayedUpsertPromise !== null) {
          const pending = delayedUpsertPromise;
          delayedUpsertPromise = null;
          return await pending;
        }
        const existingIds = new Set(serverRows.map((entry) => entry.messageId));
        serverRows =
          options?.preserveExisting === true
            ? [...serverRows, ...bookmarks.filter((entry) => !existingIds.has(entry.messageId))]
            : [
                ...serverRows.filter(
                  (entry) => !bookmarks.some((b) => b.messageId === entry.messageId),
                ),
                ...bookmarks,
              ];
        revision += 1;
        return { revision, bookmarks: serverRows };
      },
      remove: async (_threadRef, messageId) => {
        if (rejectWrites) return null;
        serverRows = serverRows.filter((entry) => entry.messageId !== messageId);
        revision += 1;
        return { revision, bookmarks: serverRows };
      },
      clearThread: async () => {
        if (rejectWrites) return null;
        serverRows = [];
        revision += 1;
        return { revision, bookmarks: serverRows };
      },
    };

    // 1. Failed migration upsert (e.g. read-only or transient drop) must NOT wipe local v1 bookmarks or mark serverSyncedThreads.
    useTurnBookmarkStore.setState({
      byThreadKey: {
        "env-1:thread-a": [
          {
            messageId: MSG_OLD,
            createdAt: "2026-12-10T09:00:00.000Z",
            updatedAt: "2026-12-10T09:01:00.000Z",
            userPrompt: "Legacy local prompt",
            assistantPreview: "Legacy local preview",
          },
        ],
      },
      serverSyncedThreads: {},
    });

    setTurnBookmarkRemoteTransport(transport);
    const release = retainTurnBookmarkThreadSync(THREAD_A);
    await flushTurnBookmarkRemoteMutations(THREAD_A);

    expect(
      selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A).map(
        (entry) => entry.messageId,
      ),
    ).toEqual([MSG_OLD]);
    expect(useTurnBookmarkStore.getState().serverSyncedThreads).toEqual({});

    // 2. Once writes succeed, retry snapshot migrates v1 bookmark cleanly and marks serverSyncedThreads.
    rejectWrites = false;
    for (const notify of listeners) notify({ revision, bookmarks: serverRows });
    await flushTurnBookmarkRemoteMutations(THREAD_A);

    expect(useTurnBookmarkStore.getState().serverSyncedThreads).toEqual({
      "env-1:thread-a": true,
    });
    expect(
      selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A).map(
        (entry) => entry.messageId,
      ),
    ).toEqual([MSG_OLD]);

    // 3. Stale RPC reply (revision 2) arriving AFTER a newer PubSub snapshot (revision 3) must NOT drop MSG_2.
    const delayedResolvers: Array<(value: TurnBookmarkServerSnapshot | null) => void> = [];
    delayedUpsertPromise = new Promise<TurnBookmarkServerSnapshot | null>((resolve) => {
      delayedResolvers.push(resolve);
    });
    useTurnBookmarkStore.getState().toggle(THREAD_A, {
      messageId: MSG_1,
      updatedAt: "2026-12-10T10:02:00.000Z",
      userPrompt: "Client A bookmark",
      assistantPreview: "Answer A",
      nowIso: "2026-12-10T10:02:00.000Z",
    });
    const entry1: TurnBookmark = {
      messageId: MSG_1,
      createdAt: "2026-12-10T10:02:00.000Z",
      updatedAt: "2026-12-10T10:02:00.000Z",
      userPrompt: "Client A bookmark",
      assistantPreview: "Answer A",
    };
    const entry2: TurnBookmark = {
      messageId: MSG_2,
      createdAt: "2026-12-10T10:03:00.000Z",
      updatedAt: "2026-12-10T10:03:00.000Z",
      userPrompt: "Client B bookmark",
      assistantPreview: "Answer B",
    };
    const legacyEntry = serverRows[0];
    if (!legacyEntry) {
      throw new Error("Expected migrated legacy bookmark");
    }
    serverRows = [legacyEntry, entry1, entry2];
    revision = 3;
    for (const notify of listeners) notify({ revision: 3, bookmarks: serverRows });
    delayedResolvers.shift()?.({ revision: 2, bookmarks: [legacyEntry, entry1] });
    await flushTurnBookmarkRemoteMutations(THREAD_A);

    expect(
      selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A).map(
        (entry) => entry.messageId,
      ),
    ).toEqual([MSG_OLD, MSG_1, MSG_2]);

    // 4. Remote removal prunes active highlight state and does not re-upload MSG_OLD.
    triggerTurnBookmarkHighlight("env-1:thread-a", MSG_OLD);
    serverRows = [entry1, entry2];
    revision = 4;
    for (const notify of listeners) notify({ revision, bookmarks: serverRows });
    expect(peekTurnBookmarkHighlight("env-1:thread-a")).toEqual(null);
    expect(
      selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A).map(
        (entry) => entry.messageId,
      ),
    ).toEqual([MSG_1, MSG_2]);

    // 5. clearThread leaves both byThreadKey and serverSyncedThreads empty even if PubSub broadcasts the cleared snapshot after the unary RPC settles.
    useTurnBookmarkStore.getState().clearThread(THREAD_A);
    await flushTurnBookmarkRemoteMutations(THREAD_A);
    for (const notify of listeners) notify({ revision, bookmarks: [] });
    expect(useTurnBookmarkStore.getState().byThreadKey).toEqual({});
    expect(useTurnBookmarkStore.getState().serverSyncedThreads).toEqual({});
    expect(
      upserts.map((call) => ({
        ids: call.bookmarks.map((entry) => entry.messageId),
        preserveExisting: call.preserveExisting,
      })),
    ).toEqual([
      { ids: [MSG_OLD], preserveExisting: true },
      { ids: [MSG_OLD], preserveExisting: true },
      { ids: [MSG_1], preserveExisting: undefined },
    ]);

    release();
    expect(listeners.size).toEqual(0);
  });

  it("handles evicted migration rows without re-looping, does not re-upload remotely deleted server rows after failed migration, rejects stale cached revisions across lease re-acquire, and isolates transport generations", async () => {
    const listeners = new Set<(snapshot: TurnBookmarkServerSnapshot) => void>();
    const migratedBatches: Array<ReadonlyArray<MessageId>> = [];
    let rejectWrites = true;
    let revision = 1;
    const serverInitial: TurnBookmark = {
      messageId: MSG_2,
      createdAt: "2026-12-10T09:30:00.000Z",
      updatedAt: "2026-12-10T09:30:00.000Z",
      userPrompt: "Server bookmark",
      assistantPreview: "Server preview",
    };
    let serverRows: ReadonlyArray<TurnBookmark> = [serverInitial];

    const transportA: TurnBookmarkRemoteTransport = {
      subscribe: (_threadRef, onSnapshot) => {
        listeners.add(onSnapshot);
        onSnapshot({ revision, bookmarks: serverRows });
        return () => {
          listeners.delete(onSnapshot);
        };
      },
      upsert: async (_threadRef, bookmarks, options) => {
        if (options?.preserveExisting === true) {
          migratedBatches.push(bookmarks.map((entry) => entry.messageId));
        }
        if (rejectWrites) return null;
        // Simulate concurrent deletion/eviction on the server: upsert succeeds,
        // returning an empty authoritative snapshot at a higher revision.
        serverRows = [];
        revision += 1;
        return { revision, bookmarks: serverRows };
      },
      remove: async () => null,
      clearThread: async () => null,
    };

    // Start with local v1 bookmark MSG_OLD while server starts with MSG_2.
    useTurnBookmarkStore.setState({
      byThreadKey: {
        "env-1:thread-a": [
          {
            messageId: MSG_OLD,
            createdAt: "2026-12-10T09:00:00.000Z",
            updatedAt: "2026-12-10T09:00:00.000Z",
            userPrompt: "Local v1",
            assistantPreview: "Local v1 preview",
          },
        ],
      },
      serverSyncedThreads: {},
    });

    setTurnBookmarkRemoteTransport(transportA);
    const releaseFirst = retainTurnBookmarkThreadSync(THREAD_A);
    await flushTurnBookmarkRemoteMutations(THREAD_A);
    // Initial failed migration saw [MSG_2, MSG_OLD], attempting only [MSG_OLD].
    expect(migratedBatches).toEqual([[MSG_OLD]]);
    expect(
      selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A).map(
        (entry) => entry.messageId,
      ),
    ).toEqual([MSG_2, MSG_OLD]);

    // Another client deletes MSG_2 while migration is still failing; MSG_2 must NOT be mistaken for an unmigrated v1 row.
    serverRows = [];
    revision = 2;
    for (const notify of listeners) notify({ revision, bookmarks: serverRows });
    await flushTurnBookmarkRemoteMutations(THREAD_A);
    expect(migratedBatches).toEqual([[MSG_OLD], [MSG_OLD]]);
    expect(
      selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A).map(
        (entry) => entry.messageId,
      ),
    ).toEqual([MSG_OLD]);

    // Now allow writes, and have the server evict/concurrently delete MSG_OLD during migration:
    // migration must terminate after ONE upsert instead of infinite-looping.
    rejectWrites = false;
    revision = 3;
    for (const notify of listeners) notify({ revision, bookmarks: serverRows });
    await flushTurnBookmarkRemoteMutations(THREAD_A);
    expect(migratedBatches).toEqual([[MSG_OLD], [MSG_OLD], [MSG_OLD]]);
    expect(selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A)).toEqual(
      [],
    );
    expect(useTurnBookmarkStore.getState().serverSyncedThreads).toEqual({});

    releaseFirst();

    // Transport generation isolation + stale cached revision rejection after lease release/re-acquire.
    let resolveStaleWrite: ((value: TurnBookmarkServerSnapshot | null) => void) | undefined;
    let markStaleWriteStarted: (() => void) | undefined;
    const staleWriteStarted = new Promise<void>((resolve) => {
      markStaleWriteStarted = resolve;
    });
    const transportStale: TurnBookmarkRemoteTransport = {
      subscribe: () => () => {},
      upsert: () =>
        new Promise<TurnBookmarkServerSnapshot | null>((resolve) => {
          resolveStaleWrite = resolve;
          markStaleWriteStarted?.();
        }),
      remove: async () => null,
      clearThread: async () => null,
    };
    setTurnBookmarkRemoteTransport(transportStale);
    useTurnBookmarkStore.getState().toggle(THREAD_A, {
      messageId: MSG_1,
      updatedAt: "2026-12-10T10:10:00.000Z",
      nowIso: "2026-12-10T10:10:00.000Z",
    });
    await staleWriteStarted;
    if (!resolveStaleWrite) {
      throw new Error("Expected transportStale.upsert to be in flight before switching transports");
    }

    let allowCurrentWrites = false;
    let cachedReplayRevision = 5;
    let cachedReplayRows: ReadonlyArray<TurnBookmark> = [];
    const currentListeners = new Set<(snapshot: TurnBookmarkServerSnapshot) => void>();
    const currentMigrationCalls: Array<ReadonlyArray<MessageId>> = [];
    const transportCurrent: TurnBookmarkRemoteTransport = {
      subscribe: (_threadRef, onSnapshot) => {
        currentListeners.add(onSnapshot);
        onSnapshot({ revision: cachedReplayRevision, bookmarks: cachedReplayRows });
        return () => {
          currentListeners.delete(onSnapshot);
        };
      },
      upsert: async (_threadRef, bookmarks, options) => {
        if (options?.preserveExisting === true) {
          currentMigrationCalls.push(bookmarks.map((entry) => entry.messageId));
        }
        if (!allowCurrentWrites) {
          return null;
        }
        cachedReplayRows = [
          ...cachedReplayRows.filter(
            (row) => !bookmarks.some((b) => b.messageId === row.messageId),
          ),
          ...bookmarks,
        ];
        cachedReplayRevision += 1;
        return {
          revision: cachedReplayRevision,
          bookmarks: cachedReplayRows,
        };
      },
      remove: async () => null,
      clearThread: async () => null,
    };
    setTurnBookmarkRemoteTransport(transportCurrent);

    // Subscribe on the new generation while writes initially fail so unmigratedLocalByThread holds [MSG_1].
    const releaseCurrent = retainTurnBookmarkThreadSync(THREAD_A);
    await flushTurnBookmarkRemoteMutations(THREAD_A);
    expect(currentMigrationCalls).toEqual([[MSG_1]]);

    // Resolving the old transport's in-flight MSG_1 write NOW must hit the post-await generation guard
    // without stripping MSG_1 from unmigratedLocalByThread or poisoning minRevisionByThread to 99.
    resolveStaleWrite({ revision: 99, bookmarks: [serverInitial] });
    await Promise.resolve();
    await Promise.resolve();

    allowCurrentWrites = true;
    for (const notify of currentListeners) {
      notify({ revision: cachedReplayRevision, bookmarks: cachedReplayRows });
    }
    await flushTurnBookmarkRemoteMutations(THREAD_A);
    expect(currentMigrationCalls).toEqual([[MSG_1], [MSG_1]]);
    useTurnBookmarkStore.getState().toggle(THREAD_A, {
      messageId: MSG_2,
      updatedAt: "2026-12-10T10:12:00.000Z",
      nowIso: "2026-12-10T10:12:00.000Z",
    });
    await flushTurnBookmarkRemoteMutations(THREAD_A);
    expect(
      selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A).map(
        (entry) => entry.messageId,
      ),
    ).toEqual([MSG_1, MSG_2]);

    // Unmount (release lease) and immediately remount while subscription cache still replays revision 5 (< 7):
    // stale revision 5 must be ignored so [MSG_1, MSG_2] are not rolled back.
    releaseCurrent();
    cachedReplayRevision = 5;
    cachedReplayRows = [];
    const releaseRemount = retainTurnBookmarkThreadSync(THREAD_A);
    expect(
      selectThreadBookmarks(useTurnBookmarkStore.getState().byThreadKey, THREAD_A).map(
        (entry) => entry.messageId,
      ),
    ).toEqual([MSG_1, MSG_2]);
    releaseRemount();
  });

  it("exposes chat.previousBookmark and chat.nextBookmark in the Threads keybindings group", () => {
    const rows = buildKeybindingRows(DEFAULT_RESOLVED_KEYBINDINGS, "MacIntel");
    const matching = filterKeybindingRows(rows, "Bookmark", undefined, "MacIntel");
    expect(
      matching.map((row) => ({ command: row.command, label: commandLabel(row.command) })),
    ).toEqual([
      { command: "chat.nextBookmark", label: "Chat: Next Bookmark" },
      { command: "chat.previousBookmark", label: "Chat: Previous Bookmark" },
    ]);
    expect(groupKeybindingRows(matching).map((group) => group.id)).toEqual(["threads"]);
  });
});
