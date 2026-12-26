import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DeviceHostId,
  DeviceId,
  DeviceServiceState,
  DeviceSummary,
} from "@t3tools/contracts/device";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

const LEFTOVER_AFTER_MS = Duration.toMillis(Duration.minutes(30));

interface DeviceTarget {
  readonly hostId: DeviceHostId;
  readonly deviceId: DeviceId;
}

export type DeviceHolderThread = Pick<
  OrchestrationV2ThreadShell,
  "settledOverride" | "archivedAt" | "deletedAt" | "activeRunId" | "pendingBackgroundTasks"
>;

const keyOf = ({ hostId, deviceId }: DeviceTarget) => `${hostId}\u0000${deviceId}`;

/**
 * Marks running devices that an agent started and nothing uses any more. It only labels them, so
 * a device restarted outside T3 Code between two listings may keep its label.
 */
export const makeLeftoverDevices = (
  sessions: Effect.Effect<DeviceServiceState["sessions"]>,
  republish: Effect.Effect<unknown>,
) => {
  const tracked = new Map<string, { usedAtMs: number; leftRunningSince?: string | undefined }>();
  const viewers = new Map<string, number>();

  const annotate = (devices: ReadonlyArray<DeviceSummary>): ReadonlyArray<DeviceSummary> => {
    if (tracked.size === 0 && !devices.some((device) => device.leftRunningSince)) return devices;
    const running = new Set<string>();
    const annotated = devices.map((device) => {
      const key = keyOf({ hostId: device.hostId, deviceId: device.id });
      if (device.booted) running.add(key);
      const leftRunningSince = device.booted ? tracked.get(key)?.leftRunningSince : undefined;
      if (device.leftRunningSince === leftRunningSince) return device;
      const { leftRunningSince: _previous, ...unmarked } = device;
      return leftRunningSince === undefined ? unmarked : { ...unmarked, leftRunningSince };
    });
    for (const key of tracked.keys()) if (!running.has(key)) tracked.delete(key);
    return annotated;
  };

  const touch = Effect.fnUntraced(function* (target: DeviceTarget) {
    const entry = tracked.get(keyOf(target));
    if (!entry) return;
    entry.usedAtMs = yield* Clock.currentTimeMillis;
    if (entry.leftRunningSince === undefined) return;
    entry.leftRunningSince = undefined;
    yield* republish;
  });

  const useDevice = (target: DeviceTarget) => {
    const key = keyOf(target);
    const count = (change: 1 | -1) =>
      Effect.suspend(() => {
        const next = (viewers.get(key) ?? 0) + change;
        if (next > 0) viewers.set(key, next);
        else viewers.delete(key);
        return touch(target);
      });
    return Effect.acquireRelease(count(1), () => count(-1));
  };

  const sweep = Effect.fn("leftoverDevices.sweep")(function* <E>(
    getThreadShell: (threadId: ThreadId) => Effect.Effect<DeviceHolderThread | null, E>,
  ) {
    // An unreadable thread may still be using its device.
    const isDone = (threadId: ThreadId) =>
      getThreadShell(threadId).pipe(
        Effect.map(
          (thread) =>
            thread === null ||
            ((thread.settledOverride === "settled" ||
              thread.archivedAt !== null ||
              thread.deletedAt !== null) &&
              thread.activeRunId === null &&
              !thread.pendingBackgroundTasks?.length),
        ),
        Effect.orElseSucceed(() => false),
      );
    for (const [key, entry] of tracked) {
      const [hostId, deviceId] = key.split("\u0000") as [DeviceHostId, DeviceId];
      const holders = (yield* sessions).filter((session) => keyOf(session) === key);
      const done = yield* Effect.forEach(holders, ({ threadId }) => isDone(threadId));
      if (viewers.has(key) || done.includes(false)) {
        yield* touch({ hostId, deviceId });
        continue;
      }
      const nowMs = yield* Clock.currentTimeMillis;
      // Reading the threads took time, in which the device may have been used or closed.
      if (
        tracked.get(key) !== entry ||
        entry.leftRunningSince !== undefined ||
        nowMs - entry.usedAtMs < LEFTOVER_AFTER_MS
      )
        continue;
      entry.leftRunningSince = DateTime.formatIso(DateTime.makeUnsafe(entry.usedAtMs));
      yield* Effect.logInfo("An agent left a virtual device running", {
        hostId,
        deviceId,
        unusedSince: entry.leftRunningSince,
      });
      yield* republish;
    }
  });

  return {
    annotate,
    touch,
    useDevice,
    sweep,
    track: (target: DeviceTarget, usedAtMs: number) =>
      void tracked.set(keyOf(target), { usedAtMs }),
    forget: (target: DeviceTarget) => void tracked.delete(keyOf(target)),
  };
};
