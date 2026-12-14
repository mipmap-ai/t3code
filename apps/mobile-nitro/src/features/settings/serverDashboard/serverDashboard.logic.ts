// apps/mobile's server-dashboard.logic.ts; keep the two in step.
import type { HostResourcesSnapshot, UltraHostResourceSample } from "@t3tools/contracts";

export const SERVER_DASHBOARD_RANGES = [
  { key: "15m", windowMs: 15 * 60_000 },
  { key: "1h", windowMs: 60 * 60_000 },
  { key: "6h", windowMs: 6 * 60 * 60_000 },
  { key: "24h", windowMs: 24 * 60 * 60_000 },
] as const;
export type ServerDashboardRange = (typeof SERVER_DASHBOARD_RANGES)[number]["key"];

export function rangeWindowMs(range: ServerDashboardRange): number {
  return SERVER_DASHBOARD_RANGES.find((entry) => entry.key === range)!.windowMs;
}

export type ServerDashboardMetric = "cpu" | "memory" | "swap" | "disk";
export const SERVER_DASHBOARD_METRICS: readonly ServerDashboardMetric[] = [
  "cpu",
  "memory",
  "swap",
  "disk",
];

type Sample = Pick<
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

/** A current snapshot from an older server, which has no history or swap. */
export function sampleFromHostResources(snapshot: HostResourcesSnapshot): Sample {
  const diskTotal = snapshot.diskTotalBytes ?? null;
  const diskFree = snapshot.diskFreeBytes ?? null;
  return {
    sampledAt: snapshot.sampledAt,
    cpuUtilization: snapshot.cpuUtilization,
    memoryUsedBytes: Math.max(0, snapshot.totalMemoryBytes - snapshot.availableMemoryBytes),
    memoryTotalBytes: snapshot.totalMemoryBytes,
    swapUsedBytes: null,
    swapTotalBytes: null,
    diskUsedBytes:
      diskTotal === null || diskFree === null ? null : Math.max(0, diskTotal - diskFree),
    diskTotalBytes: diskTotal,
  };
}

/** The share of capacity in use, 0..1, or null where the host does not report it. */
export function metricFraction(sample: Sample, metric: ServerDashboardMetric): number | null {
  const ratio = (used: number | null, total: number | null) =>
    used === null || total === null || total <= 0 ? null : clamp01(used / total);
  switch (metric) {
    case "cpu":
      return sample.cpuUtilization === null ? null : clamp01(sample.cpuUtilization);
    case "memory":
      return ratio(sample.memoryUsedBytes, sample.memoryTotalBytes);
    case "swap":
      return ratio(sample.swapUsedBytes, sample.swapTotalBytes);
    case "disk":
      return ratio(sample.diskUsedBytes, sample.diskTotalBytes);
  }
}

export interface ChartSeries {
  /** One value per bar, 0..1. Null where no sample landed: a gap, never zero. */
  readonly bars: readonly (number | null)[];
  readonly latest: number | null;
  readonly low: number | null;
  readonly high: number | null;
  /** When the earliest sample in the window was taken; later than the window start after a restart. */
  readonly since: number | null;
}

/** Buckets the window's samples into `barCount` equal time slots, keeping each slot's peak. */
export function chartSeries(input: {
  readonly samples: readonly Sample[];
  readonly metric: ServerDashboardMetric;
  readonly barCount: number;
  readonly windowMs: number;
  readonly end: number;
}): ChartSeries {
  const start = input.end - input.windowMs;
  const bars: (number | null)[] = Array.from({ length: Math.max(0, input.barCount) }, () => null);
  let latest: { at: number; value: number } | null = null;
  let low: number | null = null;
  let high: number | null = null;
  let since: number | null = null;
  for (const sample of input.samples) {
    if (sample.sampledAt < start || sample.sampledAt > input.end) continue;
    const value = metricFraction(sample, input.metric);
    if (value === null) continue;
    const slot = Math.min(
      bars.length - 1,
      Math.floor(((sample.sampledAt - start) / Math.max(1, input.windowMs)) * bars.length),
    );
    if (slot >= 0) bars[slot] = Math.max(bars[slot] ?? 0, value);
    if (latest === null || sample.sampledAt >= latest.at) latest = { at: sample.sampledAt, value };
    low = low === null ? value : Math.min(low, value);
    high = high === null ? value : Math.max(high, value);
    since = since === null ? sample.sampledAt : Math.min(since, sample.sampledAt);
  }
  return { bars, latest: latest?.value ?? null, low, high, since };
}

export function formatPercent(fraction: number | null): string | null {
  return fraction === null ? null : `${Math.round(fraction * 100)}%`;
}

/** Compact duration such as `3d 4h`, `2h 5m`, or `45s`; units stay as symbols in every language. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

export function shortRevision(revision: string | null): string | null {
  return revision === null ? null : revision.slice(0, 7);
}

const REDACTIONS: readonly (readonly [RegExp, string])[] = [
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [
    /("?[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key|authorization|cookie|credential)[A-Za-z0-9_-]*"?\s*[:=]\s*"?)[^\s"',;&}]+/gi,
    "$1[redacted]",
  ],
  [/\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abprs])[-_][A-Za-z0-9_-]{10,}/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[redacted]"],
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:"]+(?::[^\s/@"]*)?@/gi, "$1[redacted]@"],
  [/(\/Users|\/home)\/[^/\s"]+/g, "~"],
];

/**
 * The server already sanitizes the export. This second pass keeps a phone from sharing a
 * credential an older or misbehaving server let through.
 */
export function redactDiagnostics(text: string): string {
  let result = text;
  for (const [pattern, replacement] of REDACTIONS) result = result.replace(pattern, replacement);
  return result;
}

export function diagnosticsFileName(generatedAt: number): string {
  return `ultra-diagnostics-${new Date(generatedAt).toISOString().slice(0, 10)}.json`;
}

function clamp01(value: number) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}
