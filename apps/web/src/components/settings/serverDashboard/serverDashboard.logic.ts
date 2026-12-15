import {
  worstHostPressureLevel,
  type HostPressure,
  type HostPressureLevel,
  type HostResourcesSnapshot,
  type UltraHostResourceSample,
} from "@t3tools/contracts";
import { chooseLoadBalancedEnvironment } from "@t3tools/client-runtime/load-balancing";
import { ultraFreshness } from "@t3tools/client-runtime/state/ultra-server-dashboard";

/** Same threshold as `ultraHealthSummary`, so every client calls the same server slow. */
const EVENT_LOOP_SLOW_MS = 500;
// The load balancer's sample window; `resolveRoutingEligibility` only names the reason.
const ROUTING_SAMPLE_MAX_AGE_MS = 15_000;
const ROUTING_SAMPLE_MAX_FUTURE_MS = 5_000;

export type Freshness = "live" | "stale" | "none";

/**
 * The shared runtime's freshness. `polling` is false while disconnected or hidden: a kept
 * reading is then stale whatever its age, since nothing is replacing it.
 */
export function readingFreshness(input: {
  readonly receivedAt: number | null;
  readonly now: number;
  readonly polling: boolean;
}): Freshness {
  if (input.receivedAt === null || input.receivedAt <= 0) return "none";
  const { state } = ultraFreshness({
    receivedAt: input.receivedAt,
    now: input.now,
    connected: input.polling,
  });
  return state === "live" ? "live" : "stale";
}

export type ReadingState = "pending" | "failed" | "ready";

export type ServerHealth =
  | "checking"
  | "healthy"
  | "degraded"
  | "unresponsive"
  | "connecting"
  | "offline"
  | "disabled";

/**
 * The connection decides reachability. A connected server whose readings stopped arriving, or
 * whose supervisor reports it unresponsive, is unresponsive rather than healthy. Nothing is
 * healthy before a first reading arrives.
 */
export function resolveServerHealth(input: {
  readonly enabled: boolean;
  readonly phase: string;
  readonly freshness: Freshness;
  readonly reading: ReadingState;
  readonly pressure: HostPressureLevel | null;
  readonly supervisorBackendState: string | null;
  readonly eventLoopLagMs: number | null;
}): ServerHealth {
  if (!input.enabled) return "disabled";
  if (input.supervisorBackendState === "unresponsive") return "unresponsive";
  if (input.phase === "connecting") return "connecting";
  if (input.phase !== "connected") return "offline";
  if (input.reading === "failed" && input.freshness !== "live") return "unresponsive";
  if (input.freshness === "none") return "checking";
  if (input.pressure === "severe" || (input.eventLoopLagMs ?? 0) >= EVENT_LOOP_SLOW_MS) {
    return "degraded";
  }
  return "healthy";
}

export type SupervisorFailureReason =
  | "not-configured"
  | "unauthorized"
  | "forbidden"
  | "conflict"
  | "rate-limited"
  | "starting"
  | "unreachable"
  | "bad-response"
  | "key";

export type RestartRoute =
  | { readonly kind: "supervisor" }
  | { readonly kind: "native" }
  | {
      readonly kind: "blocked";
      readonly reason:
        | "checking"
        | "needs-direct"
        | "needs-enrollment"
        | "no-restarter"
        | "no-permission";
    }
  | { readonly kind: "failed"; readonly reason: SupervisorFailureReason };

/**
 * A supervised host restarts only through its supervisor, healthy or not, so the two never race.
 * The server's own restart is for hosts nothing supervises.
 */
export function resolveRestartRoute(input: {
  /** The host reported a supervisor recently; null until the first snapshot. */
  readonly supervised: boolean | null;
  readonly callerEnrolled: boolean | null;
  readonly hung: boolean;
  readonly reachable: boolean;
  readonly live:
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: SupervisorFailureReason }
    | null;
  readonly nativeAvailable: boolean;
  readonly canRestart: boolean;
}): RestartRoute {
  if (input.live?.ok === true) return { kind: "supervisor" };
  if (input.supervised === true || input.hung) {
    if (!input.reachable) return { kind: "blocked", reason: "needs-direct" };
    if (input.supervised === true && input.callerEnrolled === false && !input.hung) {
      return { kind: "blocked", reason: "needs-enrollment" };
    }
    if (input.live === null) return { kind: "blocked", reason: "checking" };
    if (input.live.reason === "unauthorized" || input.live.reason === "forbidden") {
      return { kind: "blocked", reason: "needs-enrollment" };
    }
    return { kind: "failed", reason: input.live.reason };
  }
  if (!input.nativeAvailable) return { kind: "blocked", reason: "no-restarter" };
  if (!input.canRestart) return { kind: "blocked", reason: "no-permission" };
  return { kind: "native" };
}

export function pressureLevel(
  pressure: HostPressure | null,
  resources: HostResourcesSnapshot | null,
): HostPressureLevel | null {
  if (pressure) return worstHostPressureLevel(pressure);
  if (resources?.autopilot?.critical) return "severe";
  if (resources?.autopilot?.constrained) return "elevated";
  return null;
}

export type RoutingIneligibleReason =
  | "balancing-off"
  | "offline"
  | "no-reading"
  | "stale"
  | "excluded"
  | "critical"
  | "cpu-saturated"
  | "memory-low";

export type RoutingEligibility =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: RoutingIneligibleReason };

/** Asks the real chooser about this machine alone, then names the first rule that excluded it. */
export function resolveRoutingEligibility(input: {
  readonly balancingEnabled: boolean;
  readonly connected: boolean;
  readonly resources: HostResourcesSnapshot | null;
  readonly receivedAt: number | null;
  /** The user keeps Auto balance off this machine. */
  readonly excluded: boolean;
  readonly now: number;
}): RoutingEligibility {
  if (!input.balancingEnabled) return { eligible: false, reason: "balancing-off" };
  if (!input.connected) return { eligible: false, reason: "offline" };
  const { resources } = input;
  if (resources === null || input.receivedAt === null)
    return { eligible: false, reason: "no-reading" };
  if (input.excluded) return { eligible: false, reason: "excluded" };
  const candidate = {
    environmentId: "candidate",
    resources,
    receivedAt: input.receivedAt,
  };
  if (chooseLoadBalancedEnvironment([candidate], input.now) !== null) return { eligible: true };
  if (
    input.now - input.receivedAt > ROUTING_SAMPLE_MAX_AGE_MS ||
    input.receivedAt > input.now + ROUTING_SAMPLE_MAX_FUTURE_MS
  ) {
    return { eligible: false, reason: "stale" };
  }
  if (resources.autopilot?.critical) return { eligible: false, reason: "critical" };
  if (
    resources.totalMemoryBytes > 0 &&
    resources.availableMemoryBytes / resources.totalMemoryBytes <= 0.05
  ) {
    return { eligible: false, reason: "memory-low" };
  }
  return { eligible: false, reason: "cpu-saturated" };
}

export type HistoryMetric = "cpu" | "memory" | "swap" | "diskFree";

function sampleValue(sample: UltraHostResourceSample, metric: HistoryMetric): number | null {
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

export interface SeriesSummary {
  readonly latest: number;
  readonly low: number;
  readonly high: number;
}

export function summarizeSeries(
  samples: ReadonlyArray<UltraHostResourceSample>,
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
  readonly samples: ReadonlyArray<UltraHostResourceSample>;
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

export function durationParts(ms: number): {
  readonly unit: "s" | "m" | "h" | "d";
  readonly value: number;
} {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return { unit: "s", value: seconds };
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return { unit: "m", value: minutes };
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return { unit: "h", value: hours };
  return { unit: "d", value: Math.floor(hours / 24) };
}

/** No machine name: the file is often attached to bug reports. */
export function diagnosticsFileName(generatedAt: number): string {
  return `ultra-diagnostics-${new Date(generatedAt).toISOString().slice(0, 10)}.json`;
}

export type Loadable<T> =
  | { readonly state: "idle" }
  | { readonly state: "pending" }
  | { readonly state: "failed" }
  | {
      readonly state: "ready";
      readonly value: T;
      readonly receivedAt: number;
      readonly refreshFailed: boolean;
    };

/** A new reading replaces the kept one; anything else keeps it, noting a failed refresh. */
export function keepLastReading<T>(
  previous: Loadable<T> | undefined,
  next: Loadable<T>,
): Loadable<T> {
  if (next.state === "ready" || previous?.state !== "ready") return next;
  if (next.state !== "failed" || previous.refreshFailed) return previous;
  return { ...previous, refreshFailed: true };
}

/**
 * Prefers the dashboard snapshot, then the host resources every server publishes. A server
 * whose first snapshot failed is suspect at once, before the fallback has had its own timeout.
 */
export function resolveReading<S extends { readonly resources: HostResourcesSnapshot }>(input: {
  readonly snapshot: Loadable<S>;
  readonly fallback: Loadable<HostResourcesSnapshot>;
}): {
  readonly resources: HostResourcesSnapshot | null;
  readonly receivedAt: number | null;
  readonly state: ReadingState;
  readonly firstLoadFailed: boolean;
} {
  const { snapshot, fallback } = input;
  const ready =
    snapshot.state === "ready"
      ? { ...snapshot, resources: snapshot.value.resources }
      : fallback.state === "ready"
        ? { ...fallback, resources: fallback.value }
        : null;
  if (ready !== null) {
    return {
      resources: ready.resources,
      receivedAt: ready.receivedAt,
      state: ready.refreshFailed ? "failed" : "ready",
      firstLoadFailed: false,
    };
  }
  return {
    resources: null,
    receivedAt: null,
    state: fallback.state === "failed" ? "failed" : "pending",
    firstLoadFailed: snapshot.state === "failed" || fallback.state === "failed",
  };
}

/** Old servers answer the fallback instead; the notice waits until that answer is in. */
export function dashboardUnsupported(input: {
  readonly access: "full" | "restricted";
  readonly snapshot: Loadable<unknown>;
  readonly fallback: Loadable<unknown>;
}): boolean {
  return (
    input.access === "full" && input.snapshot.state === "failed" && input.fallback.state === "ready"
  );
}

/** Refresh this long before the balancer's window closes, so a healthy row doesn't flap. */
const ROUTING_REFRESH_LEAD_MS = 3_000;

/**
 * When a visible, routable row should re-read before its sample ages out of the balancer's
 * window. Null when nothing should be scheduled, including after the deadline has passed, so
 * a failed refresh can't loop.
 */
export function routingRefreshDelay(input: {
  readonly receivedAt: number | null;
  readonly now: number;
  readonly eligible: boolean;
  readonly polling: boolean;
}): number | null {
  if (!input.eligible || !input.polling || input.receivedAt === null) return null;
  const delay = input.receivedAt + ROUTING_SAMPLE_MAX_AGE_MS - ROUTING_REFRESH_LEAD_MS - input.now;
  return delay >= 0 ? delay : null;
}
