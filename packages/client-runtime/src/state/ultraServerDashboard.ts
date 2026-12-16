import {
  type HostPressureLevel,
  type HostResourcesSnapshot,
  type UltraDashboardSnapshot,
  type UltraHostResourceHistory,
  type UltraHostResourceSample,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { chooseLoadBalancedEnvironment } from "../load-balancing.ts";
import { request, type EnvironmentRpcInput } from "../rpc/client.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "./runtime.ts";

export const ULTRA_LIVE_MS = 30_000;
const ULTRA_STALE_MS = 5 * 60_000;

export function createUltraServerDashboardAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
) {
  return {
    snapshot: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:ultra:dashboard-snapshot",
      idleTtlMs: 0,
      staleTimeMs: 10_000,
      refreshIntervalMs: 10_000,
      execute: (input: EnvironmentRpcInput<typeof WS_METHODS.ultraDashboardGetSnapshot>) =>
        request(WS_METHODS.ultraDashboardGetSnapshot, input).pipe(Effect.timeout("5 seconds")),
    }),
    resourceHistory: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:ultra:resource-history",
      tag: WS_METHODS.ultraDashboardGetResourceHistory,
      idleTtlMs: 0,
      staleTimeMs: 60_000,
      refreshIntervalMs: 60_000,
      execute: (input, _emit, previous) => {
        const last =
          previous._tag === "Some" ? previous.value.samples.at(-1)?.sampledAt : undefined;
        if (last === undefined || previous._tag === "None") {
          return request(WS_METHODS.ultraDashboardGetResourceHistory, input);
        }
        const base = previous.value;
        return request(WS_METHODS.ultraDashboardGetResourceHistory, {
          ...input,
          sinceSampledAt: last,
        }).pipe(Effect.map((next) => mergeUltraHostHistory(base, next, input.windowMs)));
      },
    }),
    exportDiagnostics: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:ultra:export-diagnostics",
      tag: WS_METHODS.ultraDashboardExportDiagnostics,
      idleTtlMs: 0,
    }),
    enrollments: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:ultra:management-enrollments",
      tag: WS_METHODS.ultraManagementListEnrollments,
      staleTimeMs: 10_000,
    }),
    scheduleRestart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ultra:schedule-restart",
      tag: WS_METHODS.ultraDashboardScheduleRestart,
    }),
    cancelRestart: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ultra:cancel-restart",
      tag: WS_METHODS.ultraDashboardCancelRestart,
    }),
    enroll: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ultra:management-enroll",
      tag: WS_METHODS.ultraManagementEnroll,
    }),
    revokeEnrollment: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:ultra:management-revoke",
      tag: WS_METHODS.ultraManagementRevokeEnrollment,
    }),
  };
}

/** Appends an incremental reply and drops samples that left the window. */
export function mergeUltraHostHistory(
  previous: UltraHostResourceHistory,
  next: UltraHostResourceHistory,
  windowMs: number,
): UltraHostResourceHistory {
  if (!next.incremental) return next;
  const from = next.readAt - windowMs;
  const last = previous.samples.at(-1)?.sampledAt ?? -Infinity;
  const samples = [
    ...previous.samples.filter((sample) => sample.sampledAt >= from),
    ...next.samples.filter((sample) => sample.sampledAt > last),
  ];
  return { ...next, samples, incremental: false };
}

/** Indices where a new line segment starts because samples are missing (sleep, restart). */
export function ultraHistorySegmentStarts(
  samples: ReadonlyArray<Pick<UltraHostResourceSample, "sampledAt">>,
  sampleIntervalMs: number,
): Array<number> {
  const starts: Array<number> = [];
  for (let index = 1; index < samples.length; index++) {
    if (samples[index]!.sampledAt - samples[index - 1]!.sampledAt > 2.5 * sampleIntervalMs) {
      starts.push(index);
    }
  }
  return starts;
}

export type UltraFreshnessState = "live" | "stale" | "offline" | "unknown";

/** Uses the client's receipt time, so clock skew between machines does not matter. */
export function ultraFreshness(input: {
  readonly receivedAt: number | null;
  readonly now: number;
  readonly connected: boolean;
}): { readonly state: UltraFreshnessState; readonly ageMs: number | null } {
  if (input.receivedAt === null)
    return { state: input.connected ? "unknown" : "offline", ageMs: null };
  const ageMs = Math.max(0, input.now - input.receivedAt);
  if (!input.connected) return { state: ageMs > ULTRA_STALE_MS ? "offline" : "stale", ageMs };
  return { state: ageMs <= ULTRA_LIVE_MS ? "live" : "stale", ageMs };
}

export type UltraHealthReason =
  | "offline"
  | "stale"
  | "backend-unresponsive"
  | "event-loop-slow"
  | "memory-pressure"
  | "cpu-pressure"
  | "io-pressure"
  | "disk-pressure"
  | "autopilot-critical";

const levelRank: Record<HostPressureLevel, number> = { none: 0, elevated: 1, severe: 2 };

function worstPressure(snapshot: Pick<UltraDashboardSnapshot, "pressure">): HostPressureLevel {
  const { memory, cpu, io, disk } = snapshot.pressure;
  return [memory, cpu, io, disk].reduce<HostPressureLevel>(
    (worst, level) => (levelRank[level] > levelRank[worst] ? level : worst),
    "none",
  );
}

/** Reasons are keys for clients to translate; values are never invented for missing data. */
export function ultraHealthSummary(
  snapshot: UltraDashboardSnapshot | null,
  freshness: { readonly state: UltraFreshnessState },
): {
  readonly level: "ok" | "degraded" | "down" | "unknown";
  readonly reasons: Array<UltraHealthReason>;
} {
  const backend = snapshot?.management.lastReport?.backend.state;
  if (freshness.state === "offline") {
    return {
      level: "down",
      reasons: backend === "unresponsive" ? ["backend-unresponsive"] : ["offline"],
    };
  }
  if (snapshot === null) return { level: "unknown", reasons: [] };
  const reasons: Array<UltraHealthReason> = [];
  if (freshness.state === "stale") reasons.push("stale");
  if (backend === "unresponsive") reasons.push("backend-unresponsive");
  if ((snapshot.server.eventLoopLagMs ?? 0) >= 500) reasons.push("event-loop-slow");
  const pressure = snapshot.pressure;
  if (pressure.memory === "severe") reasons.push("memory-pressure");
  if (pressure.cpu === "severe") reasons.push("cpu-pressure");
  if (pressure.io === "severe") reasons.push("io-pressure");
  if (pressure.disk === "severe") reasons.push("disk-pressure");
  if (snapshot.autopilot?.critical === true) reasons.push("autopilot-critical");
  return { level: reasons.length === 0 ? "ok" : "degraded", reasons };
}

export type UltraAutoIneligibleReason =
  | "offline"
  | "stale"
  /** Kept for older clients; autopilot mode never takes a host out of routing. */
  | "autopilot-off"
  | "overloaded"
  | "unsupported";

// Mirrors the sample window in `chooseLoadBalancedEnvironment`; only the reason label uses it.
const ROUTING_SAMPLE_MAX_AGE_MS = 15_000;
const ROUTING_SAMPLE_MAX_FUTURE_MS = 5_000;

export interface UltraFleetRow {
  readonly environmentId: string;
  readonly label: string;
  readonly connected: boolean;
  readonly freshness: { readonly state: UltraFreshnessState; readonly ageMs: number | null };
  readonly pressureLevel: HostPressureLevel | null;
  readonly autoEligible: boolean;
  readonly autoIneligibleReason: UltraAutoIneligibleReason | null;
  readonly running: number | null;
  readonly parked: number | null;
  readonly uptimeMs: number | null;
  readonly version: string | null;
  readonly supervised: boolean | null;
}

/**
 * One row of the fleet overview. `resources` is the fallback for servers without the dashboard
 * RPC; eligibility reuses the load balancer's own rule so both always agree.
 */
export function ultraFleetRow(input: {
  readonly environmentId: string;
  readonly label: string;
  readonly connected: boolean;
  readonly snapshot: UltraDashboardSnapshot | null;
  readonly resources: HostResourcesSnapshot | null;
  readonly receivedAt: number | null;
  readonly now: number;
}): UltraFleetRow {
  const { snapshot } = input;
  const resources = snapshot?.resources ?? input.resources;
  const freshness = ultraFreshness(input);
  const eligible =
    resources === null
      ? null
      : chooseLoadBalancedEnvironment(
          [
            {
              environmentId: input.environmentId,
              resources,
              ...(input.receivedAt === null ? {} : { receivedAt: input.receivedAt }),
            },
          ],
          input.now,
        ) !== null;
  const sampledAt = input.receivedAt ?? resources?.sampledAt ?? 0;
  const sampleStale =
    input.now - sampledAt > ROUTING_SAMPLE_MAX_AGE_MS ||
    sampledAt > input.now + ROUTING_SAMPLE_MAX_FUTURE_MS;
  const reason: UltraAutoIneligibleReason | null = !input.connected
    ? "offline"
    : resources === null
      ? "unsupported"
      : eligible === true
        ? null
        : sampleStale
          ? "stale"
          : "overloaded";
  return {
    environmentId: input.environmentId,
    label: input.label,
    connected: input.connected,
    freshness,
    pressureLevel: snapshot === null ? null : worstPressure(snapshot),
    autoEligible: reason === null,
    autoIneligibleReason: reason,
    running: resources?.autopilot?.running ?? null,
    parked: resources?.autopilot?.parked ?? null,
    uptimeMs: snapshot === null ? null : Math.max(0, snapshot.readAt - snapshot.server.startedAt),
    version: snapshot?.server.version ?? null,
    supervised: snapshot?.management.supervised ?? null,
  };
}

export {
  activeCauses,
  historyTrace,
  nearestReading,
  sampleValue,
  sparklineSegments,
  summarizeSeries,
  type HistoryMetric,
} from "./ultraServerHistory.ts";
