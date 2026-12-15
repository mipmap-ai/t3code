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

  it("counts a long unwatched gap as only a few minutes", () => {
    const history = new PlacementHistory();
    history.record(sample(0, 1));
    history.record(sample(10 * PLACEMENT_HISTORY_HALF_LIFE_MS, 0));
    expect(history.snapshot.cpuUtilization).toBe(1);
    expect(history.snapshot.coveredMs).toBe(5 * 60_000);
  });

  it("ignores readings that are not newer", () => {
    const history = new PlacementHistory();
    history.record(sample(1_000, 0.5));
    history.record(sample(1_000, 1));
    expect(history.snapshot).toMatchObject({ cpuUtilization: 0.5, coveredMs: 0 });
  });
});
