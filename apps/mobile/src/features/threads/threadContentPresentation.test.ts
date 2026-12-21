import { describe, expect, it } from "@effect/vitest";

import {
  pendingRequestPanelAnimatesIn,
  projectThreadContentPresentation,
  threadMessagesPending,
  threadPortalActivity,
} from "./threadContentPresentation";

describe("thread content presentation", () => {
  it("renders cached detail while its environment reconnects", () => {
    expect(
      projectThreadContentPresentation({
        hasDetail: true,
        detailError: null,
        detailDeleted: false,
        connectionState: "reconnecting",
      }),
    ).toEqual({ kind: "ready" });
  });

  it("explains uncached detail while disconnected instead of loading forever", () => {
    expect(
      projectThreadContentPresentation({
        hasDetail: false,
        detailError: null,
        detailDeleted: false,
        connectionState: "error",
      }),
    ).toEqual({
      kind: "unavailable",
      title: "Messages not cached",
      detail: "Reconnect this environment to load the conversation.",
    });
  });

  it("treats an unsynced thread as loading until it is live, and never past a dropped connection", () => {
    const base = { presentation: "ready", hasError: false, connectionState: "connected" } as const;
    expect(threadMessagesPending({ ...base, presentation: "loading", status: "empty" })).toBe(true);
    expect(threadMessagesPending({ ...base, status: "synchronizing" })).toBe(true);
    expect(threadMessagesPending({ ...base, status: "cached" })).toBe(true);
    expect(threadMessagesPending({ ...base, status: "live" })).toBe(false);
    expect(threadMessagesPending({ ...base, status: "cached", connectionState: "error" })).toBe(
      false,
    );
    expect(threadMessagesPending({ ...base, status: "synchronizing", hasError: true })).toBe(false);
  });

  it("keeps a loading Bot thread's portal on its pending request instead of Getting started", () => {
    const loading = {
      messagesPending: true,
      working: true,
      waiting: false,
      cue: undefined,
    } as const;
    expect(threadPortalActivity({ ...loading, shellRequestPending: true })).toBe("waiting");
    expect(threadPortalActivity({ ...loading, shellRequestPending: false })).toBe("working");
    // Loaded detail owns the requests, so a lagging shell request does not hold "waiting".
    expect(
      threadPortalActivity({ ...loading, messagesPending: false, shellRequestPending: true }),
    ).toBe("starting");
  });

  it("shows a pending approval or question at once on Android", () => {
    expect(pendingRequestPanelAnimatesIn("android")).toBe(false);
    expect(pendingRequestPanelAnimatesIn("ios")).toBe(true);
  });
});
