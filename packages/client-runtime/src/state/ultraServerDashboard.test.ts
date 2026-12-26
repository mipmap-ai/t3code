import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type {
  UltraDashboardSnapshot,
  UltraHostResourceHistory,
} from "@t3tools/contracts/ultraServerDashboard";
import { describe, expect, it } from "vite-plus/test";

import {
  mergeUltraHostHistory,
  ultraFleetRow,
  ultraFreshness,
  ultraHistorySegmentStarts,
} from "./ultraServerDashboard.ts";

const now = 1_800_000_000_000;

const resources = (overrides: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot => ({
  sampledAt: now,
  cpuUtilization: 0.2,
  cpuCount: 8,
  availableMemoryBytes: 8,
  totalMemoryBytes: 16,
  ...overrides,
});

describe("ultraFreshness", () => {
  it("separates live, stale, offline and unknown by receipt time", () => {
    expect(ultraFreshness({ receivedAt: now - 1000, now, connected: true }).state).toBe("live");
    expect(ultraFreshness({ receivedAt: now - 60_000, now, connected: true }).state).toBe("stale");
    expect(ultraFreshness({ receivedAt: now - 60_000, now, connected: false }).state).toBe("stale");
    expect(ultraFreshness({ receivedAt: now - 600_000, now, connected: false }).state).toBe(
      "offline",
    );
    expect(ultraFreshness({ receivedAt: null, now, connected: true }).state).toBe("unknown");
  });
});

describe("ultraFleetRow", () => {
  const row = (input: Partial<Parameters<typeof ultraFleetRow>[0]>) =>
    ultraFleetRow({
      environmentId: "env",
      label: "Host",
      connected: true,
      excluded: false,
      snapshot: null,
      resources: resources(),
      receivedAt: now,
      now,
      ...input,
    });

  it("agrees with the load balancer and explains why a host is not eligible", () => {
    expect(row({})).toMatchObject({ autoEligible: true, autoIneligibleReason: null });
    expect(row({ connected: false })).toMatchObject({
      autoEligible: false,
      autoIneligibleReason: "offline",
    });
    expect(row({ excluded: true })).toMatchObject({
      autoEligible: false,
      autoIneligibleReason: "excluded",
    });
    expect(row({ resources: null })).toMatchObject({
      autoEligible: false,
      autoIneligibleReason: "unsupported",
    });
    expect(row({ receivedAt: now - 60_000 })).toMatchObject({ autoIneligibleReason: "stale" });
    expect(row({ resources: resources({ cpuUtilization: 0.99 }) })).toMatchObject({
      autoEligible: false,
      autoIneligibleReason: "overloaded",
    });
  });

  it("matches routing for autopilot-off and for future or old samples", () => {
    // Only the fields the fleet row reads; mode "off" must not take the host out of routing.
    const snapshot = {
      resources: resources(),
      autopilot: { mode: "off" },
      management: { supervised: false },
      pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
      readAt: now,
      server: { startedAt: now, version: "1" },
    } as unknown as UltraDashboardSnapshot;
    expect(row({ snapshot, receivedAt: now })).toMatchObject({
      autoEligible: true,
      autoIneligibleReason: null,
    });
    expect(row({ receivedAt: now - 16_000 })).toMatchObject({
      autoEligible: false,
      autoIneligibleReason: "stale",
    });
    expect(row({ receivedAt: now + 6000 })).toMatchObject({
      autoEligible: false,
      autoIneligibleReason: "stale",
    });
    expect(row({ receivedAt: now - 14_000 })).toMatchObject({ autoEligible: true });
  });

  it("leaves values it does not have empty instead of zero", () => {
    expect(row({ resources: null, connected: false })).toMatchObject({
      running: null,
      uptimeMs: null,
      version: null,
      pressureLevel: null,
    });
  });
});

describe("history helpers", () => {
  const history = (
    samples: Array<number>,
    readAt: number,
    incremental = false,
  ): UltraHostResourceHistory => ({
    readAt,
    sampleIntervalMs: 60_000,
    retentionMs: 86_400_000,
    incremental,
    samples: samples.map((sampledAt) => ({
      sampledAt,
      cpuUtilization: null,
      memoryUsedBytes: 0,
      memoryTotalBytes: 0,
      swapUsedBytes: null,
      swapTotalBytes: null,
      diskUsedBytes: null,
      diskTotalBytes: null,
      eventLoopLagMs: null,
      autopilotRunning: null,
      autopilotParked: null,
    })),
  });

  it("appends incremental samples and drops those outside the window", () => {
    const merged = mergeUltraHostHistory(
      history([0, 60_000, 120_000], 120_000),
      history([180_000], 180_000, true),
      120_000,
    );
    expect(merged.samples.map((sample) => sample.sampledAt)).toEqual([60_000, 120_000, 180_000]);
    expect(merged.incremental).toBe(false);
  });

  it("starts a new segment after a gap", () => {
    expect(
      ultraHistorySegmentStarts(history([0, 60_000, 400_000, 460_000], 0).samples, 60_000),
    ).toEqual([2]);
  });
});
