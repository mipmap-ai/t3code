import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { TSTACK_MIDDLE_STAGE_IDS, type TstackLoopRunSummary } from "@t3tools/contracts/tstackLoops";
import { describe, expect, it } from "vite-plus/test";

import {
  computeFleetRadarDots,
  computeSingleRunRingDots,
  findTstackLoopForThread,
  formatCompactElapsed,
  parseThreadRefFromPathname,
  selectHighlightStageRows,
  summarizeTstackFleet,
  type ScopedTstackLoopRun,
} from "./tstackLoops.logic";

const ENV_LOCAL = EnvironmentId.make("env-local");
const ENV_MINI = EnvironmentId.make("env-mini");

function makeRun(overrides: Partial<TstackLoopRunSummary> = {}): TstackLoopRunSummary {
  const segments = TSTACK_MIDDLE_STAGE_IDS.map((_, idx) =>
    idx < 7 ? "done" : idx === 7 ? "current" : "pending",
  ) as TstackLoopRunSummary["segments"];

  return {
    runId: "fs-20261212-100000-abcd1234",
    title: "Stack apply flow",
    repoSlug: "BrettHamlin/t3-patcher",
    repoRoot: "/repo",
    projectId: "proj-1",
    branch: "feat/stack-apply",
    originThreadId: "thread-origin",
    primaryThreadId: "thread-origin",
    splitParentRunId: null,
    splitPartCount: null,
    status: "running",
    middleStageId: "review",
    middleStageIndex: 8,
    segments,
    innerStepId: "journeys",
    innerStepIndex: 5,
    outerLoop: {
      status: "idle",
      candidateCount: 0,
      rulePrUrls: [],
      threadId: null,
    },
    retryCount: 2,
    reviewRound: 2,
    maxReviewRounds: 3,
    openBlockers: 1,
    keyRulesCount: 6,
    issueNumber: 42,
    issueUrl: "https://github.com/BrettHamlin/t3-patcher/issues/42",
    prNumber: 162,
    prUrl: "https://github.com/BrettHamlin/t3-patcher/pull/162",
    ciSummary: null,
    stopReason: null,
    stopQuestion: null,
    startedAt: "2026-12-12T10:00:00.000Z",
    updatedAt: "2026-12-12T10:34:00.000Z",
    elapsedMs: 34 * 60_000,
    truncatedTail: false,
    threads: [
      { threadId: "thread-origin", role: "origin", stageId: "intake_issue", active: false },
      { threadId: "thread-builder", role: "fix_builder", stageId: "review", active: true },
      { threadId: "thread-reviewer", role: "reviewer", stageId: "review", active: false },
    ],
    stageRows: TSTACK_MIDDLE_STAGE_IDS.map((stageId, idx) => ({
      stageId,
      index: idx + 1,
      status: segments[idx]!,
      attempts: idx <= 7 ? 1 : 0,
      durationMs: idx < 7 ? 120_000 : null,
      threadId: stageId === "review" ? "thread-reviewer" : null,
      url: stageId === "pr_ci" ? "https://github.com/BrettHamlin/t3-patcher/pull/162" : null,
      rulesCount: stageId === "key" ? 6 : null,
      reviewRound: stageId === "review" ? 2 : null,
      maxReviewRounds: stageId === "review" ? 3 : null,
      openBlockers: stageId === "review" ? 1 : null,
      prNumber: stageId === "pr_ci" ? 162 : null,
      ciSummary: null,
    })),
    ...overrides,
  };
}

describe("tstackLoops.logic", () => {
  it("matches both origin and spawned role threads while returning null for ordinary threads", () => {
    const runs: ReadonlyArray<ScopedTstackLoopRun> = [
      { environmentId: ENV_LOCAL, environmentLabel: "This Mac", run: makeRun() },
    ];

    const originMatch = findTstackLoopForThread(runs, ENV_LOCAL, "thread-origin");
    expect(originMatch?.isOrigin).toBe(true);
    expect(originMatch?.matchedRole).toBe("origin");

    const reviewerMatch = findTstackLoopForThread(runs, ENV_LOCAL, "thread-reviewer");
    expect(reviewerMatch?.isOrigin).toBe(false);
    expect(reviewerMatch?.matchedRole).toBe("reviewer");

    expect(findTstackLoopForThread(runs, ENV_MINI, "thread-origin")).toBeNull();
    expect(findTstackLoopForThread(runs, ENV_LOCAL, "unrelated-chat-thread")).toBeNull();
  });

  it("summarizes fleet status, ring dots, elapsed durations, and route pathnames", () => {
    const runs: ReadonlyArray<ScopedTstackLoopRun> = [
      { environmentId: ENV_LOCAL, environmentLabel: "This Mac", run: makeRun() },
      {
        environmentId: ENV_MINI,
        environmentLabel: "Mac mini",
        run: makeRun({
          runId: "fs-stopped",
          status: "stopped",
          middleStageId: "key",
          middleStageIndex: 3,
          innerStepId: null,
          innerStepIndex: null,
          retryCount: 0,
          outerLoop: {
            status: "routed",
            candidateCount: 1,
            rulePrUrls: ["https://github.com/BrettHamlin/tstack/pull/159"],
            threadId: null,
          },
        }),
      },
    ];

    const fleet = summarizeTstackFleet(runs);
    expect(fleet).toEqual({
      totalCount: 2,
      activeCount: 1,
      pausedCount: 1,
      retryingCount: 1,
      completedCount: 0,
      outerRulePrCount: 1,
      attentionTone: "stopped",
    });

    expect(computeSingleRunRingDots(runs[0]!.run)).toHaveLength(2);
    expect(computeSingleRunRingDots(runs[1]!.run)).toHaveLength(2);
    expect(computeFleetRadarDots(runs)).toHaveLength(3);
    expect(selectHighlightStageRows(runs[0]!.run, 4).map((row) => row.stageId)).toEqual([
      "proof_grade",
      "integrity",
      "review",
      "pr_ci",
    ]);

    expect(formatCompactElapsed(20_000)).toBe("<1m");
    expect(formatCompactElapsed(34 * 60_000)).toBe("34m");
    expect(formatCompactElapsed(135 * 60_000)).toBe("2h 15m");

    expect(parseThreadRefFromPathname("/env-local/thread-origin")).toEqual({
      environmentId: ENV_LOCAL,
      threadId: "thread-origin",
    });
    expect(parseThreadRefFromPathname("/settings/general")).toBeNull();
    expect(parseThreadRefFromPathname("/draft/draft-1")).toBeNull();
  });
});
