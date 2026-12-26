import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  TstackInnerStepId,
  TstackLoopRunSummary,
  TstackMiddleStageId,
} from "@t3tools/contracts/tstackLoops";
import { T, useGT, type GT } from "gt-react";
import { readLocalApi } from "~/localApi";
import { cn } from "~/lib/utils";

import { usePrimaryEnvironmentId } from "../state/environments";
import {
  computeFleetRadarDots,
  computeSingleRunRingDots,
  innerStepShortCode,
  summarizeTstackFleet,
  TSTACK_RING_COLORS,
  type ScopedTstackLoopRun,
} from "./tstackLoops.logic";

export function openExternalLoopUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return;
  }
  const localApi = readLocalApi();
  if (localApi) {
    void localApi.shell.openExternal(parsed.href);
    return;
  }
  window.open(parsed.href, "_blank", "noopener,noreferrer");
}

export function copyTextToClipboard(text: string): Promise<boolean> {
  if (!navigator.clipboard) return Promise.resolve(false);
  return navigator.clipboard.writeText(text).then(
    () => true,
    () => false,
  );
}

export function middleStageLabel(gt: GT, stageId: TstackMiddleStageId): string {
  switch (stageId) {
    case "intake_issue":
      return gt`1. Intake & Issue`;
    case "split":
      return gt`2. Split`;
    case "key":
      return gt`3. Hidden Key`;
    case "build":
      return gt`4. Build`;
    case "harness":
      return gt`5. Harness Diff`;
    case "proof_grade":
      return gt`6. Proof & Grade`;
    case "integrity":
      return gt`7. Integrity`;
    case "review":
      return gt`8. Review`;
    case "pr_ci":
      return gt`9. PR + CI`;
    case "merge":
      return gt`10. Merge Gate`;
  }
}

function middleStageShortName(gt: GT, stageId: TstackMiddleStageId): string {
  switch (stageId) {
    case "intake_issue":
      return gt`Intake`;
    case "split":
      return gt`Split`;
    case "key":
      return gt`Key`;
    case "build":
      return gt`Build`;
    case "harness":
      return gt`Harness`;
    case "proof_grade":
      return gt`Proof`;
    case "integrity":
      return gt`Integrity`;
    case "review":
      return gt`Review`;
    case "pr_ci":
      return gt`CI`;
    case "merge":
      return gt`Merge`;
  }
}

export function innerStepLabel(gt: GT, stepId: TstackInnerStepId): string {
  const code = innerStepShortCode(stepId);
  switch (stepId) {
    case "edit":
      return gt`${{ code }} Edit`;
    case "compiler":
      return gt`${{ code }} Compiler`;
    case "static_gates":
      return gt`${{ code }} Static Gates`;
    case "tests":
      return gt`${{ code }} Tests`;
    case "journeys":
      return gt`${{ code }} Journeys`;
    case "diff":
      return gt`${{ code }} Diff`;
  }
}

export function roleDisplayLabel(gt: GT, role: string): string {
  const lower = role.toLowerCase();
  if (lower === "origin") return gt`Main Run`;
  if (lower === "fix_builder") return gt`Fix Builder`;
  if (lower.includes("build")) return gt`Builder`;
  if (lower === "key_writer_a") return gt`Key Writer A`;
  if (lower === "key_writer_b") return gt`Key Writer B`;
  if (lower.includes("key")) return gt`Key Writer`;
  if (lower.includes("integrity")) return gt`Integrity Judge`;
  if (lower.includes("arbiter")) return gt`Arbiter`;
  if (lower.includes("review")) return gt`Reviewer`;
  if (lower.includes("correct")) return gt`Correction Loop`;
  if (lower.includes("split")) return gt`Split Writer`;
  return role;
}

export function TstackThreeRingsIcon({ className }: { readonly className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 16 16" fill="none" className={cn("size-4 shrink-0", className)}>
      <circle
        cx="8"
        cy="8"
        r="6.75"
        stroke={TSTACK_RING_COLORS.outer}
        strokeWidth="1.25"
        strokeDasharray="2.2 1.6"
      />
      <circle cx="8" cy="8" r="4.4" stroke={TSTACK_RING_COLORS.middle} strokeWidth="1.35" />
      <circle cx="8" cy="8" r="2.1" stroke={TSTACK_RING_COLORS.inner} strokeWidth="1.35" />
    </svg>
  );
}

export function TstackSingleRunDial({ run }: { readonly run: TstackLoopRunSummary }) {
  const dots = computeSingleRunRingDots(run);
  const centerLabel =
    run.status === "stopped"
      ? "!"
      : run.status === "completed"
        ? "✓"
        : `${run.middleStageIndex}/10`;

  return (
    <svg
      aria-hidden
      viewBox="0 0 96 96"
      className="size-20 shrink-0"
      data-testid="tstack-loop-thread-rings"
    >
      <circle
        cx="48"
        cy="48"
        r="41"
        fill="none"
        stroke={TSTACK_RING_COLORS.outer}
        strokeWidth="1.8"
        strokeDasharray="4 3"
        opacity={
          run.outerLoop.rulePrUrls.length > 0 || run.outerLoop.status === "detected" ? 0.85 : 0.4
        }
      />
      <circle
        cx="48"
        cy="48"
        r="28"
        fill="none"
        stroke={TSTACK_RING_COLORS.middle}
        strokeWidth="2.3"
      />
      <circle
        cx="48"
        cy="48"
        r="15"
        fill="none"
        stroke={TSTACK_RING_COLORS.inner}
        strokeWidth="2.3"
        opacity={run.innerStepIndex !== null ? 1 : 0.55}
      />
      {dots.map((dot) => (
        <circle key={dot.key} cx={dot.cx} cy={dot.cy} r={dot.r} fill={dot.fill} />
      ))}
      <text
        x="48"
        y="51"
        textAnchor="middle"
        className="fill-foreground text-3xs font-bold tabular-nums"
      >
        {centerLabel}
      </text>
    </svg>
  );
}

export function TstackFleetOverview({
  runs,
  currentRunId,
  onSelectThread,
}: {
  readonly runs: ReadonlyArray<ScopedTstackLoopRun>;
  readonly currentRunId?: string | null;
  readonly onSelectThread: (environmentId: EnvironmentId, threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const summary = summarizeTstackFleet(runs);
  const dots = computeFleetRadarDots(runs);
  const liveCount = summary.activeCount + summary.pausedCount;

  const distinctEnvironments = new Set(runs.map((item) => item.environmentId ?? "primary")).size;

  return (
    <div className="flex flex-col gap-2">
      <div className="grid grid-cols-[5rem_minmax(0,1fr)] items-center gap-2 rounded-xl bg-muted/45 p-1.5">
        <svg
          aria-hidden
          viewBox="0 0 96 96"
          className="size-20 shrink-0"
          data-testid="tstack-loop-fleet-rings"
        >
          <circle
            cx="48"
            cy="48"
            r="41"
            fill="none"
            stroke={TSTACK_RING_COLORS.outer}
            strokeWidth="1.8"
            strokeDasharray="4 3"
            opacity="0.65"
          />
          <circle
            cx="48"
            cy="48"
            r="28"
            fill="none"
            stroke={TSTACK_RING_COLORS.middle}
            strokeWidth="2.2"
          />
          <circle
            cx="48"
            cy="48"
            r="15"
            fill="none"
            stroke={TSTACK_RING_COLORS.inner}
            strokeWidth="2.2"
            opacity="0.7"
          />
          {dots.map((dot) => (
            <circle key={dot.key} cx={dot.cx} cy={dot.cy} r={dot.r} fill={dot.fill} />
          ))}
          <text
            x="48"
            y="51"
            textAnchor="middle"
            className="fill-foreground text-3xs font-bold tabular-nums"
          >
            {liveCount > 0 ? liveCount : summary.totalCount}
          </text>
        </svg>

        <div className="flex min-w-0 flex-col gap-0.5 text-2xs leading-4">
          {summary.pausedCount > 0 ? (
            <div className="truncate font-medium text-destructive">
              {gt`● ${{ count: summary.pausedCount }} paused on you`}
            </div>
          ) : null}
          {summary.retryingCount > 0 ? (
            <div className="truncate font-medium text-warning">
              {gt`● ${{ count: summary.retryingCount }} retrying`}
            </div>
          ) : null}
          <div className="truncate text-foreground">
            {gt`● ${{ count: summary.activeCount }} active · ${{ done: summary.completedCount }} done`}
          </div>
          {summary.outerRulePrCount > 0 ? (
            <div className="truncate font-medium" style={{ color: TSTACK_RING_COLORS.outer }}>
              {gt`● ${{ count: summary.outerRulePrCount }} outer rule PR`}
            </div>
          ) : (
            <div className="truncate text-muted-foreground">
              <T>Outer loop clean</T>
            </div>
          )}
        </div>
      </div>

      <div
        className="flex max-h-48 flex-col gap-1 overflow-y-auto"
        data-thread-details-loops-panel
        data-testid="tstack-loop-fleet-list"
      >
        {runs.map((scoped) => {
          const { run } = scoped;
          const isCurrent = currentRunId !== undefined && currentRunId === run.runId;
          const targetEnvId = scoped.environmentId ?? primaryEnvironmentId;
          const targetThreadId = run.primaryThreadId as ThreadId | null;
          const canNavigate = targetEnvId !== null && targetThreadId !== null;
          const repoName = run.repoSlug ? (run.repoSlug.split("/").at(-1) ?? run.repoSlug) : null;
          const subtitle =
            distinctEnvironments > 1 && scoped.environmentLabel
              ? repoName
                ? `${repoName} · ${scoped.environmentLabel}`
                : scoped.environmentLabel
              : repoName;
          const stageShort = middleStageShortName(gt, run.middleStageId);

          const pillNode =
            run.status === "stopped" ? (
              <span className="shrink-0 rounded-full border border-destructive/45 bg-destructive/15 px-1.5 py-0.5 text-3xs font-semibold text-destructive tabular-nums">
                {gt`! ${{ stage: stageShort }}`}
              </span>
            ) : run.status === "completed" ? (
              <span className="shrink-0 rounded-full border border-success-foreground/40 bg-success-foreground/15 px-1.5 py-0.5 text-3xs font-semibold text-success-foreground tabular-nums">
                <T>Done</T>
              </span>
            ) : run.retryCount > 0 ? (
              <span className="shrink-0 rounded-full border border-warning/45 bg-warning/15 px-1.5 py-0.5 text-3xs font-semibold text-warning tabular-nums">
                {`${run.middleStageIndex}/10 ↻${run.retryCount}`}
              </span>
            ) : (
              <span
                className="shrink-0 rounded-full border px-1.5 py-0.5 text-3xs font-semibold tabular-nums"
                style={{
                  color: TSTACK_RING_COLORS.middle,
                  borderColor: "color-mix(in srgb, #3b8fd4 42%, transparent)",
                  backgroundColor: "color-mix(in srgb, #3b8fd4 14%, transparent)",
                }}
              >
                {`${run.middleStageIndex}/10 ${stageShort}`}
              </span>
            );

          return (
            <button
              key={`${scoped.environmentId ?? "primary"}:${run.runId}`}
              type="button"
              disabled={!canNavigate}
              onClick={() => {
                if (targetEnvId && targetThreadId) {
                  onSelectThread(targetEnvId, targetThreadId);
                }
              }}
              data-testid="tstack-loop-fleet-row"
              data-run-id={run.runId}
              className={cn(
                "flex min-w-0 items-center justify-between gap-2 rounded-lg border px-2 py-1 text-left text-2xs transition-colors",
                canNavigate ? "cursor-pointer hover:bg-muted/65" : "cursor-default opacity-80",
                isCurrent ? "border-primary/35 bg-primary/10" : "border-transparent",
              )}
            >
              <span className="min-w-0 flex-1 truncate">
                <span className="font-medium text-foreground">{run.title}</span>
                {subtitle ? (
                  <span className="text-muted-foreground">{` · ${subtitle}`}</span>
                ) : null}
              </span>
              {pillNode}
            </button>
          );
        })}
      </div>
    </div>
  );
}
