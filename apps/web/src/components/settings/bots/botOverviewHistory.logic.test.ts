import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotRun } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "vite-plus/test";

import {
  applyHistoryResponses,
  historyCanLoadMore,
  historyFailures,
  historyRequests,
  historySources,
  mergedHistory,
  type BotHistoryRequest,
  type BotHistoryResponse,
  type BotHistoryState,
} from "./botOverviewHistory.logic";

const hostA = EnvironmentId.make("env-a");
const hostB = EnvironmentId.make("env-b");
const hostC = EnvironmentId.make("env-c");

const installation = (environmentId: EnvironmentId, writable: boolean, botId = "bot") => ({
  health: { environmentId, botId },
  label: `Host ${environmentId}`,
  writable,
});

const runs = (prefix: string, count: number, start = 0): BotRun[] =>
  Array.from(
    { length: count },
    (_, index) =>
      ({
        threadId: `thread-${prefix}`,
        runId: `run-${prefix}-${start + index}`,
        messageId: `msg-${prefix}-${start + index}`,
        assignment: "",
        triggerName: null,
        taskId: null,
        requestedAt: new Date(
          Date.UTC(2026, 11, 20, 12, 0, 0) - (start + index) * 60_000,
        ).toISOString(),
        mode: "new_thread",
        status: "completed",
        timedOut: false,
      }) as unknown as BotRun,
  );

const ok = (request: BotHistoryRequest, page: readonly BotRun[]): BotHistoryResponse => ({
  ...request,
  _tag: "Success",
  runs: page,
});
const fail = (request: BotHistoryRequest): BotHistoryResponse => ({
  ...request,
  _tag: "Failure",
  error: "offline",
});

/** Serves each host's full history in 50-row pages, like the server. */
function serve(histories: Record<string, readonly BotRun[]>, request: BotHistoryRequest) {
  return ok(
    request,
    (histories[request.source.environmentId] ?? []).slice(request.offset, request.offset + 50),
  );
}

describe("bot overview history", () => {
  it("pages only connected, current, permitted installations, never a disconnected representative", () => {
    const installations = [installation(hostA, false), installation(hostB, true)];
    const sources = historySources(installations);
    expect(sources.map((source) => source.environmentId)).toEqual([hostB]);
    expect(historyRequests(null, sources, "refresh")).toEqual([{ source: sources[0], offset: 0 }]);
  });

  it("keeps every row of 50+10 and continues only the host with more", () => {
    const installations = [installation(hostA, true), installation(hostB, true)];
    const sources = historySources(installations);
    const histories = { [hostA]: runs("a", 60), [hostB]: runs("b", 10) };
    let state: BotHistoryState = applyHistoryResponses(
      null,
      "refresh",
      historyRequests(null, sources, "refresh").map((request) => serve(histories, request)),
    );
    expect(mergedHistory(state, installations)).toHaveLength(60);
    const more = historyRequests(state, sources, "more");
    expect(more).toEqual([{ source: sources[0], offset: 50 }]);
    state = applyHistoryResponses(
      state,
      "more",
      more.map((request) => serve(histories, request)),
    );
    const merged = mergedHistory(state, installations);
    expect(merged).toHaveLength(70);
    expect(new Set(merged.map((row) => `${row.environmentId}:${row.messageId}`)).size).toBe(70);
    expect(merged.filter((row) => row.label === `Host ${hostB}`)).toHaveLength(10);
    expect(historyCanLoadMore(state, sources)).toBe(false);
  });

  it("continues both hosts of 50+50 from their own offsets until both are exhausted", () => {
    const installations = [installation(hostA, true), installation(hostB, true)];
    const sources = historySources(installations);
    const histories = { [hostA]: runs("a", 50), [hostB]: runs("b", 80) };
    let state = applyHistoryResponses(
      null,
      "refresh",
      historyRequests(null, sources, "refresh").map((request) => serve(histories, request)),
    );
    expect(mergedHistory(state, installations)).toHaveLength(100);
    expect(historyRequests(state, sources, "more").map((request) => request.offset)).toEqual([
      50, 50,
    ]);
    state = applyHistoryResponses(
      state,
      "more",
      historyRequests(state, sources, "more").map((request) => serve(histories, request)),
    );
    expect(mergedHistory(state, installations)).toHaveLength(130);
    expect(historyCanLoadMore(state, sources)).toBe(false);
  });

  it("keeps a failed host's progress and retries it alone at its own offset", () => {
    const installations = [installation(hostA, true), installation(hostB, true)];
    const sources = historySources(installations);
    const histories = { [hostA]: runs("a", 60), [hostB]: runs("b", 10) };
    const first = historyRequests(null, sources, "refresh");
    let state = applyHistoryResponses(null, "refresh", [
      serve(histories, first[0]!),
      fail(first[1]!),
    ]);
    expect(historyFailures(state, sources).map((source) => source.environmentId)).toEqual([hostB]);
    expect(historyRequests(state, sources, "more")).toEqual([{ source: sources[0], offset: 50 }]);
    const retry = historyRequests(state, sources, "retry");
    expect(retry).toEqual([{ source: sources[1], offset: 0 }]);
    state = applyHistoryResponses(
      state,
      "retry",
      retry.map((request) => serve(histories, request)),
    );
    expect(historyFailures(state, sources)).toEqual([]);
    expect(mergedHistory(state, installations)).toHaveLength(60);
  });

  it("ignores a page for an offset its host has moved past and dedupes shifted rows per host", () => {
    const installations = [installation(hostA, true), installation(hostB, true)];
    const sources = historySources(installations);
    const page = runs("a", 50);
    let state = applyHistoryResponses(null, "refresh", [
      ok({ source: sources[0]!, offset: 0 }, page),
      ok({ source: sources[1]!, offset: 0 }, runs("a", 1)),
    ]);
    state = applyHistoryResponses(state, "more", [ok({ source: sources[0]!, offset: 0 }, page)]);
    expect(mergedHistory(state, installations)).toHaveLength(51);
    // A new run shifted the server's list by one, so page two repeats the oldest row.
    state = applyHistoryResponses(state, "more", [
      ok({ source: sources[0]!, offset: 50 }, runs("a", 5, 49)),
    ]);
    const merged = mergedHistory(state, installations);
    expect(merged.filter((row) => row.environmentId === hostA)).toHaveLength(54);
    // Same message id on another host is a different run.
    expect(merged.filter((row) => row.messageId === "msg-a-0")).toHaveLength(2);
  });

  it("orders deterministically and drops rows of a replaced Bot id", () => {
    const sources = historySources([installation(hostB, true), installation(hostA, true)]);
    const state = applyHistoryResponses(null, "refresh", [
      ok({ source: sources[0]!, offset: 0 }, runs("x", 2)),
      ok({ source: sources[1]!, offset: 0 }, runs("x", 2)),
    ]);
    expect(
      mergedHistory(state, [installation(hostB, true), installation(hostA, true)]).map(
        (row) => `${row.environmentId}:${row.messageId}`,
      ),
    ).toEqual(["env-a:msg-x-0", "env-b:msg-x-0", "env-a:msg-x-1", "env-b:msg-x-1"]);
    const replaced = mergedHistory(state, [
      installation(hostA, true),
      installation(hostB, true, "bot-2"),
      installation(hostC, false),
    ]);
    expect(replaced.map((row) => row.environmentId)).toEqual([hostA, hostA]);
  });

  it("keeps loaded rows of a host that disconnects but stops paging it", () => {
    const histories = { [hostA]: runs("a", 50), [hostB]: runs("b", 50) };
    const connected = [installation(hostA, true), installation(hostB, true)];
    const state = applyHistoryResponses(
      null,
      "refresh",
      historyRequests(null, historySources(connected), "refresh").map((request) =>
        serve(histories, request),
      ),
    );
    const disconnected = [installation(hostA, true), installation(hostB, false)];
    expect(mergedHistory(state, disconnected)).toHaveLength(100);
    expect(
      historyRequests(state, historySources(disconnected), "more").map(
        (request) => request.source.environmentId,
      ),
    ).toEqual([hostA]);
  });
});
