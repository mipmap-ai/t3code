import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { type HostLoad, readHostLoads, rememberHostLoad } from "./hostLoads.ts";
import { chooseFallbackLoadBalancedEnvironment } from "./load-balancing.ts";

const NOW = 1_000_000;
const reading = (cpuUtilization: number): HostResourcesSnapshot => ({
  sampledAt: 0,
  cpuUtilization,
  cpuCount: 8,
  availableMemoryBytes: 8_000,
  totalMemoryBytes: 10_000,
});

describe("readHostLoads", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Starts a read whose hosts answer when told to; `picked` hears which host the loads favor. */
  const start = (environmentIds: string[], preferred?: string) => {
    vi.useFakeTimers({ now: NOW });
    const now = () => vi.getMockedSystemTime()!.getTime();
    const answers = new Map(
      environmentIds.map((id) => [id, Promise.withResolvers<HostResourcesSnapshot>()]),
    );
    const picked = vi.fn();
    void readHostLoads({
      environmentIds,
      read: (id) => answers.get(id)!.promise,
      alwaysOn: () => undefined,
      canStart: ({ resources }) => resources !== null,
      preferred,
      now,
    }).then((loads: ReadonlyArray<HostLoad>) =>
      picked(chooseFallbackLoadBalancedEnvironment(loads, now())),
    );
    const answer = (id: string, cpu: number) => answers.get(id)!.resolve(reading(cpu));
    return { answer, picked };
  };

  it.each([
    { name: "one with room to spare", cpu: 0.2, wait: 500 },
    { name: "a loaded one", cpu: 0.9, wait: 2_000 },
  ])("waits $wait ms for a hanging host once $name has answered", async ({ cpu, wait }) => {
    // The hanging host looked idle a moment ago, but one that answers wins.
    rememberHostLoad("hanging", reading(0), NOW - 1_000);
    const { answer, picked } = start(["hanging", "answering"]);
    answer("answering", cpu);
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(picked).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(picked).toHaveBeenCalledWith("answering");
  });

  it("does not let a loaded host win by answering first", async () => {
    const { answer, picked } = start(["loaded", "idle"]);
    answer("loaded", 0.9);
    await vi.advanceTimersByTimeAsync(1_500);
    answer("idle", 0.1);
    await vi.advanceTimersByTimeAsync(0);
    expect(picked).toHaveBeenCalledWith("idle");
  });

  it("waits for nobody else once the preferred host can start", async () => {
    const { answer, picked } = start(["mine", "other"], "mine");
    answer("mine", 0.9);
    await vi.advanceTimersByTimeAsync(0);
    expect(picked).toHaveBeenCalledWith("mine");
  });
});
