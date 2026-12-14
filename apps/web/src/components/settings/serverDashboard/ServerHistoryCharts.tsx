import type { UltraHostResourceHistory } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { formatBytes, formatFixed } from "~/lib/formatBytes";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";

import { sparklineSegments, summarizeSeries, type HistoryMetric } from "./serverDashboard.logic";

const CHART_WIDTH = 300;
const CHART_HEIGHT = 56;

interface ChartSpec {
  readonly metric: HistoryMetric;
  readonly colorClass: string;
  readonly fixedMax?: number;
  readonly format: (value: number) => string;
}

export const formatPercent = (value: number) => `${formatFixed(value, 0)}%`;

const CHARTS: ReadonlyArray<ChartSpec> = [
  { metric: "cpu", colorClass: "text-info", fixedMax: 100, format: formatPercent },
  { metric: "memory", colorClass: "text-success", fixedMax: 100, format: formatPercent },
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

function HistoryChart({
  spec,
  history,
  windowMs,
  muted,
}: {
  readonly spec: ChartSpec;
  readonly history: UltraHostResourceHistory;
  readonly windowMs: number;
  readonly muted: boolean;
}) {
  const gt = useGT();
  const title = useMetricTitle()(spec.metric);
  const windowStart = history.readAt - windowMs;
  const samples = history.samples.filter((sample) => sample.sampledAt >= windowStart);
  const summary = summarizeSeries(samples, spec.metric);
  if (summary === null) {
    return (
      <MetricTile title={title} value={<UnknownValue />} muted={muted}>
        <p className="mt-2 text-2xs text-muted-foreground">
          <T>Not reported by this server</T>
        </p>
      </MetricTile>
    );
  }
  const segments = sparklineSegments({
    samples,
    metric: spec.metric,
    sampleIntervalMs: history.sampleIntervalMs,
    windowEnd: history.readAt,
    windowMs,
    width: CHART_WIDTH,
    height: CHART_HEIGHT,
    ...(spec.fixedMax === undefined ? {} : { fixedMax: spec.fixedMax }),
  });
  return (
    <MetricTile
      title={title}
      value={spec.format(summary.latest)}
      muted={muted}
      footer={
        <>
          <span>{gt`Low ${{ value: spec.format(summary.low) }}`}</span>
          <span>{gt`High ${{ value: spec.format(summary.high) }}`}</span>
        </>
      }
    >
      <svg
        viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
        preserveAspectRatio="none"
        aria-hidden
        className={cn("mt-2 block h-14 w-full overflow-visible", spec.colorClass)}
      >
        {segments.map((segment) => (
          <polyline
            key={segment}
            points={segment}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.6}
            strokeLinejoin="round"
            vectorEffect="non-scaling-stroke"
          />
        ))}
      </svg>
    </MetricTile>
  );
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
  return (
    <div className="grid grid-cols-1 gap-2.5 px-3 py-3 sm:grid-cols-2 sm:px-4">
      {CHARTS.map((spec) => (
        <HistoryChart
          key={spec.metric}
          spec={spec}
          history={history}
          windowMs={windowMs}
          muted={muted}
        />
      ))}
    </div>
  );
}
