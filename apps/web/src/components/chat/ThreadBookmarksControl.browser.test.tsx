import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Activity, createRef, StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import {
  clearTurnBookmarkReveals,
  peekTurnBookmarkReveal,
  setTurnBookmarkRemoteTransport,
  useTurnBookmarkStore,
} from "../../turnBookmarkStore";
import { ThreadBookmarksControl } from "./ThreadBookmarksControl";
import { TimelineMinimap } from "./TimelineMinimap";

const THREAD_REF = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
const MSG_A = MessageId.make("msg-a");
const MSG_B = MessageId.make("msg-b");

function resetBookmarkState(): Disposable {
  setTurnBookmarkRemoteTransport(null);
  useTurnBookmarkStore.setState({ byThreadKey: {}, serverSyncedThreads: {} });
  clearTurnBookmarkReveals();
  return {
    [Symbol.dispose]() {
      setTurnBookmarkRemoteTransport(null);
      useTurnBookmarkStore.setState({ byThreadKey: {}, serverSyncedThreads: {} });
      clearTurnBookmarkReveals();
    },
  };
}

describe("ThreadBookmarksControl", () => {
  it("renders a disabled top-right bookmark button when empty, enables and opens the Theo popover when bookmarked, closes on select, and disables again when emptied", async () => {
    using _cleanup = resetBookmarkState();
    let subscribeCalls = 0;
    let unsubscribeCalls = 0;
    let mockRevision = 0;
    let mockRows: ReadonlyArray<import("../../turnBookmarkStore").TurnBookmark> = [];
    setTurnBookmarkRemoteTransport({
      subscribe: (_threadRef, onSnapshot) => {
        subscribeCalls += 1;
        onSnapshot({ revision: mockRevision, bookmarks: mockRows });
        return () => {
          unsubscribeCalls += 1;
        };
      },
      upsert: async (_threadRef, bookmarks) => {
        mockRows = [
          ...mockRows.filter((row) => !bookmarks.some((b) => b.messageId === row.messageId)),
          ...bookmarks,
        ];
        mockRevision += 1;
        return { revision: mockRevision, bookmarks: mockRows };
      },
      remove: async (_threadRef, messageId) => {
        mockRows = mockRows.filter((row) => row.messageId !== messageId);
        mockRevision += 1;
        return { revision: mockRevision, bookmarks: mockRows };
      },
      clearThread: async () => {
        mockRows = [];
        mockRevision += 1;
        return { revision: mockRevision, bookmarks: [] };
      },
    });
    await using screen = await render(
      <StrictMode>
        <Activity mode="visible">
          <ThreadBookmarksControl threadRef={THREAD_REF} />
        </Activity>
      </StrictMode>,
    );
    const emptyButton = screen.getByTestId("thread-bookmarks-pill");
    await expect.element(emptyButton).toBeVisible();
    await expect.element(emptyButton).toBeDisabled();
    await expect.element(emptyButton).toHaveAttribute("aria-label", "No bookmarks in thread");

    // Exercise subscribe -> cleanup -> subscribe on the exact same binding without re-rendering first
    // (the React <Activity> hide/show and StrictMode effect-replay lifecycle).
    await screen.rerender(
      <StrictMode>
        <Activity mode="hidden">
          <ThreadBookmarksControl threadRef={THREAD_REF} />
        </Activity>
      </StrictMode>,
    );
    await screen.rerender(
      <StrictMode>
        <Activity mode="visible">
          <ThreadBookmarksControl threadRef={THREAD_REF} />
        </Activity>
      </StrictMode>,
    );
    expect({ subscribeCalls, unsubscribeCalls }).toEqual({
      subscribeCalls: 2,
      unsubscribeCalls: 1,
    });

    useTurnBookmarkStore.getState().toggle(THREAD_REF, {
      messageId: MSG_A,
      updatedAt: "2026-12-10T10:03:00.000Z",
      userPrompt: "Show Effect Layer wiring",
      assistantPreview: "Gate token refresh behind Effect.makeSemaphore(1).",
    });
    useTurnBookmarkStore.getState().toggle(THREAD_REF, {
      messageId: MSG_B,
      updatedAt: "2026-12-10T10:15:00.000Z",
      userPrompt: "Final release cut checklist",
      assistantPreview: "Bump RpcProtocolVersion = 3 and run package.py.",
    });

    const pill = screen.getByTestId("thread-bookmarks-pill");
    await expect.element(pill).toBeVisible();
    await expect.element(pill).not.toBeDisabled();
    await expect.element(pill).toHaveTextContent("2");

    await userEvent.click(pill);
    await expect.element(screen.getByTestId("thread-bookmarks-popover")).toBeVisible();
    await expect.element(screen.getByTestId("theo-bookmark-emblem")).toBeVisible();
    await expect.element(screen.getByText("Bookmarks in thread")).toBeVisible();
    await expect.element(screen.getByText("Show Effect Layer wiring")).toBeVisible();
    await expect.element(screen.getByText("Final release cut checklist")).toBeVisible();

    await userEvent.click(screen.getByText("Show Effect Layer wiring"));
    await expect.element(screen.getByTestId("thread-bookmarks-popover")).not.toBeInTheDocument();
    const reveal = peekTurnBookmarkReveal("env-1:thread-1");
    expect(reveal).toEqual({
      requestId: expect.any(Number),
      threadKey: "env-1:thread-1",
      messageId: MSG_A,
    });
    expect((reveal?.requestId ?? 0) > 0).toEqual(true);

    await userEvent.click(pill);
    await expect.element(screen.getByTestId("thread-bookmarks-popover")).toBeVisible();
    await userEvent.click(screen.getByTestId("thread-bookmark-remove").first());
    await expect.element(pill).toHaveTextContent("1");

    await userEvent.click(screen.getByTestId("thread-bookmark-remove").first());
    await expect.element(screen.getByTestId("thread-bookmarks-pill")).toBeVisible();
    await expect.element(screen.getByTestId("thread-bookmarks-pill")).toBeDisabled();
    await expect.element(screen.getByTestId("thread-bookmarks-popover")).not.toBeInTheDocument();

    // Adding a bookmark again after emptying while open must mount closed, never spontaneously open.
    useTurnBookmarkStore.getState().toggle(THREAD_REF, {
      messageId: MSG_A,
      updatedAt: "2026-12-10T10:20:00.000Z",
      userPrompt: "Re-added bookmark",
      assistantPreview: "Stays closed until clicked.",
    });
    await expect.element(screen.getByTestId("thread-bookmarks-pill")).toBeVisible();
    await expect.element(screen.getByTestId("thread-bookmarks-pill")).not.toBeDisabled();
    await expect.element(screen.getByTestId("thread-bookmarks-popover")).not.toBeInTheDocument();
    // Across every render, popover open/close, and bookmark toggle after subscribe-cleanup-subscribe replay,
    // the remote subscription lease must never churn.
    expect({ subscribeCalls, unsubscribeCalls }).toEqual({
      subscribeCalls: 2,
      unsubscribeCalls: 1,
    });
  });

  it("highlights bookmarked strips and displays the Bookmarked badge on TimelineMinimap hover", async () => {
    using _cleanup = resetBookmarkState();
    const stripMap = new Map<string, HTMLSpanElement>();
    const onSelect = vi.fn();
    const minimap = createRef<{
      setCurrentIndex(index: number | null): void;
      setAtEnd(atEnd: boolean): void;
      step(direction: "next" | "previous"): boolean;
    }>();
    await using screen = await render(
      <div className="relative h-64 w-96">
        <TimelineMinimap
          hasPersistentGutter
          hitStrip={{ left: 8, width: 28 }}
          ref={minimap}
          stripMap={stripMap}
          scrollNode={document.body}
          onSelect={onSelect}
          items={[
            {
              id: "u1",
              rowIndex: 0,
              userText: "First prompt",
              assistantText: "First answer",
            },
            {
              id: "u2",
              rowIndex: 2,
              userText: "Bookmarked prompt",
              assistantText: "Bookmarked answer",
              bookmarked: true,
            },
          ]}
        />
      </div>,
    );

    await act(() => minimap.current?.setCurrentIndex(0));
    expect(stripMap.get("u1")?.dataset.bookmarked).toEqual(undefined);
    expect(stripMap.get("u2")?.dataset.bookmarked).toEqual("true");

    const railElement = page.getByRole("button", { name: /Jump to message/ }).element();
    if (!(railElement instanceof HTMLElement)) {
      throw new Error("Expected TimelineMinimap button to be an HTMLElement");
    }
    railElement.focus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(screen.getByTestId("timeline-minimap-bookmark-badge")).toBeVisible();
  });
});
