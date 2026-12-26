import {
  activeCauses,
  historyTrace,
  nearestReading,
  sparklineSegments,
  summarizeSeries,
} from "@t3tools/client-runtime/state/ultra-server-dashboard";
import {
  CALM_HOST_PRESSURE,
  diskWarningBytes,
  type HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import type { UltraHostResourceSample } from "@t3tools/contracts/ultraServerDashboard";
import { describe, expect, it } from "vite-plus/test";

import {
  pressureLevel,
  dashboardUnsupported,
  keepLastReading,
  readingFreshness,
  resolveReading,
  resolveRestartRoute,
  resolveRoutingEligibility,
  resolveServerHealth,
  routingRefreshDelay,
  type Loadable,
} from "./serverDashboard.logic";

const NOW = 1_000_000;

const resources = (overrides: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot => ({
  sampledAt: NOW,
  cpuUtilization: 0.2,
  cpuCount: 8,
  availableMemoryBytes: 8e9,
  totalMemoryBytes: 16e9,
  ...overrides,
});

const sample = (sampledAt: number, cpuUtilization: number | null): UltraHostResourceSample => ({
  sampledAt,
  cpuUtilization,
  memoryUsedBytes: 4,
  memoryTotalBytes: 8,
  swapUsedBytes: null,
  swapTotalBytes: null,
  diskUsedBytes: 10,
  diskTotalBytes: 30,
  eventLoopLagMs: null,
  autopilotRunning: null,
  autopilotParked: null,
});

describe("resolveRoutingEligibility", () => {
  const base = {
    balancingEnabled: true,
    connected: true,
    resources: resources(),
    receivedAt: NOW,
    excluded: false,
    now: NOW,
  };

  it("agrees with the load balancer and names why a machine is skipped", () => {
    expect(resolveRoutingEligibility(base)).toEqual({ eligible: true });
    expect(resolveRoutingEligibility({ ...base, balancingEnabled: false })).toMatchObject({
      reason: "balancing-off",
    });
    expect(resolveRoutingEligibility({ ...base, excluded: true })).toEqual({
      eligible: false,
      reason: "excluded",
    });
    expect(resolveRoutingEligibility({ ...base, excluded: true, receivedAt: null })).toEqual({
      eligible: false,
      reason: "excluded",
    });
    expect(resolveRoutingEligibility({ ...base, now: NOW + 16_000 })).toMatchObject({
      reason: "stale",
    });
    expect(resolveRoutingEligibility({ ...base, receivedAt: NOW + 6_000 })).toMatchObject({
      reason: "stale",
    });
    expect(
      resolveRoutingEligibility({
        ...base,
        resources: resources({
          autopilot: { running: 4, parked: 2, capacity: 4, constrained: true, critical: true },
        }),
      }),
    ).toMatchObject({ reason: "critical" });
    expect(
      resolveRoutingEligibility({ ...base, resources: resources({ availableMemoryBytes: 1e8 }) }),
    ).toMatchObject({ reason: "memory-low" });
    expect(
      resolveRoutingEligibility({ ...base, resources: resources({ cpuUtilization: 0.99 }) }),
    ).toMatchObject({ reason: "cpu-saturated" });
  });
});

describe("resolveServerHealth", () => {
  const base = {
    enabled: true,
    phase: "connected",
    freshness: "live" as const,
    reading: "ready" as const,
    pressure: null,
    supervisorBackendState: null,
    eventLoopLagMs: null,
  };

  it("never reports a silent server as healthy", () => {
    expect(resolveServerHealth(base)).toBe("healthy");
    expect(resolveServerHealth({ ...base, reading: "failed", freshness: "stale" })).toBe(
      "unresponsive",
    );
    expect(resolveServerHealth({ ...base, reading: "pending", freshness: "none" })).toBe(
      "checking",
    );
    expect(resolveServerHealth({ ...base, reading: "failed", freshness: "none" })).toBe(
      "unresponsive",
    );
    expect(resolveServerHealth({ ...base, eventLoopLagMs: 500 })).toBe("degraded");
    expect(resolveServerHealth({ ...base, supervisorBackendState: "unresponsive" })).toBe(
      "unresponsive",
    );
    expect(resolveServerHealth({ ...base, phase: "disconnected" })).toBe("offline");
    expect(resolveServerHealth({ ...base, pressure: "severe" })).toBe("degraded");
  });
});

describe("sparklineSegments", () => {
  it("breaks the line at sampling gaps and missing values instead of drawing zeros", () => {
    const samples = [
      sample(0, 0.1),
      sample(60_000, 0.2),
      // Asleep for ten minutes.
      sample(660_000, 0.3),
      sample(720_000, null),
      sample(780_000, 0.5),
    ];
    const segments = sparklineSegments({
      samples,
      metric: "cpu",
      sampleIntervalMs: 60_000,
      windowEnd: 780_000,
      windowMs: 780_000,
      width: 100,
      height: 10,
      fixedMax: 100,
    });
    expect(segments).toHaveLength(3);
    expect(summarizeSeries(samples, "cpu")).toEqual({ latest: 50, low: 10, high: 50 });
    expect(summarizeSeries(samples, "swap")).toBeNull();
  });
});

describe("resolveRestartRoute", () => {
  const healthySupervised = {
    supervised: true,
    callerEnrolled: true,
    hung: false,
    reachable: true,
    live: { ok: true } as const,
    nativeAvailable: true,
    canRestart: true,
  };

  it("routes a supervised host through its supervisor even when healthy and natively restartable", () => {
    expect(resolveRestartRoute(healthySupervised)).toEqual({ kind: "supervisor" });
  });

  it("never falls back to the server's own restart on a supervised host", () => {
    expect(
      resolveRestartRoute({ ...healthySupervised, callerEnrolled: false, live: null }),
    ).toEqual({ kind: "blocked", reason: "needs-enrollment" });
    expect(
      resolveRestartRoute({
        ...healthySupervised,
        live: { ok: false, reason: "rate-limited" },
      }),
    ).toEqual({ kind: "failed", reason: "rate-limited" });
    expect(resolveRestartRoute({ ...healthySupervised, reachable: false, live: null })).toEqual({
      kind: "blocked",
      reason: "needs-direct",
    });
  });

  it("asks the supervisor on a hung first load before anything is known", () => {
    const firstLoad = {
      supervised: null,
      callerEnrolled: null,
      hung: true,
      reachable: true,
      nativeAvailable: false,
      canRestart: false,
    };
    expect(resolveRestartRoute({ ...firstLoad, live: null })).toEqual({
      kind: "blocked",
      reason: "checking",
    });
    expect(resolveRestartRoute({ ...firstLoad, live: { ok: true } })).toEqual({
      kind: "supervisor",
    });
    expect(
      resolveRestartRoute({ ...firstLoad, live: { ok: false, reason: "unauthorized" } }),
    ).toEqual({
      kind: "blocked",
      reason: "needs-enrollment",
    });
  });

  it("keeps the server's own restart when nothing supervises the host", () => {
    const unsupervised = {
      ...healthySupervised,
      supervised: false,
      callerEnrolled: false,
      live: null,
    };
    expect(resolveRestartRoute(unsupervised)).toEqual({ kind: "native" });
    expect(resolveRestartRoute({ ...unsupervised, canRestart: false })).toEqual({
      kind: "blocked",
      reason: "no-permission",
    });
    expect(resolveRestartRoute({ ...unsupervised, nativeAvailable: false })).toEqual({
      kind: "blocked",
      reason: "no-restarter",
    });
  });
});

describe("first load", () => {
  const ready = <T>(value: T, receivedAt = NOW): Loadable<T> => ({
    state: "ready",
    value,
    receivedAt,
    refreshFailed: false,
  });

  it("suspects a server whose first snapshot failed before the fallback answers", () => {
    const snapshot: Loadable<{ resources: HostResourcesSnapshot }> = { state: "failed" };
    const pending = resolveReading({ snapshot, fallback: { state: "pending" } });
    expect(pending).toMatchObject({ state: "pending", firstLoadFailed: true, resources: null });
    expect(dashboardUnsupported({ access: "full", snapshot, fallback: { state: "pending" } })).toBe(
      false,
    );
    expect(resolveReading({ snapshot, fallback: { state: "failed" } })).toMatchObject({
      state: "failed",
      firstLoadFailed: true,
    });
    expect(dashboardUnsupported({ access: "full", snapshot, fallback: { state: "failed" } })).toBe(
      false,
    );
    const fallback = ready(resources());
    expect(resolveReading({ snapshot, fallback })).toMatchObject({
      state: "ready",
      firstLoadFailed: false,
    });
    expect(dashboardUnsupported({ access: "full", snapshot, fallback })).toBe(true);
  });
});

describe("kept readings", () => {
  const kept: Loadable<number> = {
    state: "ready",
    value: 1,
    receivedAt: NOW,
    refreshFailed: false,
  };

  it("keeps the last reading through a disconnect and marks a failed refresh", () => {
    expect(keepLastReading(kept, { state: "pending" })).toBe(kept);
    expect(keepLastReading(kept, { state: "failed" })).toEqual({ ...kept, refreshFailed: true });
    const next: Loadable<number> = { ...kept, value: 2, receivedAt: NOW + 1 };
    expect(keepLastReading(kept, next)).toBe(next);
    expect(keepLastReading(undefined, { state: "failed" })).toEqual({ state: "failed" });
  });

  it("is stale while not polling, whatever its age, and live by the shared runtime's window", () => {
    expect(readingFreshness({ receivedAt: NOW, now: NOW + 1_000, polling: false })).toBe("stale");
    expect(readingFreshness({ receivedAt: NOW, now: NOW + 30_000, polling: true })).toBe("live");
    expect(readingFreshness({ receivedAt: NOW, now: NOW + 30_001, polling: true })).toBe("stale");
    expect(readingFreshness({ receivedAt: null, now: NOW, polling: true })).toBe("none");
  });
});

describe("routingRefreshDelay", () => {
  const base = { receivedAt: NOW, now: NOW, eligible: true, polling: true };

  it("re-reads a routable row before the balancer's window closes, once", () => {
    const delay = routingRefreshDelay(base);
    expect(delay).not.toBeNull();
    expect(delay!).toBeLessThan(15_000);
    expect(routingRefreshDelay({ ...base, now: NOW + 15_000 })).toBeNull();
    expect(routingRefreshDelay({ ...base, eligible: false })).toBeNull();
    expect(routingRefreshDelay({ ...base, polling: false })).toBeNull();
  });
});

describe("environment readings", () => {
  it("lists severe causes first and keeps aggregate-only readings", () => {
    expect(activeCauses(CALM_HOST_PRESSURE)).toEqual([]);
    expect(
      activeCauses({ ...CALM_HOST_PRESSURE, memory: "elevated", disk: "severe", io: "elevated" }),
    ).toEqual(["disk", "memory", "io"]);
    expect(pressureLevel(null, null)).toBeNull();
  });
  it("uses the volume-specific disk warning line", () => {
    expect(diskWarningBytes(228 * 1024 ** 3)).toBe(20 * 1024 ** 3);
    expect(diskWarningBytes(1000)).toBe(150);
  });
  it("omits a disk guide when history spans different volume capacities", () => {
    const reading = { ...sample(1, 0.3), diskTotalBytes: 1000, diskUsedBytes: 910 };
    const single = historyTrace([reading], "diskFree", 1, 1, 1);
    expect(single.warning).toBe(150);
    expect(single.summary?.latest).toBe(90);
    expect(
      historyTrace(
        [reading, { ...reading, sampledAt: 2, diskTotalBytes: 2000 }],
        "diskFree",
        1,
        2,
        2,
      ).warning,
    ).toBeNull();
  });
  it("selects real samples by time even across gaps and at the edges", () => {
    const readings = [sample(100, 0.1), sample(110, null), sample(400, 0.2)];
    expect(nearestReading([], 0)).toBeUndefined();
    expect(nearestReading(readings, 0)).toBe(readings[0]);
    expect(nearestReading(readings, 170)).toBe(readings[1]);
    expect(nearestReading(readings, 500)).toBe(readings[2]);
  });
});
