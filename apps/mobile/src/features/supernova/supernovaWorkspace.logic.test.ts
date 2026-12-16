import { describe, expect, it } from "vite-plus/test";

import {
  computeSupernovaFilterCounts,
  deriveSupernovaFilterBarLayout,
  filterThreadsBySupernovaFilter,
  shouldFlattenSupernovaThreadList,
  SUPERNOVA_STATUS_BANDS,
  threadIsRunning,
  threadNeedsAttention,
  type SupernovaThreadFilter,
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
      favorites: 0,
    });

    const starred = (thread: ThreadAttentionCandidate) =>
      thread === threads[1] || thread === threads[2];
    expect(computeSupernovaFilterCounts(threads, starred).favorites).toBe(2);
    expect(filterThreadsBySupernovaFilter(threads, "favorites", "release", starred)).toEqual([
      threads[1],
    ]);
    expect(shouldFlattenSupernovaThreadList("favorites", null)).toBe(true);
    expect(filterThreadsBySupernovaFilter(threads, "needs-you")).toHaveLength(2);
    expect(filterThreadsBySupernovaFilter(threads, "running")).toHaveLength(1);
    expect(filterThreadsBySupernovaFilter(threads, "all", "RELEASE")).toHaveLength(2);
    expect(filterThreadsBySupernovaFilter(threads, "needs-you", "release")).toHaveLength(1);
    expect(filterThreadsBySupernovaFilter(threads, "running", "desktop")).toHaveLength(0);
  });

  it("flattens thread list shelves when filtering by running status or any tag", () => {
    expect(shouldFlattenSupernovaThreadList("all", null)).toBe(false);
    expect(shouldFlattenSupernovaThreadList("needs-you", null)).toBe(false);
    expect(shouldFlattenSupernovaThreadList("running", null)).toBe(true);
    expect(shouldFlattenSupernovaThreadList("all", "devex")).toBe(true);
    expect(shouldFlattenSupernovaThreadList("needs-you", "devex")).toBe(true);
    expect(shouldFlattenSupernovaThreadList("running", "devex")).toBe(true);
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

  it("derives consistent filter bar layout invariants across every state combination", () => {
    const filters: ReadonlyArray<SupernovaThreadFilter> = ["all", "needs-you", "running"];
    for (const filter of filters) {
      for (const tagCount of [0, 3]) {
        for (const selectedTagKey of [null, "release"]) {
          for (const hasMatchedSelectedTag of selectedTagKey === null ? [false] : [false, true]) {
            for (const hasWatch of [false, true]) {
              for (const sidebarSurface of [false, true]) {
                for (const gutter of [0, 48]) {
                  for (const platformOS of ["android", "ios"] as const) {
                    const layout = deriveSupernovaFilterBarLayout({
                      filter,
                      tagCount,
                      selectedTagKey,
                      hasMatchedSelectedTag,
                      hasWatch,
                      sidebarSurface,
                      gutter,
                      platformOS,
                    });

                    expect(layout.horizontalPadding).toBe((sidebarSurface ? 12 : 16) + gutter);
                    expect(layout.row1PaddingTop).toBe(platformOS === "android" ? 6 : 2);
                    expect(layout.hasActiveFilter).toBe(
                      filter !== "all" || selectedTagKey !== null,
                    );
                    expect(layout.showResetButton).toBe(layout.hasActiveFilter);
                    expect(layout.showTagMenu).toBe(tagCount > 0);
                    expect(layout.showSecondaryTagRow).toBe(hasMatchedSelectedTag);
                    expect(layout.showInlineControls).toBe(
                      !hasMatchedSelectedTag && (tagCount > 0 || layout.hasActiveFilter),
                    );
                    expect(layout.showWatchButton).toBe(hasMatchedSelectedTag && hasWatch);
                    // Controls never appear in both rows simultaneously.
                    expect(layout.showInlineControls && layout.showSecondaryTagRow).toBe(false);
                  }
                }
              }
            }
          }
        }
      }
    }
  });
});
