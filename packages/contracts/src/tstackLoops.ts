import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const TSTACK_MIDDLE_STAGE_IDS = [
  "intake_issue",
  "split",
  "key",
  "build",
  "harness",
  "proof_grade",
  "integrity",
  "review",
  "pr_ci",
  "merge",
] as const;

export const TstackMiddleStageId = Schema.Literals(TSTACK_MIDDLE_STAGE_IDS);
export type TstackMiddleStageId = typeof TstackMiddleStageId.Type;

export const TSTACK_INNER_STEP_IDS = [
  "edit",
  "compiler",
  "static_gates",
  "tests",
  "journeys",
  "diff",
] as const;

export const TstackInnerStepId = Schema.Literals(TSTACK_INNER_STEP_IDS);
export type TstackInnerStepId = typeof TstackInnerStepId.Type;

export const TstackStageSegmentStatus = Schema.Literals([
  "done",
  "current",
  "retry",
  "stopped",
  "skipped",
  "pending",
]);
export type TstackStageSegmentStatus = typeof TstackStageSegmentStatus.Type;

export const TstackOuterLoopStatus = Schema.Literals([
  "idle",
  "detected",
  "skipped_no_candidates",
  "routed",
  "failed",
]);
export type TstackOuterLoopStatus = typeof TstackOuterLoopStatus.Type;

export const TstackLoopRunStatus = Schema.Literals(["running", "stopped", "completed"]);
export type TstackLoopRunStatus = typeof TstackLoopRunStatus.Type;

export const TstackLoopThreadBinding = Schema.Struct({
  threadId: TrimmedNonEmptyString,
  role: TrimmedNonEmptyString,
  stageId: TstackMiddleStageId,
  active: Schema.Boolean,
});
export type TstackLoopThreadBinding = typeof TstackLoopThreadBinding.Type;

export const TstackLoopStageRow = Schema.Struct({
  stageId: TstackMiddleStageId,
  index: PositiveInt,
  status: TstackStageSegmentStatus,
  attempts: NonNegativeInt,
  durationMs: Schema.NullOr(NonNegativeInt),
  threadId: Schema.NullOr(TrimmedNonEmptyString),
  url: Schema.NullOr(TrimmedNonEmptyString),
  rulesCount: Schema.NullOr(NonNegativeInt),
  reviewRound: Schema.NullOr(PositiveInt),
  maxReviewRounds: Schema.NullOr(PositiveInt),
  openBlockers: Schema.NullOr(NonNegativeInt),
  prNumber: Schema.NullOr(PositiveInt),
  ciSummary: Schema.NullOr(TrimmedNonEmptyString),
});
export type TstackLoopStageRow = typeof TstackLoopStageRow.Type;

export const TstackOuterLoopSummary = Schema.Struct({
  status: TstackOuterLoopStatus,
  candidateCount: NonNegativeInt,
  rulePrUrls: Schema.Array(TrimmedNonEmptyString),
  threadId: Schema.NullOr(TrimmedNonEmptyString),
});
export type TstackOuterLoopSummary = typeof TstackOuterLoopSummary.Type;

export const TstackLoopRunSummary = Schema.Struct({
  runId: TrimmedNonEmptyString,
  title: TrimmedNonEmptyString,
  repoSlug: Schema.NullOr(TrimmedNonEmptyString),
  repoRoot: Schema.NullOr(TrimmedNonEmptyString),
  projectId: Schema.NullOr(TrimmedNonEmptyString),
  branch: Schema.NullOr(TrimmedNonEmptyString),
  originThreadId: Schema.NullOr(TrimmedNonEmptyString),
  primaryThreadId: Schema.NullOr(TrimmedNonEmptyString),
  splitParentRunId: Schema.NullOr(TrimmedNonEmptyString),
  splitPartCount: Schema.NullOr(PositiveInt),
  status: TstackLoopRunStatus,
  middleStageId: TstackMiddleStageId,
  middleStageIndex: PositiveInt,
  segments: Schema.Array(TstackStageSegmentStatus),
  innerStepId: Schema.NullOr(TstackInnerStepId),
  innerStepIndex: Schema.NullOr(PositiveInt),
  outerLoop: TstackOuterLoopSummary,
  retryCount: NonNegativeInt,
  reviewRound: NonNegativeInt,
  maxReviewRounds: PositiveInt,
  openBlockers: NonNegativeInt,
  keyRulesCount: Schema.NullOr(NonNegativeInt),
  issueNumber: Schema.NullOr(PositiveInt),
  issueUrl: Schema.NullOr(TrimmedNonEmptyString),
  prNumber: Schema.NullOr(PositiveInt),
  prUrl: Schema.NullOr(TrimmedNonEmptyString),
  ciSummary: Schema.NullOr(TrimmedNonEmptyString),
  stopReason: Schema.NullOr(TrimmedNonEmptyString),
  stopQuestion: Schema.NullOr(TrimmedNonEmptyString),
  startedAt: TrimmedNonEmptyString,
  updatedAt: TrimmedNonEmptyString,
  elapsedMs: NonNegativeInt,
  truncatedTail: Schema.Boolean,
  threads: Schema.Array(TstackLoopThreadBinding),
  stageRows: Schema.Array(TstackLoopStageRow),
});
export type TstackLoopRunSummary = typeof TstackLoopRunSummary.Type;

export const TstackLoopsStatusResponse = Schema.Struct({
  runs: Schema.Array(TstackLoopRunSummary),
  scannedAt: TrimmedNonEmptyString,
});
export type TstackLoopsStatusResponse = typeof TstackLoopsStatusResponse.Type;
