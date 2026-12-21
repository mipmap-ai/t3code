import { WS_METHODS } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  acknowledgeRpcRequest,
  subscribeSlowRpcAckRequests,
  trackRpcRequestSent,
  watchRpcAckMethod,
  type SlowRpcAckRequest,
} from "./requestLatencyState";

const diffPreview = WS_METHODS.reviewGetDiffPreview;

describe("slow request warnings for background diff previews", () => {
  let latest: ReadonlyArray<SlowRpcAckRequest> = [];
  let unsubscribe = () => {};
  const shown = () => latest.map((request) => request.requestId);

  beforeEach(() => {
    vi.useFakeTimers();
    latest = [];
    unsubscribe = subscribeSlowRpcAckRequests((requests) => {
      latest = requests;
    });
  });

  afterEach(() => {
    for (const id of ["diff-1", "diff-2", "other-1"]) acknowledgeRpcRequest(id);
    unsubscribe();
    vi.useRealTimers();
  });

  it("stays quiet about a diff preview nobody is looking at, but not about other requests", () => {
    trackRpcRequestSent("diff-1", diffPreview);
    trackRpcRequestSent("other-1", WS_METHODS.vcsListRefs);
    vi.advanceTimersByTime(15_000);
    expect(shown()).toEqual(["other-1"]);
  });

  it("warns while a diff is on screen, surfaces one already waiting, and goes quiet on close", () => {
    trackRpcRequestSent("diff-1", diffPreview);
    vi.advanceTimersByTime(15_000);
    expect(shown()).toEqual([]);

    const release = watchRpcAckMethod(diffPreview);
    expect(shown()).toEqual(["diff-1"]);
    trackRpcRequestSent("diff-2", diffPreview);
    vi.advanceTimersByTime(15_000);
    expect(shown()).toEqual(["diff-1", "diff-2"]);

    release();
    release();
    expect(shown()).toEqual([]);

    // An answer that arrives while quiet is forgotten, so reopening shows nothing stale.
    acknowledgeRpcRequest("diff-1");
    const again = watchRpcAckMethod(diffPreview);
    expect(shown()).toEqual(["diff-2"]);
    again();
  });

  it("keeps warning while any of several diff views is open", () => {
    const first = watchRpcAckMethod(diffPreview);
    const second = watchRpcAckMethod(diffPreview);
    trackRpcRequestSent("diff-1", diffPreview);
    vi.advanceTimersByTime(15_000);
    first();
    expect(shown()).toEqual(["diff-1"]);
    second();
    expect(shown()).toEqual([]);
  });
});
