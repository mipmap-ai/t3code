import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  TstackInnerStepId,
  TstackLoopRunSummary,
  TstackLoopStageRow,
  TstackMiddleStageId,
} from "@t3tools/contracts/tstackLoops";

export interface ScopedTstackLoopRun {
  readonly environmentId: EnvironmentId | null;
  readonly environmentLabel: string | null;
  readonly run: TstackLoopRunSummary;
}

export interface ThreadTstackLoopMatch {
  readonly scopedRun: ScopedTstackLoopRun;
  readonly matchedRole: string;
  readonly isOrigin: boolean;
  readonly matchedStageId: TstackMiddleStageId;
}

export interface TstackFleetSummary {
  readonly totalCount: number;
  readonly activeCount: number;
  readonly pausedCount: number;
  readonly retryingCount: number;
  readonly completedCount: number;
  readonly outerRulePrCount: number;
  readonly attentionTone: "stopped" | "retrying" | "running" | "idle";
}

export interface RingDotPoint {
  readonly key: string;
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly fill: string;
}

const DIAL_CENTER = 48;
const OUTER_RING_RADIUS = 41;
const MIDDLE_RING_RADIUS = 28;
const INNER_RING_RADIUS = 15;

export const TSTACK_RING_COLORS = {
  outer: "#c44b8f",
  middle: "#3b8fd4",
  inner: "#d6853c",
  stopped: "#ef4444",
  retry: "#f59e0b",
  done: "#22c55e",
} as const;

function polarPoint(
  radius: number,
  angleDegrees: number,
): { readonly cx: number; readonly cy: number } {
  const radians = (angleDegrees * Math.PI) / 180;
  return {
    cx: Number((DIAL_CENTER + radius * Math.cos(radians)).toFixed(2)),
    cy: Number((DIAL_CENTER + radius * Math.sin(radians)).toFixed(2)),
  };
}

function middleStageAngleDegrees(stageIndex: number): number {
  const clamped = Math.min(10, Math.max(1, stageIndex));
  return -90 + (clamped - 1) * 36;
}

function innerStepAngleDegrees(stepIndex: number): number {
  const clamped = Math.min(6, Math.max(1, stepIndex));
  return -90 + (clamped - 1) * 60;
}

export function computeSingleRunRingDots(run: TstackLoopRunSummary): ReadonlyArray<RingDotPoint> {
  const dots: RingDotPoint[] = [];

  const middleColor =
    run.status === "stopped"
      ? TSTACK_RING_COLORS.stopped
      : run.status === "completed"
        ? TSTACK_RING_COLORS.done
        : run.retryCount > 0
          ? TSTACK_RING_COLORS.retry
          : TSTACK_RING_COLORS.middle;

  const midPos = polarPoint(MIDDLE_RING_RADIUS, middleStageAngleDegrees(run.middleStageIndex));
  dots.push({
    key: "middle",
    cx: midPos.cx,
    cy: midPos.cy,
    r: 4.8,
    fill: middleColor,
  });

  if (run.innerStepIndex !== null) {
    const innerPos = polarPoint(INNER_RING_RADIUS, innerStepAngleDegrees(run.innerStepIndex));
    dots.push({
      key: "inner",
      cx: innerPos.cx,
      cy: innerPos.cy,
      r: 4,
      fill: TSTACK_RING_COLORS.inner,
    });
  }

  if (run.outerLoop.rulePrUrls.length > 0 || run.outerLoop.status === "detected") {
    const outerAngle = run.outerLoop.rulePrUrls.length > 0 ? 135 : -45;
    const outerPos = polarPoint(OUTER_RING_RADIUS, outerAngle);
    dots.push({
      key: "outer",
      cx: outerPos.cx,
      cy: outerPos.cy,
      r: 4.3,
      fill: TSTACK_RING_COLORS.outer,
    });
  }

  return dots;
}

export function computeFleetRadarDots(
  runs: ReadonlyArray<ScopedTstackLoopRun>,
): ReadonlyArray<RingDotPoint> {
  const dots: RingDotPoint[] = [];
  const countsByStage = new Map<number, number>();
  const visibleRuns = runs.slice(0, 12);

  for (const item of visibleRuns) {
    const { run } = item;
    const seen = countsByStage.get(run.middleStageIndex) ?? 0;
    countsByStage.set(run.middleStageIndex, seen + 1);
    const spreadOffset = seen === 0 ? 0 : (seen % 2 === 1 ? 1 : -1) * Math.ceil(seen / 2) * 10;
    const pos = polarPoint(
      MIDDLE_RING_RADIUS,
      middleStageAngleDegrees(run.middleStageIndex) + spreadOffset,
    );
    const fill =
      run.status === "stopped"
        ? TSTACK_RING_COLORS.stopped
        : run.status === "completed"
          ? TSTACK_RING_COLORS.done
          : run.retryCount > 0
            ? TSTACK_RING_COLORS.retry
            : run.middleStageId === "pr_ci"
              ? TSTACK_RING_COLORS.done
              : TSTACK_RING_COLORS.middle;

    dots.push({
      key: `${item.environmentId ?? "primary"}:${run.runId}`,
      cx: pos.cx,
      cy: pos.cy,
      r: 4.5,
      fill,
    });

    if (run.outerLoop.rulePrUrls.length > 0 || run.outerLoop.status === "detected") {
      const outerPos = polarPoint(OUTER_RING_RADIUS, 135 + spreadOffset);
      dots.push({
        key: `${item.environmentId ?? "primary"}:${run.runId}:outer`,
        cx: outerPos.cx,
        cy: outerPos.cy,
        r: 4.2,
        fill: TSTACK_RING_COLORS.outer,
      });
    }
  }

  return dots;
}

export function findTstackLoopForThread(
  runs: ReadonlyArray<ScopedTstackLoopRun>,
  environmentId: EnvironmentId | null,
  threadId: string | null,
): ThreadTstackLoopMatch | null {
  if (!threadId) return null;

  for (const scopedRun of runs) {
    if (
      environmentId !== null &&
      scopedRun.environmentId !== null &&
      scopedRun.environmentId !== environmentId
    ) {
      continue;
    }
    const binding = scopedRun.run.threads.find((candidate) => candidate.threadId === threadId);
    if (binding) {
      return {
        scopedRun,
        matchedRole: binding.role,
        isOrigin: scopedRun.run.originThreadId === threadId || binding.role === "origin",
        matchedStageId: binding.stageId,
      };
    }
  }

  return null;
}

export function summarizeTstackFleet(runs: ReadonlyArray<ScopedTstackLoopRun>): TstackFleetSummary {
  let activeCount = 0;
  let pausedCount = 0;
  let retryingCount = 0;
  let completedCount = 0;
  let outerRulePrCount = 0;

  for (const { run } of runs) {
    if (run.status === "running") {
      activeCount += 1;
      if (run.retryCount > 0) retryingCount += 1;
    } else if (run.status === "stopped") {
      pausedCount += 1;
    } else {
      completedCount += 1;
    }
    outerRulePrCount += run.outerLoop.rulePrUrls.length;
  }

  const attentionTone =
    pausedCount > 0
      ? "stopped"
      : retryingCount > 0
        ? "retrying"
        : activeCount > 0
          ? "running"
          : "idle";

  return {
    totalCount: runs.length,
    activeCount,
    pausedCount,
    retryingCount,
    completedCount,
    outerRulePrCount,
    attentionTone,
  };
}

export function selectHighlightStageRows(
  run: TstackLoopRunSummary,
  maxRows = 4,
): ReadonlyArray<TstackLoopStageRow> {
  const activeOrStopped = run.stageRows.filter(
    (row) => row.status === "current" || row.status === "stopped" || row.status === "retry",
  );
  const completedWithInfo = run.stageRows.filter(
    (row) =>
      row.status === "done" &&
      !activeOrStopped.some((chosen) => chosen.stageId === row.stageId) &&
      (row.threadId !== null || row.url !== null || row.rulesCount !== null || row.attempts > 0),
  );
  const nextPending = run.stageRows.find((row) => row.status === "pending");

  const combined: TstackLoopStageRow[] = [
    ...completedWithInfo.slice(-2),
    ...activeOrStopped,
    ...(nextPending ? [nextPending] : []),
  ];

  const deduped: TstackLoopStageRow[] = [];
  const seen = new Set<TstackMiddleStageId>();
  for (const row of combined) {
    if (!seen.has(row.stageId)) {
      seen.add(row.stageId);
      deduped.push(row);
    }
  }

  return deduped.sort((a, b) => a.index - b.index).slice(-maxRows);
}

export function formatCompactElapsed(elapsedMs: number): string {
  const totalMinutes = Math.floor(Math.max(0, elapsedMs) / 60_000);
  if (totalMinutes < 1) return "<1m";
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

const NON_THREAD_TOP_SEGMENTS = new Set([
  "draft",
  "settings",
  "pull-requests",
  "issues",
  "picks",
  "usage",
  "new",
  "pair",
  "connect",
  "connect-agent",
  "welcome",
  "projects",
]);

export function parseThreadRefFromPathname(pathname: string): {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
} | null {
  const parts = pathname.replace(/\/+$/u, "").split("/");
  if (parts.length !== 3 || parts[0] !== "") return null;
  let envSegment: string;
  let threadSegment: string;
  try {
    envSegment = decodeURIComponent(parts[1]!);
    threadSegment = decodeURIComponent(parts[2]!);
  } catch {
    return null;
  }
  if (
    envSegment.length === 0 ||
    threadSegment.length === 0 ||
    NON_THREAD_TOP_SEGMENTS.has(envSegment)
  ) {
    return null;
  }
  return {
    environmentId: envSegment as EnvironmentId,
    threadId: threadSegment,
  };
}

export function innerStepShortCode(stepId: TstackInnerStepId): string {
  switch (stepId) {
    case "edit":
      return "1/6";
    case "compiler":
      return "2/6";
    case "static_gates":
      return "3/6";
    case "tests":
      return "4/6";
    case "journeys":
      return "5/6";
    case "diff":
      return "6/6";
  }
}
