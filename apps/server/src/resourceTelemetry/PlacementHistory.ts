import type { HostPlacementHistory } from "@t3tools/contracts/resourceTelemetry";

export const PLACEMENT_HISTORY_HALF_LIFE_MS = 20 * 60_000;
// Samples come only while something reads the host. In a longer gap (asleep, unwatched) the last
// reading stands for this much of it.
const MAX_GAP_MS = 5 * 60_000;
// Clients trust history in full from one half-life on; covering more would only delay the fade.
const MAX_COVERED_MS = PLACEMENT_HISTORY_HALF_LIFE_MS;

const fade = (ms: number) => 0.5 ** (ms / PLACEMENT_HISTORY_HALF_LIFE_MS);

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
  /** What the averages count for beside new readings; time nobody watched wears it down. */
  private weight = 1;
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
    const gap = sample.at - previous.at;
    const held = Math.min(gap, MAX_GAP_MS);
    const old = this.weight * fade(held);
    const total = old + 1 - fade(held);
    const keep = old / total;
    const blend = (average: number | null, value: number | null) =>
      average === null ? value : value === null ? average : average * keep + value * (1 - keep);
    this.cpu = blend(this.cpu, previous.cpuUtilization);
    this.memory = blend(this.memory, previous.memoryAvailableShare);
    this.constrained = this.constrained * keep + (previous.constrained ? 1 - keep : 0);
    // The rest of the gap was not read: the averages stay as they were, but are trusted less.
    const unread = fade(gap - held);
    this.weight = total * unread;
    this.covered = Math.min(MAX_COVERED_MS, this.covered + held) * unread;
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
