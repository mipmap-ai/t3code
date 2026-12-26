import type {
  ModelRoutingActiveRunCompleted,
  ModelRoutingDiscovery,
  ModelRoutingStatusResponse,
} from "@t3tools/contracts/modelRouting";

export interface DiscoverySummaryCounts {
  readonly awaitingEvals: number;
  readonly versionChanged: number;
  readonly unmappedModels: number;
}

export function summarizeDiscoveryCounts(discovery: ModelRoutingDiscovery): DiscoverySummaryCounts {
  return {
    awaitingEvals: discovery.unevaluatedModels.length,
    versionChanged: discovery.snapshotDrifts.length,
    unmappedModels: discovery.uncatalogedModels.length + discovery.uncatalogedSnapshots.length,
  };
}

export function sortCompletedTargets(
  targets: ReadonlyArray<ModelRoutingActiveRunCompleted>,
): ReadonlyArray<ModelRoutingActiveRunCompleted> {
  return [...targets].sort((left, right) => {
    if (left.score === null && right.score === null) return 0;
    if (left.score === null) return 1;
    if (right.score === null) return -1;
    return right.score - left.score;
  });
}

export function scorePercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 100)));
}

export function evalRunOutcome(
  run: ModelRoutingStatusResponse["activeRun"],
): "completion" | "failed" | null {
  if (run.running) return null;
  const completed = run.completedTargets ?? [];
  if (completed.length > 0) {
    if (
      completed.some(
        (entry) =>
          entry.status === "failed" ||
          entry.status === "gate_failed" ||
          entry.status === "error" ||
          !entry.passed,
      )
    ) {
      return "failed";
    }
    return completed.every((entry) => entry.status === "passed" && entry.passed)
      ? "completion"
      : null;
  }
  if (run.steps.length === 0) return null;
  if (
    run.steps.some(
      (step) =>
        step.status === "failed" || step.status === "gate_failed" || step.status === "error",
    )
  )
    return "failed";
  return run.steps.every((step) => step.status === "passed") ? "completion" : null;
}
