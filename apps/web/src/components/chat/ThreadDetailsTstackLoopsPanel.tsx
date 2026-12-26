import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TstackLoopStageRow, TstackStageSegmentStatus } from "@t3tools/contracts/tstackLoops";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  findTstackLoopForThread,
  formatCompactElapsed,
  selectHighlightStageRows,
  TSTACK_RING_COLORS,
} from "../../tstackLoops/tstackLoops.logic";
import { tstackLoopsStatusAtom } from "../../tstackLoops/tstackLoopsStore";
import {
  copyTextToClipboard,
  innerStepLabel,
  middleStageLabel,
  openExternalLoopUrl,
  roleDisplayLabel,
  TstackFleetOverview,
  TstackSingleRunDial,
} from "../../tstackLoops/TstackLoopsVisuals";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

function segmentColorClass(status: TstackStageSegmentStatus): string {
  switch (status) {
    case "done":
      return "bg-success-foreground";
    case "current":
      return "bg-primary ring-2 ring-primary/30";
    case "retry":
      return "bg-warning";
    case "stopped":
      return "bg-destructive";
    case "skipped":
      return "bg-success-foreground/45";
    case "pending":
      return "bg-foreground/15";
  }
}

function stagePrefixSymbol(status: TstackStageSegmentStatus): string {
  switch (status) {
    case "done":
      return "✓";
    case "current":
      return "●";
    case "retry":
      return "↻";
    case "stopped":
      return "!";
    case "skipped":
      return "·";
    case "pending":
      return "◐";
  }
}

function formatStageRowRightLabel(gt: ReturnType<typeof useGT>, row: TstackLoopStageRow): string {
  if (row.status === "current") return gt`live`;
  if (row.status === "stopped") return gt`paused`;
  if (row.stageId === "key" && row.rulesCount !== null) {
    return row.rulesCount === 0 ? gt`no contract` : gt`${{ count: row.rulesCount }} rules`;
  }
  if (row.stageId === "review" && row.reviewRound !== null) {
    return row.openBlockers !== null && row.openBlockers > 0
      ? gt`R${{ round: row.reviewRound }} · ${{ blockers: row.openBlockers }}`
      : gt`R${{ round: row.reviewRound }}/${{ max: row.maxReviewRounds ?? 3 }}`;
  }
  if ((row.stageId === "pr_ci" || row.stageId === "merge") && row.prNumber !== null) {
    return `#${row.prNumber}`;
  }
  if (row.durationMs !== null) {
    return formatCompactElapsed(row.durationMs);
  }
  if (row.status === "pending") return gt`next`;
  return "";
}

export function ThreadDetailsTstackLoopsPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly compact?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { runs } = useAtomValue(tstackLoopsStatusAtom);
  const threadKey = `${props.environmentId}:${props.threadId}`;
  const [prevThreadKey, setPrevThreadKey] = useState(threadKey);
  const [scopeMode, setScopeMode] = useState<"thread" | "all">("thread");
  const [copiedRunId, setCopiedRunId] = useState<string | null>(null);
  if (prevThreadKey !== threadKey) {
    setPrevThreadKey(threadKey);
    if (scopeMode !== "thread") setScopeMode("thread");
  }

  const match = findTstackLoopForThread(runs, props.environmentId, props.threadId);
  if (!match) return null;

  const { run } = match.scopedRun;
  const elapsedText = formatCompactElapsed(run.elapsedMs);
  const currentStageTitle = middleStageLabel(gt, run.middleStageId);
  const highlightRows = selectHighlightStageRows(run, props.compact ? 2 : 4);
  const copied = copiedRunId === run.runId;

  const openThread = (targetEnvironmentId: EnvironmentId, targetThreadId: ThreadId) => {
    setScopeMode("thread");
    if (targetEnvironmentId === props.environmentId && targetThreadId === props.threadId) {
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(targetEnvironmentId, targetThreadId)),
    });
  };

  const handleCopyResume = () => {
    const command = `fullsend resume ${run.runId}`;
    void copyTextToClipboard(command).then((ok) => {
      if (ok) setCopiedRunId(run.runId);
    });
  };

  return (
    <ThreadDetailsSection
      headingId="thread-details-tstack-loop-heading"
      title={gt`TStack Loop`}
      separated={false}
      data-testid="thread-details-tstack-loop-section"
      actions={
        <div
          className="inline-flex items-center gap-0.5 rounded-md bg-muted/70 p-0.5"
          role="tablist"
          aria-label={gt`TStack loop scope`}
        >
          <button
            type="button"
            role="tab"
            aria-selected={scopeMode === "thread"}
            data-testid="tstack-loop-tab-thread"
            onClick={() => setScopeMode("thread")}
            className={cn(
              "cursor-pointer rounded px-1.5 py-0.5 text-3xs font-semibold transition-colors",
              scopeMode === "thread"
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            <T>This thread</T>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={scopeMode === "all"}
            data-testid="tstack-loop-tab-all"
            onClick={() => setScopeMode("all")}
            className={cn(
              "cursor-pointer rounded px-1.5 py-0.5 text-3xs font-semibold tabular-nums transition-colors",
              scopeMode === "all"
                ? "bg-card text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {gt`All (${{ count: runs.length }})`}
          </button>
        </div>
      }
    >
      <div className="flex flex-col gap-2 px-1">
        {scopeMode === "all" ? (
          <TstackFleetOverview runs={runs} currentRunId={run.runId} onSelectThread={openThread} />
        ) : (
          <>
            <div className="grid grid-cols-[5rem_minmax(0,1fr)] items-center gap-2 rounded-xl bg-muted/45 p-1.5">
              <TstackSingleRunDial run={run} />

              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex flex-wrap items-center gap-1">
                  <span
                    className="truncate text-xs font-semibold"
                    style={{ color: TSTACK_RING_COLORS.middle }}
                    data-testid="tstack-loop-current-stage"
                  >
                    {run.middleStageId === "review" && run.reviewRound > 0
                      ? gt`8. Review (R${{ round: run.reviewRound }})`
                      : currentStageTitle}
                  </span>

                  {run.status === "stopped" ? (
                    <span
                      className="rounded-full border border-destructive/45 bg-destructive/15 px-1.5 py-0.5 text-3xs font-semibold text-destructive"
                      data-testid="tstack-loop-paused-badge"
                    >
                      <T>Paused</T>
                    </span>
                  ) : run.status === "completed" ? (
                    <span
                      className="rounded-full border border-success-foreground/40 bg-success-foreground/15 px-1.5 py-0.5 text-3xs font-semibold text-success-foreground"
                      data-testid="tstack-loop-completed-badge"
                    >
                      <T>Done</T>
                    </span>
                  ) : run.retryCount > 0 ? (
                    <span
                      className="rounded-full border border-warning/45 bg-warning/15 px-1.5 py-0.5 text-3xs font-semibold text-warning tabular-nums"
                      data-testid="tstack-loop-retry-badge"
                    >
                      {`↻${run.retryCount}`}
                    </span>
                  ) : null}
                </div>

                {run.innerStepId !== null ? (
                  <div
                    className="truncate text-2xs font-medium"
                    style={{ color: TSTACK_RING_COLORS.inner }}
                    data-testid="tstack-loop-inner-step"
                  >
                    {gt`● Inner: ${{ step: innerStepLabel(gt, run.innerStepId) }}`}
                  </div>
                ) : null}

                {!match.isOrigin ? (
                  <div className="flex items-center gap-1 text-2xs text-muted-foreground">
                    <span className="truncate">
                      {gt`Role: ${{ role: roleDisplayLabel(gt, match.matchedRole) }}`}
                    </span>
                    {run.originThreadId ? (
                      <button
                        type="button"
                        data-testid="tstack-loop-jump-origin"
                        onClick={() =>
                          openThread(props.environmentId, run.originThreadId as ThreadId)
                        }
                        className="shrink-0 cursor-pointer font-medium text-primary hover:underline"
                      >
                        <T>Main ↗</T>
                      </button>
                    ) : null}
                  </div>
                ) : null}

                <div className="truncate text-2xs text-muted-foreground tabular-nums">
                  {run.splitPartCount !== null
                    ? gt`${{ parts: run.splitPartCount }} parts · ${{ elapsed: elapsedText }}`
                    : elapsedText}
                </div>
              </div>
            </div>

            <div
              className="grid grid-cols-10 gap-1"
              data-testid="tstack-loop-stepper"
              aria-label={gt`Full-send loop progress`}
            >
              {run.stageRows.map((row) => (
                <SharedTooltipTrigger
                  key={row.stageId}
                  side="top"
                  label={middleStageLabel(gt, row.stageId)}
                  render={
                    <span
                      data-stage={row.stageId}
                      data-status={row.status}
                      className={cn("h-1.5 rounded-xs", segmentColorClass(row.status))}
                    />
                  }
                />
              ))}
            </div>

            {run.status === "stopped" && (run.stopQuestion || run.stopReason) ? (
              <div
                className="flex flex-col gap-1.5 rounded-lg border border-destructive/40 bg-destructive/10 p-2 text-2xs"
                data-thread-details-loops-panel
                data-testid="tstack-loop-stop-callout"
              >
                <div className="line-clamp-3 break-words text-foreground">
                  {run.stopQuestion ?? run.stopReason}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate font-mono text-3xs text-muted-foreground">
                    {run.runId}
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyResume}
                    data-testid="tstack-loop-copy-resume"
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border bg-card px-1.5 py-0.5 text-3xs font-medium text-foreground hover:bg-muted"
                  >
                    {copied ? (
                      <>
                        <CheckIcon className="size-3 text-success-foreground" aria-hidden />
                        <T>Copied</T>
                      </>
                    ) : (
                      <>
                        <CopyIcon className="size-3" aria-hidden />
                        <T>Copy resume</T>
                      </>
                    )}
                  </button>
                </div>
              </div>
            ) : null}

            {!props.compact ? (
              <div
                className="flex flex-col gap-0.5"
                data-thread-details-loops-panel
                data-testid="tstack-loop-stage-rows"
              >
                {highlightRows.map((row) => {
                  const rowThreadId = row.threadId as ThreadId | null;
                  const jumpsToOtherThread = rowThreadId !== null && rowThreadId !== props.threadId;
                  const opensUrl = !jumpsToOtherThread && row.url !== null;
                  const interactive = jumpsToOtherThread || opensUrl;
                  const rightLabel = formatStageRowRightLabel(gt, row);
                  const prefix = stagePrefixSymbol(row.status);
                  const labelText = `${prefix} ${middleStageLabel(gt, row.stageId)}`;

                  return (
                    <button
                      key={row.stageId}
                      type="button"
                      disabled={!interactive}
                      data-testid="tstack-loop-stage-row"
                      data-stage={row.stageId}
                      onClick={() => {
                        if (jumpsToOtherThread && rowThreadId) {
                          openThread(props.environmentId, rowThreadId);
                        } else if (row.url) {
                          openExternalLoopUrl(row.url);
                        }
                      }}
                      className={cn(
                        "flex min-w-0 items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-2xs transition-colors",
                        interactive ? "cursor-pointer hover:bg-muted/65" : "cursor-default",
                        row.status === "current"
                          ? "font-semibold text-foreground"
                          : "text-muted-foreground",
                      )}
                    >
                      <span className="truncate">{labelText}</span>
                      <span className="inline-flex shrink-0 items-center gap-0.5 tabular-nums">
                        <span>{rightLabel}</span>
                        {jumpsToOtherThread ? (
                          <span aria-hidden className="text-primary">
                            ↗
                          </span>
                        ) : opensUrl ? (
                          <ExternalLinkIcon aria-hidden className="size-3 opacity-70" />
                        ) : null}
                      </span>
                    </button>
                  );
                })}

                {run.outerLoop.rulePrUrls.map((url, idx) => (
                  <button
                    key={url}
                    type="button"
                    data-testid="tstack-loop-outer-pr-row"
                    onClick={() => openExternalLoopUrl(url)}
                    className="flex min-w-0 cursor-pointer items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-2xs font-medium transition-colors hover:bg-muted/65"
                    style={{ color: TSTACK_RING_COLORS.outer }}
                  >
                    <span className="truncate">{gt`● Outer Rule PR #${{ index: idx + 1 }}`}</span>
                    <ExternalLinkIcon aria-hidden className="size-3 shrink-0" />
                  </button>
                ))}
              </div>
            ) : null}
          </>
        )}
      </div>
    </ThreadDetailsSection>
  );
}
