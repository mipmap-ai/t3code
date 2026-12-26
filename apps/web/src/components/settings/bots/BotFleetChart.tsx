import type { BotFleetTimeline } from "@t3tools/client-runtime/bot-fleet-health";
import type { BotFleetWindow } from "@t3tools/contracts/botFleet";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { useId, useState, type ReactNode } from "react";

import { cn } from "../../../lib/utils";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import {
  axisLabelVisible,
  bucketLabels,
  chartTick,
  FLEET_WINDOW_LABELS,
  FLEET_WINDOWS,
  problemRuns,
  runsIn,
  type RunSummary,
} from "./botsFleet.logic";

const W = 330;
const H = 140;
const LEFT = 28;
const RIGHT = W - 10;
const TOP = 10;
const BOTTOM = H - 22;

/** Picks the Fleet's run window; Fleet, Manage and Overview all describe this one span. */
export function BotFleetWindowSelect({
  value,
  onChange,
}: {
  readonly value: BotFleetWindow;
  readonly onChange: (window: BotFleetWindow) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      <SelectTrigger size="xs" className="w-auto min-w-0" aria-label={gt`Run window`}>
        <SelectValue>{messages(FLEET_WINDOW_LABELS[value])}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {FLEET_WINDOWS.map((window) => (
          <SelectItem key={window} value={window} label={messages(FLEET_WINDOW_LABELS[window])}>
            {messages(FLEET_WINDOW_LABELS[window])}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

/**
 * Runs and problem runs per bucket as flat, square-cornered lines. Every bucket is a button so
 * keyboard and pointer users read the same values; nothing animates.
 */
export function BotFleetChart({
  summary,
  timeline,
  loading,
  empty,
}: {
  readonly summary: RunSummary;
  readonly timeline: BotFleetTimeline | null;
  readonly loading: boolean;
  /** Why there is nothing to plot, shown in the reserved space. */
  readonly empty: ReactNode;
}) {
  const gt = useGT();
  const locale = useLocale();
  const legendId = useId();
  const [selected, setSelected] = useState<number | null>(null);
  const count = timeline?.bucketStarts.length ?? 0;

  if (timeline === null || count === 0) {
    return (
      <div
        className={cn(
          "mt-2 flex aspect-[330/140] w-full items-center justify-center rounded-lg border border-dashed border-border/70 px-6 text-center text-xs text-muted-foreground",
          loading && "bg-muted/30",
        )}
        {...(loading ? { role: "status", "aria-live": "polite" } : {})}
      >
        {loading ? <T>Loading run activity…</T> : empty}
      </div>
    );
  }

  const labels = bucketLabels(timeline, locale);
  const runs = summary.buckets.map(runsIn);
  const problems = summary.buckets.map(problemRuns);
  const tick = chartTick(Math.max(0, ...runs));
  const dx = count > 1 ? (RIGHT - LEFT) / (count - 1) : 0;
  const x = (index: number) => (count > 1 ? LEFT + index * dx : (LEFT + RIGHT) / 2);
  const y = (value: number) => BOTTOM - ((BOTTOM - TOP) * value) / (4 * tick);
  const path = (values: readonly number[]) =>
    values.map((value, index) => `${index === 0 ? "M" : "L"}${x(index)} ${y(value)}`).join("");
  const markers = count <= 12;
  const pick = selected !== null && selected < count ? selected : null;

  return (
    <div className="mt-2">
      <div className="relative">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="block h-auto w-full overflow-visible text-3xs text-muted-foreground"
          aria-hidden
        >
          {[0, 1, 2, 3, 4].map((step) => (
            <g key={step}>
              <path
                d={`M${LEFT} ${y(step * tick)}H${RIGHT}`}
                stroke="var(--border)"
                strokeOpacity={step === 0 ? 1 : 0.6}
              />
              <text
                x={LEFT - 6}
                y={y(step * tick) + 3}
                textAnchor="end"
                fill="currentColor"
                className="tabular-nums"
              >
                {(step * tick).toLocaleString(locale)}
              </text>
            </g>
          ))}
          {labels.map((label, index) =>
            axisLabelVisible(index, count) ? (
              <text
                key={timeline.bucketStarts[index]}
                x={x(index)}
                y={H - 6}
                textAnchor="middle"
                fill="currentColor"
              >
                {label.short}
              </text>
            ) : null,
          )}
          {pick !== null ? (
            <path
              d={`M${x(pick)} ${TOP}V${BOTTOM}`}
              stroke="var(--muted-foreground)"
              strokeDasharray="2 3"
            />
          ) : null}
          <path
            d={path(runs)}
            fill="none"
            stroke="var(--primary)"
            strokeWidth={2}
            strokeLinecap="butt"
            strokeLinejoin="miter"
          />
          <path
            d={path(problems)}
            fill="none"
            stroke="var(--destructive)"
            strokeWidth={1.5}
            strokeLinecap="butt"
            strokeLinejoin="miter"
          />
          {markers
            ? runs.map((value, index) => (
                <rect
                  key={`r${timeline.bucketStarts[index]}`}
                  x={x(index) - 1.8}
                  y={y(value) - 1.8}
                  width={3.6}
                  height={3.6}
                  fill="var(--primary)"
                />
              ))
            : null}
        </svg>
        <div
          className="absolute inset-x-0 top-0 bottom-[16%]"
          role="group"
          aria-describedby={legendId}
        >
          {labels.map((label, index) => {
            const left = (x(index) / W) * 100;
            const width = count > 1 ? (dx / W) * 100 : 100;
            const description = gt`${{ when: label.long }} · Runs ${{ runs: runs[index] ?? 0 }} · Failed ${{ problems: problems[index] ?? 0 }}`;
            return (
              <button
                key={timeline.bucketStarts[index]}
                type="button"
                aria-label={description}
                aria-pressed={pick === index}
                onClick={() => setSelected(pick === index ? null : index)}
                className="group absolute top-0 bottom-0 -translate-x-1/2 cursor-default rounded-none outline-none focus-visible:bg-ring/10"
                style={{ left: `${left}%`, width: `${width}%` }}
              >
                <span
                  className={cn(
                    "pointer-events-none absolute top-1 z-10 hidden whitespace-nowrap rounded-md border bg-popover px-2 py-1.5 text-left text-xs text-popover-foreground shadow-md group-hover:block group-focus-visible:block",
                    left > 55 ? "right-1/2 me-2" : "left-1/2 ms-2",
                  )}
                >
                  <span className="block font-medium">{label.long}</span>
                  <span className="mt-1 flex items-center gap-1.5 tabular-nums">
                    <span className="size-1.5 bg-primary" aria-hidden />
                    <T>
                      Runs <Var>{runs[index] ?? 0}</Var>
                    </T>
                  </span>
                  <span className="flex items-center gap-1.5 tabular-nums">
                    <span className="size-1.5 bg-destructive" aria-hidden />
                    <T>
                      Failed <Var>{problems[index] ?? 0}</Var>
                    </T>
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <p
        id={legendId}
        className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
      >
        {pick !== null ? (
          <span className="tabular-nums">
            {gt`${{ when: labels[pick]?.long ?? "" }} · Runs ${{ runs: runs[pick] ?? 0 }} · Failed ${{ problems: problems[pick] ?? 0 }}`}
          </span>
        ) : (
          <>
            <span className="flex items-center gap-1.5">
              <span className="h-0.5 w-3 bg-primary" aria-hidden />
              <T>Runs</T>
            </span>
            <span className="flex items-center gap-1.5">
              <span className="h-0.5 w-3 bg-destructive" aria-hidden />
              <T>Failed, timed out or never started</T>
            </span>
          </>
        )}
      </p>
    </div>
  );
}
