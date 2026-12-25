import { describe, expect, it } from "vite-plus/test";

import { PLACEMENT_HISTORY_HALF_LIFE_MS, PlacementHistory } from "./PlacementHistory.ts";

const sample = (at: number, cpuUtilization: number, constrained = false) => ({
  at,
  cpuUtilization,
  memoryAvailableShare: 0.5,
  constrained,
});

describe("PlacementHistory", () => {
  it("holds each reading until the next and fades it by half-life", () => {
    const history = new PlacementHistory();
    history.record(sample(0, 1, true));
    history.record(sample(PLACEMENT_HISTORY_HALF_LIFE_MS / 4, 0));
    history.record(sample(PLACEMENT_HISTORY_HALF_LIFE_MS / 2, 0));
    // Busy for a quarter half-life, then idle for another: the busy stretch keeps 0.5^0.25.
    const { cpuUtilization, constrainedShare, coveredMs } = history.snapshot;
    expect(cpuUtilization).toBeCloseTo(0.5 ** 0.25, 5);
    expect(constrainedShare).toBeCloseTo(0.5 ** 0.25, 5);
    expect(coveredMs).toBe(PLACEMENT_HISTORY_HALF_LIFE_MS / 2);
  });

  it("trusts load from before a sleep less and less, and lets new readings replace it", () => {
    const history = new PlacementHistory();
    let minute = 0;
    const record = (cpuUtilization: number, minutes: number) => {
      for (const end = minute + minutes; minute < end; minute++) {
        history.record(sample(minute * 60_000, cpuUtilization));
      }
    };
    record(0.95, 61);
    // Clients trust history in full from one half-life on.
    expect(history.snapshot.coveredMs).toBe(PLACEMENT_HISTORY_HALF_LIFE_MS);
    // An hour asleep: the last reading held for five minutes, nothing is known of the other 55.
    minute += 59;
    record(0.95, 1);
    expect(history.snapshot.cpuUtilization).toBe(0.95);
    expect(history.snapshot.coveredMs).toBe(
      Math.round(PLACEMENT_HISTORY_HALF_LIFE_MS * 0.5 ** (55 / 20)),
    );
    minute += 600;
    record(0.1, 1);
    expect(history.snapshot).toMatchObject({ coveredMs: 0 });
    record(0.1, 20);
    // Of the 0.85 difference, w / (1 + w) is left: w = (0.5^3 + 1 - 0.5^0.25) * 0.5^29.8.
    expect(history.snapshot.cpuUtilization).toBe(0.10000000025834603);
    expect(history.snapshot.coveredMs).toBe(PLACEMENT_HISTORY_HALF_LIFE_MS);
  });

  it("ignores readings that are not newer", () => {
    const history = new PlacementHistory();
    history.record(sample(1_000, 0.5));
    history.record(sample(1_000, 1));
    expect(history.snapshot).toMatchObject({ cpuUtilization: 0.5, coveredMs: 0 });
  });
});
