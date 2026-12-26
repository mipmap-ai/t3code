import type { UltraHostResourceHistory } from "@t3tools/contracts/ultraServerDashboard";
import { T, useGT } from "gt-react";
import { useState, type ReactNode } from "react";

import { formatBytes, formatFixed } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";

import {
  nearestReading,
  sampleValue,
  historyTrace,
  type HistoryMetric,
} from "@t3tools/client-runtime/state/ultra-server-dashboard";

const CHART_HEIGHT = 68;

interface ChartSpec {
  readonly metric: HistoryMetric;
  readonly colorClass: string;

  readonly format: (value: number) => string;
}

export const formatPercent = (value: number) => `${formatFixed(value, 0)}%`;

const CHARTS: ReadonlyArray<ChartSpec> = [
  { metric: "cpu", colorClass: "text-info", format: formatPercent },
  { metric: "memory", colorClass: "text-success", format: formatPercent },
  { metric: "swap", colorClass: "text-warning", format: formatBytes },
  { metric: "diskFree", colorClass: "text-primary", format: formatBytes },
];

export function useMetricTitle() {
  const gt = useGT();
  return (metric: HistoryMetric) => {
    switch (metric) {
      case "cpu":
        return gt`CPU usage`;
      case "memory":
        return gt`Memory used`;
      case "swap":
        return gt`Swap used`;
      case "diskFree":
        return gt`Disk free`;
    }
  };
}

export function MetricTile({
  title,
  value,
  footer,
  muted = false,
  children,
}: {
  readonly title: string;
  readonly value: ReactNode;
  readonly footer?: ReactNode;
  readonly muted?: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <div className={cn("min-w-0 rounded-lg border border-border/60 p-3", muted && "opacity-60")}>
      <p className="truncate text-xs text-muted-foreground">{title}</p>
      <p className="mt-1 text-xl font-medium tracking-tight tabular-nums">{value}</p>
      {children}
      {footer ? (
        <div className="mt-1 flex justify-between gap-2 text-2xs text-muted-foreground tabular-nums">
          {footer}
        </div>
      ) : null}
    </div>
  );
}

export function UnknownValue() {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      // oxlint-disable-next-line t3code/no-em-dash-copy -- placeholder glyph for an unreported value, not prose
      render={<span className="text-muted-foreground">—</span>}
      label={gt`Not reported by this server`}
    />
  );
}

function clockLabel(at: number) {
  return new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export function ServerHistoryCharts({
  history,
  windowMs,
  muted,
}: {
  readonly history: UltraHostResourceHistory;
  readonly windowMs: number;
  readonly muted: boolean;
}) {
  const gt = useGT();
  const title = useMetricTitle();
  const [picked, setPicked] = useState<number | null>(null);
  const start = history.readAt - windowMs;
  const samples = history.samples.filter(
    (s) => s.sampledAt >= start && s.sampledAt <= history.readAt,
  );
  const charts = CHARTS.map((spec) => ({
    spec,
    ...historyTrace(samples, spec.metric, history.sampleIntervalMs, history.readAt, windowMs),
  }));
  const index = samples.findIndex((s) => s.sampledAt === picked);
  const selected = samples[index < 0 ? samples.length - 1 : index];
  const time = selected ? clockLabel(selected.sampledAt) : null;
  return (
    <div className={cn("space-y-2 px-3 py-3 sm:px-4", muted && "opacity-60")}>
      {selected && (
        <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <T>Tap or drag to compare readings</T>
          <button
            type="button"
            className="shrink-0 tabular-nums hover:underline"
            onClick={() => setPicked(null)}
          >
            {index < 0 ? (
              time
            ) : (
              <>
                {time} · {gt`Latest`}
              </>
            )}
          </button>
        </div>
      )}
      {charts.map(({ spec, summary, max, warning, segments }) => {
        const label = title(spec.metric);
        if (!summary || !selected)
          return <MetricTile key={spec.metric} title={label} value={<UnknownValue />} />;
        const value = sampleValue(selected, spec.metric);
        const x = ((selected.sampledAt - start) / windowMs) * 100;
        const y = (v: number) => CHART_HEIGHT * (1 - v / max);
        const inspect = (element: HTMLElement, clientX: number) => {
          const rect = element.getBoundingClientRect();
          const at = start + ((clientX - rect.left) / rect.width) * windowMs;
          const nearest = nearestReading(samples, at);
          setPicked(nearest?.sampledAt ?? null);
        };
        return (
          <div
            key={spec.metric}
            className="grid grid-cols-[minmax(6rem,26%)_1fr] items-center gap-3 rounded-lg border border-border/60 p-3 tabular-nums"
          >
            <div className="min-w-0">
              <p className="text-xs font-medium">{label}</p>
              <p className="my-1 text-base font-medium tracking-tight sm:text-xl">
                {value === null ? <UnknownValue /> : spec.format(value)}
              </p>
              <div className="flex flex-wrap gap-x-2 text-2xs text-muted-foreground">
                <span>{gt`Low ${{ value: spec.format(summary.low) }}`}</span>
                <span>{gt`High ${{ value: spec.format(summary.high) }}`}</span>
              </div>
            </div>
            <div className="min-w-0">
              <div
                role="slider"
                tabIndex={0}
                aria-label={label}
                aria-valuemin={0}
                aria-valuemax={samples.length - 1}
                aria-valuenow={index < 0 ? samples.length - 1 : index}
                aria-valuetext={
                  time +
                  " · " +
                  (value === null ? gt`Not reported by this server` : spec.format(value))
                }
                className={cn(
                  "relative cursor-crosshair touch-pan-y rounded-sm focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring",
                  spec.colorClass,
                )}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  inspect(e.currentTarget, e.clientX);
                }}
                onPointerMove={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId))
                    inspect(e.currentTarget, e.clientX);
                }}
                onKeyDown={(e) => {
                  const i = index < 0 ? samples.length - 1 : index;
                  if (e.key === "Escape" || e.key === "End") setPicked(null);
                  else if (e.key === "Home") setPicked(samples[0]?.sampledAt ?? null);
                  else if (e.key === "ArrowLeft" || e.key === "ArrowRight")
                    setPicked(
                      samples[Math.max(0, i + (e.key === "ArrowLeft" ? -1 : 1))]?.sampledAt ?? null,
                    );
                  else return;
                  e.preventDefault();
                }}
              >
                <svg
                  viewBox="0 0 300 68"
                  preserveAspectRatio="none"
                  aria-hidden
                  className="block h-[68px] w-full overflow-visible"
                >
                  <path d="M0 0H300M0 34H300M0 68H300" className="stroke-border/60" />
                  {segments.map((points) => {
                    const first = points.split(",")[0];
                    const last = points.slice(points.lastIndexOf(" ") + 1).split(",")[0];
                    return (
                      <g key={points}>
                        <polygon
                          points={first + ",68 " + points + " " + last + ",68"}
                          fill="currentColor"
                          opacity={0.09}
                        />
                        <polyline
                          points={points.includes(" ") ? points : points + " " + points}
                          fill="none"
                          stroke="currentColor"
                          strokeWidth={1.6}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          vectorEffect="non-scaling-stroke"
                        />
                      </g>
                    );
                  })}
                  {warning !== null && (
                    <line
                      x2="300"
                      y1={y(warning)}
                      y2={y(warning)}
                      className="stroke-warning"
                      strokeDasharray="4 4"
                    />
                  )}
                </svg>
                <div className="absolute inset-y-0 w-px bg-foreground/40" style={{ left: x + "%" }}>
                  {value !== null && (
                    <span
                      className="absolute size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-current"
                      style={{ top: y(value) }}
                    />
                  )}
                </div>
              </div>
              <div className="mt-1 flex justify-between text-2xs text-muted-foreground">
                <span>{clockLabel(start)}</span>
                <span className="hidden sm:inline">{clockLabel(start + windowMs / 2)}</span>
                <span>{clockLabel(history.readAt)}</span>
              </div>
              {warning !== null && (
                <p className="mt-1 text-2xs text-muted-foreground">
                  <span className="mr-1 inline-block w-4 border-t border-dashed border-warning align-middle" />
                  {gt`Low disk space`} · {formatBytes(warning)}
                </p>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
