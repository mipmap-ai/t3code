import { ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { CALM_HOST_PRESSURE, type HostPressure } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "@effect/vitest";

import {
  INITIAL_DISK_LOW_EPISODE_STATE,
  advanceDiskLowEpisode,
  advanceGitRemoteRefState,
  appendEventDetailsToPrompt,
  createEventTriggerGuardStore,
  parseGitLsRemoteSha,
} from "./UltraEventTriggers.ts";

const GiB = 1024 ** 3;

function diskPressure(
  disk: HostPressure["disk"],
  opts?: { freeGiB?: number; recoveryGiB?: number; severeSince?: number },
): HostPressure {
  return {
    ...CALM_HOST_PRESSURE,
    disk,
    diskFreeBytes: opts?.freeGiB !== undefined ? opts.freeGiB * GiB : null,
    ...(opts?.recoveryGiB !== undefined ? { diskRecoveryBytes: opts.recoveryGiB * GiB } : {}),
    ...(opts?.severeSince !== undefined ? { severeSince: { disk: opts.severeSince } } : {}),
  };
}

describe("UltraEventTriggers", () => {
  it("edge-triggers host.disk.low once per episode and re-arms only after clearing to none", () => {
    const s0 = INITIAL_DISK_LOW_EPISODE_STATE;

    // Calm -> no dispatch
    const r1 = advanceDiskLowEpisode(s0, diskPressure("none"), 1_000);
    expect(r1.dispatch).toBeNull();

    // Enters elevated -> dispatches once
    const r2 = advanceDiskLowEpisode(
      r1.next,
      diskPressure("elevated", { freeGiB: 18, recoveryGiB: 7 }),
      2_000,
    );
    expect(r2.dispatch).not.toBeNull();
    expect(r2.dispatch?.event).toBe("host.disk.low");
    expect(r2.dispatch?.episodeKey).toBe("host.disk.low:2000");
    expect(r2.dispatch?.details).toContain("Free space: ~18.0 GiB");
    expect(r2.dispatch?.details).toContain("Needed to clear warning: ~7.0 GiB");

    // Subsequent elevated or severe samples in same episode -> no re-fire
    const r3 = advanceDiskLowEpisode(r2.next, diskPressure("elevated", { freeGiB: 17 }), 3_000);
    expect(r3.dispatch).toBeNull();
    const r4 = advanceDiskLowEpisode(
      r3.next,
      diskPressure("severe", { freeGiB: 4, severeSince: 4_000 }),
      4_000,
    );
    expect(r4.dispatch).toBeNull();

    // Clears to none (after 1.25x hysteresis in HostResources) -> resets episode
    const r5 = advanceDiskLowEpisode(r4.next, diskPressure("none"), 5_000);
    expect(r5.dispatch).toBeNull();
    expect(r5.next.activeEpisodeKey).toBeNull();

    // Enters elevated again -> new episode fires
    const r6 = advanceDiskLowEpisode(r5.next, diskPressure("elevated", { freeGiB: 19 }), 6_000);
    expect(r6.dispatch?.episodeKey).toBe("host.disk.low:6000");
  });

  it("enforces single-flight, episode dedupe, and per-trigger cooldown", () => {
    const store = createEventTriggerGuardStore();
    const taskId = ScheduledTaskId.make("scheduled-task:disk-cleanup");
    const schedule = {
      type: "event" as const,
      event: "host.disk.low" as const,
      cooldownSeconds: 1800,
    };

    // Single-flight blocks while running
    expect(
      store.check({
        taskId,
        schedule,
        episodeKey: "host.disk.low:1000",
        isRunning: true,
        nowMs: 1_000,
      }),
    ).toEqual({ allow: false, reason: "running" });

    // First dispatch allowed
    expect(
      store.check({
        taskId,
        schedule,
        episodeKey: "host.disk.low:1000",
        isRunning: false,
        nowMs: 1_000,
      }),
    ).toEqual({ allow: true });
    store.recordDispatched(taskId, "host.disk.low:1000", 1_000);

    // Same episode blocked even after cooldown
    expect(
      store.check({
        taskId,
        schedule,
        episodeKey: "host.disk.low:1000",
        isRunning: false,
        nowMs: 5_000_000,
      }),
    ).toEqual({ allow: false, reason: "duplicate_episode" });

    // New episode blocked during cooldown (1800s = 1_800_000ms)
    expect(
      store.check({
        taskId,
        schedule,
        episodeKey: "host.disk.low:2000",
        isRunning: false,
        nowMs: 1_000_000,
      }),
    ).toEqual({ allow: false, reason: "cooldown" });

    // New episode allowed after cooldown expires
    expect(
      store.check({
        taskId,
        schedule,
        episodeKey: "host.disk.low:2000",
        isRunning: false,
        nowMs: 1_801_000,
      }),
    ).toEqual({ allow: true });
  });

  it("appends event details cleanly to the task prompt", () => {
    expect(appendEventDetailsToPrompt("Clean disk", undefined)).toBe("Clean disk");
    expect(appendEventDetailsToPrompt("Clean disk", "Event: host.disk.low")).toBe(
      "Clean disk\n\n---\nEvent: host.disk.low",
    );
  });

  it("parses git ls-remote SHA output and fires git.remote_ref.updated only on changes", () => {
    const sha1 = "a".repeat(40);
    const sha2 = "b".repeat(40);
    expect(parseGitLsRemoteSha(`${sha1}\trefs/heads/ultra\n`)).toBe(sha1);
    expect(parseGitLsRemoteSha("")).toBeNull();
    expect(parseGitLsRemoteSha("not-a-sha\trefs/heads/ultra\n")).toBeNull();

    const projectId = ProjectId.make("proj-ultra");
    const r1 = advanceGitRemoteRefState(new Map(), {
      projectId,
      ref: "refs/heads/ultra",
      sha: sha1,
    });
    expect(r1.dispatch).toBeNull();

    const r2 = advanceGitRemoteRefState(r1.next, {
      projectId,
      ref: "refs/heads/ultra",
      sha: sha1,
    });
    expect(r2.dispatch).toBeNull();

    const r3 = advanceGitRemoteRefState(r2.next, {
      projectId,
      ref: "refs/heads/ultra",
      sha: sha2,
    });
    expect(r3.dispatch).not.toBeNull();
    expect(r3.dispatch?.event).toBe("git.remote_ref.updated");
    expect(r3.dispatch?.projectId).toBe(projectId);
    expect(r3.dispatch?.ref).toBe("refs/heads/ultra");
    expect(r3.dispatch?.episodeKey).toBe(
      `git.remote_ref.updated:${projectId}:refs/heads/ultra:${sha2}`,
    );
    expect(r3.dispatch?.details).toContain(`New SHA: ${sha2}`);
  });
});
