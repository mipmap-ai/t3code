import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type {
  UltraHostResourceHistory,
  UltraHostResourceHistoryInput,
  UltraHostResourceSample,
} from "@t3tools/contracts/ultraServerDashboard";
import { ULTRA_HOST_HISTORY_MAX_WINDOW_MS } from "@t3tools/contracts/ultraServerDashboard";

export const HOST_HISTORY_SAMPLE_INTERVAL_MS = 60_000;
const capacity = Math.ceil(ULTRA_HOST_HISTORY_MAX_WINDOW_MS / HOST_HISTORY_SAMPLE_INTERVAL_MS);

export interface Swap {
  readonly usedBytes: number;
  readonly totalBytes: number;
}

/** The volume T3 Code keeps its data on, else the largest one the host reports. */
function storageDisk(resources: HostResourcesSnapshot) {
  const disks = resources.disks ?? [];
  const disk =
    disks.find((candidate) => candidate.isT3Storage === true) ??
    disks.reduce<(typeof disks)[number] | undefined>(
      (largest, candidate) =>
        largest === undefined || candidate.totalBytes > largest.totalBytes ? candidate : largest,
      undefined,
    );
  if (disk !== undefined) return { freeBytes: disk.freeBytes, totalBytes: disk.totalBytes };
  const free = resources.diskFreeBytes ?? null;
  const total = resources.diskTotalBytes ?? null;
  return free === null || total === null ? null : { freeBytes: free, totalBytes: total };
}

export function toSample(input: {
  readonly resources: HostResourcesSnapshot;
  readonly swap: Swap | null;
  readonly eventLoopLagMs: number | null;
}): UltraHostResourceSample {
  const { resources, swap } = input;
  const disk = storageDisk(resources);
  return {
    sampledAt: resources.sampledAt,
    cpuUtilization: resources.cpuUtilization,
    memoryUsedBytes: Math.max(0, resources.totalMemoryBytes - resources.availableMemoryBytes),
    memoryTotalBytes: resources.totalMemoryBytes,
    swapUsedBytes: swap?.usedBytes ?? null,
    swapTotalBytes: swap?.totalBytes ?? null,
    diskUsedBytes: disk === null ? null : Math.max(0, disk.totalBytes - disk.freeBytes),
    diskTotalBytes: disk?.totalBytes ?? null,
    eventLoopLagMs: input.eventLoopLagMs,
    autopilotRunning: resources.autopilot?.running ?? null,
    autopilotParked: resources.autopilot?.parked ?? null,
  };
}

/** Bounded to one day of minute samples; the oldest sample is overwritten. */
export class HostResourceRing {
  private readonly samples: Array<UltraHostResourceSample> = [];
  private start = 0;

  push(sample: UltraHostResourceSample) {
    const last = this.latest();
    if (last !== undefined && sample.sampledAt <= last.sampledAt) return;
    if (this.samples.length < capacity) {
      this.samples.push(sample);
      return;
    }
    this.samples[this.start] = sample;
    this.start = (this.start + 1) % capacity;
  }

  latest(): UltraHostResourceSample | undefined {
    if (this.samples.length === 0) return undefined;
    return this.samples[(this.start + this.samples.length - 1) % this.samples.length];
  }

  ordered(): ReadonlyArray<UltraHostResourceSample> {
    return [...this.samples.slice(this.start), ...this.samples.slice(0, this.start)];
  }

  read(input: UltraHostResourceHistoryInput, now: number): UltraHostResourceHistory {
    const from = now - input.windowMs;
    const since = input.sinceSampledAt;
    const incremental = since !== undefined && since >= from;
    const floor = incremental ? since : from - 1;
    return {
      readAt: now,
      sampleIntervalMs: HOST_HISTORY_SAMPLE_INTERVAL_MS,
      retentionMs: ULTRA_HOST_HISTORY_MAX_WINDOW_MS,
      samples: this.ordered().filter((sample) => sample.sampledAt > floor),
      incremental,
    };
  }
}

/** `sysctl -n vm.swapusage`: `total = 2048.00M  used = 1004.25M  free = 1043.75M  (encrypted)`. */
export function parseDarwinSwapUsage(text: string): Swap | null {
  const unit = { K: 2 ** 10, M: 2 ** 20, G: 2 ** 30 } as const;
  const read = (name: string) => {
    const match = new RegExp(`${name}\\s*=\\s*([\\d.]+)([KMG])`).exec(text);
    return match ? Math.round(Number(match[1]) * unit[match[2] as keyof typeof unit]) : null;
  };
  const totalBytes = read("total");
  const usedBytes = read("used");
  return totalBytes === null || usedBytes === null ? null : { totalBytes, usedBytes };
}

export function parseLinuxMeminfoSwap(text: string): Swap | null {
  const read = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+) kB`, "m").exec(text);
    return match ? Number(match[1]) * 1024 : null;
  };
  const totalBytes = read("SwapTotal");
  const freeBytes = read("SwapFree");
  return totalBytes === null || freeBytes === null
    ? null
    : { totalBytes, usedBytes: Math.max(0, totalBytes - freeBytes) };
}
