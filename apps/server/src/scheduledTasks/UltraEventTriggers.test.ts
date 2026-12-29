import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CALM_HOST_PRESSURE,
  type HostPressure,
  ProjectId,
  ScheduledTaskId,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Config from "../config.ts";
import * as DiskLowSpell from "../resourceTelemetry/DiskLowSpell.ts";
import { HostResources, type HostPressureReading } from "../resourceTelemetry/HostResources.ts";
import {
  type UltraBotEventDispatch,
  advanceGitRemoteRefState,
  appendEventDetailsToPrompt,
  createEventTriggerGuardStore,
  parseGitLsRemoteSha,
  runDiskLowBridge,
} from "./UltraEventTriggers.ts";

const GiB = 1024 ** 3;

function diskPressure(
  disk: HostPressure["disk"],
  opts?: { freeGiB?: number; recoveryGiB?: number },
): HostPressure {
  return {
    ...CALM_HOST_PRESSURE,
    disk,
    diskFreeBytes: opts?.freeGiB !== undefined ? opts.freeGiB * GiB : null,
    ...(opts?.recoveryGiB !== undefined ? { diskRecoveryBytes: opts.recoveryGiB * GiB } : {}),
  };
}

const diskTask = ScheduledTaskId.make("scheduled-task:disk-cleanup");
const layerState = Config.layerTest(process.cwd(), { prefix: "disk-low-spell-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

/** One server run over the shared state directory. `next` waits for the next wake it sends. */
const startServer = Effect.fnUntraced(function* (options?: {
  readonly launches?: () => boolean;
  readonly readPressure?: Effect.Effect<HostPressureReading>;
}) {
  const readings = yield* Queue.unbounded<HostPressureReading>();
  const wakes = yield* Queue.unbounded<UltraBotEventDispatch>();
  const bridge = yield* runDiskLowBridge((dispatch) =>
    Effect.gen(function* () {
      if (!dispatch.wakes?.isOwed(diskTask)) return;
      if (options?.launches?.() ?? true) yield* dispatch.wakes.record(diskTask);
      yield* Queue.offer(wakes, dispatch);
    }),
  ).pipe(
    Effect.provideService(
      HostResources,
      HostResources.of({
        read: Effect.never,
        pressure: Stream.fromQueue(readings),
        readPressure: options?.readPressure ?? Effect.never,
      }),
    ),
    Effect.forkChild,
  );
  return {
    observe: (...next: ReadonlyArray<HostPressureReading>) => Queue.offerAll(readings, next),
    next: Queue.take(wakes).pipe(
      Effect.map(({ episodeKey, observation }) => ({
        episodeKey,
        level: observation?.type === "host.disk.low" ? observation.level : undefined,
      })),
    ),
    stop: Fiber.interrupt(bridge),
  };
});

describe("UltraEventTriggers", () => {
  // Each check ends on a wake that must come next, so an unwanted one before it fails the test.
  it.effect("wakes once per low disk spell across restarts, and once more if it turns severe", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      const first = yield* startServer();
      yield* first.observe(diskPressure("none"), diskPressure("elevated", { freeGiB: 18 }));
      expect(yield* first.next).toEqual({ episodeKey: "host.disk.low:1000", level: "elevated" });
      yield* first.stop;

      yield* TestClock.setTime(2_000);
      const second = yield* startServer();
      yield* second.observe(
        diskPressure("elevated", { freeGiB: 17 }),
        diskPressure("severe", { freeGiB: 4 }),
      );
      expect(yield* second.next).toEqual({ episodeKey: "host.disk.low:2000", level: "severe" });
      yield* second.stop;

      yield* TestClock.setTime(3_000);
      const third = yield* startServer();
      yield* third.observe(
        diskPressure("severe", { freeGiB: 4 }),
        diskPressure("elevated", { freeGiB: 8 }),
        diskPressure("severe", { freeGiB: 4 }),
        diskPressure("none"),
        diskPressure("elevated", { freeGiB: 19 }),
      );
      expect(yield* third.next).toEqual({ episodeKey: "host.disk.low:3000", level: "elevated" });
      expect(yield* DiskLowSpell.read).toEqual({
        startedAt: 3_000,
        level: "elevated",
        severeAt: null,
        woken: { [diskTask]: "elevated" },
      });
      yield* DiskLowSpell.write(null);
      expect(yield* DiskLowSpell.read).toBeNull();
    }).pipe(Effect.provide(layerState)),
  );

  it.effect("does not take unreadable storage for a recovery", () =>
    Effect.gen(function* () {
      const server = yield* startServer();
      yield* server.observe(diskPressure("elevated"));
      expect((yield* server.next).level).toBe("elevated");
      yield* server.observe(
        { ...diskPressure("none"), diskUnread: true },
        diskPressure("elevated"),
        diskPressure("severe"),
      );
      expect((yield* server.next).level).toBe("severe");
    }).pipe(Effect.provide(layerState)),
  );

  it.effect("offers a wake that did not launch again, with the same start", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1_000);
      let launches = false;
      const options = {
        launches: () => launches,
        readPressure: Effect.succeed(diskPressure("elevated")),
      };
      const first = yield* startServer(options);
      expect((yield* first.next).episodeKey).toBe("host.disk.low:1000");
      yield* TestClock.adjust("1 minute");
      expect((yield* first.next).episodeKey).toBe("host.disk.low:1000");
      // The server dies before the wake is recorded.
      yield* first.stop;

      launches = true;
      const second = yield* startServer(options);
      expect((yield* second.next).episodeKey).toBe("host.disk.low:1000");
      yield* second.observe(diskPressure("severe"));
      expect((yield* second.next).level).toBe("severe");
    }).pipe(Effect.provide(layerState)),
  );

  it.effect("wakes as if nothing were saved when the saved spell is unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { stateDir } = yield* Config.ServerConfig;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      const filePath = path.join(stateDir, "disk-low-spell.json");
      yield* fs.writeFileString(filePath, '{"startedAt":');
      yield* TestClock.setTime(1_000);
      const server = yield* startServer();
      yield* server.observe(diskPressure("elevated"));
      expect((yield* server.next).episodeKey).toBe("host.disk.low:1000");
      expect(yield* DiskLowSpell.read).toEqual({
        startedAt: 1_000,
        level: "elevated",
        severeAt: null,
        woken: { [diskTask]: "elevated" },
      });
      yield* server.stop;

      // Nothing can be saved over a directory; the running server still wakes once per spell.
      yield* fs.remove(filePath);
      yield* fs.makeDirectory(path.join(filePath, "blocked"), { recursive: true });
      const unsaved = yield* startServer();
      yield* unsaved.observe(diskPressure("elevated"), diskPressure("elevated", { freeGiB: 17 }));
      expect((yield* unsaved.next).level).toBe("elevated");
      yield* unsaved.observe(diskPressure("severe"));
      expect((yield* unsaved.next).level).toBe("severe");
    }).pipe(Effect.provide(layerState)),
  );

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
