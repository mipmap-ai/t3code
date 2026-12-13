import { describe, expect, it } from "vite-plus/test";

import {
  computeSupernovaFilterCounts,
  filterThreadsBySupernovaFilter,
  SUPERNOVA_STATUS_BANDS,
  threadIsRunning,
  threadNeedsAttention,
  type ThreadAttentionCandidate,
} from "./supernovaWorkspace.logic";

function makeRun(
  status: NonNullable<ThreadAttentionCandidate["latestRun"]>["status"],
): NonNullable<ThreadAttentionCandidate["latestRun"]> {
  return {
    runId: "run-1" as NonNullable<ThreadAttentionCandidate["latestRun"]>["runId"],
    status,
    requestedAt: null,
    startedAt: null,
    completedAt: null,
    assistantMessageId: null,
  };
}

function makeCandidate(
  overrides: Partial<ThreadAttentionCandidate> = {},
): ThreadAttentionCandidate {
  return {
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    latestRun: makeRun("completed"),
    runningSubagentCount: 0,
    remoteWorking: false,
    tags: [],
    ...overrides,
  };
}

describe("supernovaWorkspace.logic", () => {
  it("identifies threads needing attention from approvals, user input, or failed runs", () => {
    expect(threadNeedsAttention(makeCandidate())).toBe(false);
    expect(threadNeedsAttention(makeCandidate({ hasPendingApprovals: true }))).toBe(true);
    expect(threadNeedsAttention(makeCandidate({ hasPendingUserInput: true }))).toBe(true);
    expect(threadNeedsAttention(makeCandidate({ latestRun: makeRun("failed") }))).toBe(true);
  });

  it("identifies running threads from latestRun status, running subagents, or remote work", () => {
    expect(threadIsRunning(makeCandidate())).toBe(false);
    expect(threadIsRunning(makeCandidate({ latestRun: makeRun("running") }))).toBe(true);
    expect(threadIsRunning(makeCandidate({ latestRun: makeRun("queued") }))).toBe(true);
    expect(threadIsRunning(makeCandidate({ runningSubagentCount: 1 }))).toBe(true);
    expect(threadIsRunning(makeCandidate({ remoteWorking: true }))).toBe(true);
  });

  it("computes counts and filters by status and case-insensitive tag", () => {
    const threads = [
      makeCandidate({ hasPendingApprovals: true, tags: ["Release"] }),
      makeCandidate({ latestRun: makeRun("running"), tags: ["release", "Mobile"] }),
      makeCandidate({ latestRun: makeRun("failed"), tags: ["Desktop"] }),
      makeCandidate({ tags: [] }),
    ];

    expect(computeSupernovaFilterCounts(threads)).toEqual({
      all: 4,
      needsYou: 2,
      running: 1,
    });

    expect(filterThreadsBySupernovaFilter(threads, "needs-you")).toHaveLength(2);
    expect(filterThreadsBySupernovaFilter(threads, "running")).toHaveLength(1);
    expect(filterThreadsBySupernovaFilter(threads, "all", "RELEASE")).toHaveLength(2);
    expect(filterThreadsBySupernovaFilter(threads, "needs-you", "release")).toHaveLength(1);
    expect(filterThreadsBySupernovaFilter(threads, "running", "desktop")).toHaveLength(0);
  });

  it("defines distinct status band accents for both light and dark modes", () => {
    for (const mode of ["light", "dark"] as const) {
      const bands = SUPERNOVA_STATUS_BANDS[mode];
      const accents = new Set([
        bands.active.accent,
        bands.working.accent,
        bands.snoozed.accent,
        bands.settled.accent,
      ]);
      expect(accents.size).toBe(4);
    }
  });
});
