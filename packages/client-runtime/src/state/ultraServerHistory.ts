import {
  diskWarningBytes,
  HOST_PRESSURE_KINDS,
  type HostPressure,
} from "@t3tools/contracts/resourceTelemetry";
import type { UltraHostResourceSample } from "@t3tools/contracts/ultraServerDashboard";

type Reading = Pick<
  UltraHostResourceSample,
  | "sampledAt"
  | "cpuUtilization"
  | "memoryUsedBytes"
  | "memoryTotalBytes"
  | "swapUsedBytes"
  | "swapTotalBytes"
  | "diskUsedBytes"
  | "diskTotalBytes"
>;

export function activeCauses(pressure: HostPressure) {
  return HOST_PRESSURE_KINDS.filter((kind) => pressure[kind] !== "none").sort(
    (a, b) => Number(pressure[b] === "severe") - Number(pressure[a] === "severe"),
  );
}

export type HistoryMetric = "cpu" | "memory" | "swap" | "diskFree";

export function nearestReading(samples: ReadonlyArray<Reading>, at: number) {
  let low = 0;
  let high = samples.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (samples[mid]!.sampledAt < at) low = mid + 1;
    else high = mid;
  }
  const before = samples[low - 1];
  const after = samples[low];
  if (!before || !after) return before ?? after;
  return at - before.sampledAt <= after.sampledAt - at ? before : after;
}

export function sampleValue(sample: Reading, metric: HistoryMetric): number | null {
  switch (metric) {
    case "cpu":
      return sample.cpuUtilization === null ? null : sample.cpuUtilization * 100;
    case "memory":
      return sample.memoryTotalBytes > 0
        ? (sample.memoryUsedBytes / sample.memoryTotalBytes) * 100
        : null;
    case "swap":
      return sample.swapUsedBytes;
    case "diskFree":
      return sample.diskTotalBytes === null || sample.diskUsedBytes === null
        ? null
        : Math.max(0, sample.diskTotalBytes - sample.diskUsedBytes);
  }
}

interface SeriesSummary {
  readonly latest: number;
  readonly low: number;
  readonly high: number;
}

export function summarizeSeries(
  samples: ReadonlyArray<Reading>,
  metric: HistoryMetric,
): SeriesSummary | null {
  let latest: number | null = null;
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  for (const sample of samples) {
    const value = sampleValue(sample, metric);
    if (value === null || !Number.isFinite(value)) continue;
    latest = value;
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  return latest === null ? null : { latest, low, high };
}

/**
 * Polyline segments across the requested window. Missing values and sampling gaps (sleep,
 * restart) split the line, and history that starts late starts late: nothing is padded.
 */
export function sparklineSegments(input: {
  readonly samples: ReadonlyArray<Reading>;
  readonly metric: HistoryMetric;
  readonly sampleIntervalMs: number;
  readonly windowEnd: number;
  readonly windowMs: number;
  readonly width: number;
  readonly height: number;
  readonly fixedMax?: number;
}): ReadonlyArray<string> {
  const summary = summarizeSeries(input.samples, input.metric);
  if (summary === null) return [];
  const windowStart = input.windowEnd - input.windowMs;
  const bottom = input.fixedMax === undefined ? summary.low : 0;
  const top = input.fixedMax ?? summary.high;
  const range = top - bottom > 0 ? top - bottom : 1;
  const gapMs = 2.5 * Math.max(1, input.sampleIntervalMs);
  const segments: string[] = [];
  let current: string[] = [];
  let previousAt: number | null = null;
  const flush = () => {
    if (current.length > 0) segments.push(current.join(" "));
    current = [];
  };
  for (const sample of input.samples) {
    if (sample.sampledAt < windowStart) continue;
    if (previousAt !== null && sample.sampledAt - previousAt > gapMs) flush();
    previousAt = sample.sampledAt;
    const value = sampleValue(sample, input.metric);
    if (value === null || !Number.isFinite(value)) {
      flush();
      continue;
    }
    const x = ((sample.sampledAt - windowStart) / input.windowMs) * input.width;
    const y = input.height - ((value - bottom) / range) * input.height;
    current.push(`${roundTenth(Math.min(Math.max(x, 0), input.width))},${roundTenth(y)}`);
  }
  flush();
  return segments;
}

function roundTenth(value: number) {
  return Math.round(value * 10) / 10;
}

export function historyTrace(
  samples: readonly Reading[],
  metric: HistoryMetric,
  sampleIntervalMs: number,
  windowEnd: number,
  windowMs: number,
) {
  const summary = summarizeSeries(samples, metric);
  if (!summary) return { summary };
  const total = samples.at(-1)?.diskTotalBytes;
  const warning =
    metric === "diskFree" && total && samples.every((s) => s.diskTotalBytes === total)
      ? diskWarningBytes(total)
      : null;
  const max =
    metric === "cpu" || metric === "memory" ? 100 : Math.max(1, summary.high, warning ?? 0) * 1.08;
  const segments = sparklineSegments({
    samples,
    metric,
    sampleIntervalMs,
    windowEnd,
    windowMs,
    width: 300,
    height: 68,
    fixedMax: max,
  });
  return { summary, max, warning, segments };
}
