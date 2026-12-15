import type { HostPlacementHistory } from "@t3tools/contracts";

export const PLACEMENT_HISTORY_HALF_LIFE_MS = 20 * 60_000;
// Samples come only while something reads the host; a longer gap (asleep, unwatched) counts as this.
const MAX_GAP_MS = 5 * 60_000;
const MAX_COVERED_MS = 3 * PLACEMENT_HISTORY_HALF_LIFE_MS;

export interface PlacementSample {
  readonly at: number;
  readonly cpuUtilization: number | null;
  readonly memoryAvailableShare: number | null;
  readonly constrained: boolean;
}

/** Time-weighted decaying averages: each reading holds until the next, older time fades by half-life. */
export class PlacementHistory {
  private cpu: number | null = null;
  private memory: number | null = null;
  private constrained = 0;
  private covered = 0;
  private last: PlacementSample | undefined;

  record(sample: PlacementSample) {
    const previous = this.last;
    if (previous !== undefined && sample.at <= previous.at) return;
    this.last = sample;
    if (previous === undefined) {
      this.cpu = sample.cpuUtilization;
      this.memory = sample.memoryAvailableShare;
      this.constrained = sample.constrained ? 1 : 0;
      return;
    }
    const elapsed = Math.min(sample.at - previous.at, MAX_GAP_MS);
    const keep = 0.5 ** (elapsed / PLACEMENT_HISTORY_HALF_LIFE_MS);
    const blend = (average: number | null, value: number | null) =>
      average === null ? value : value === null ? average : average * keep + value * (1 - keep);
    this.cpu = blend(this.cpu, previous.cpuUtilization);
    this.memory = blend(this.memory, previous.memoryAvailableShare);
    this.constrained = this.constrained * keep + (previous.constrained ? 1 - keep : 0);
    this.covered = Math.min(MAX_COVERED_MS, this.covered + elapsed);
  }

  get snapshot(): HostPlacementHistory {
    const share = (value: number | null) =>
      value === null ? null : Math.min(1, Math.max(0, value));
    return {
      cpuUtilization: share(this.cpu),
      memoryAvailableShare: share(this.memory),
      constrainedShare: share(this.constrained) ?? 0,
      coveredMs: Math.round(this.covered),
    };
  }
}
