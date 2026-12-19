import {
  DEFAULT_EVENT_COOLDOWN_SECONDS,
  type HostPressure,
  type ScheduledTaskEventSchedule,
  type ScheduledTaskId,
  type UltraBotEventType,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { HostResources } from "../resourceTelemetry/HostResources.ts";
import { ScheduledTaskService } from "./ScheduledTaskService.ts";

export interface UltraBotEventDispatch {
  readonly event: UltraBotEventType;
  readonly episodeKey: string;
  readonly details?: string;
}

export interface DiskLowEpisodeState {
  readonly activeEpisodeKey: string | null;
}

export const INITIAL_DISK_LOW_EPISODE_STATE: DiskLowEpisodeState = {
  activeEpisodeKey: null,
};

function formatGiB(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function formatDiskLowEventDetails(pressure: HostPressure): string {
  const parts = [`Event: host.disk.low`, `Level: ${pressure.disk}`];
  if (pressure.diskFreeBytes !== null) {
    parts.push(`Free space: ~${formatGiB(pressure.diskFreeBytes)}`);
  }
  if (pressure.diskRecoveryBytes !== undefined && pressure.diskRecoveryBytes > 0) {
    parts.push(`Needed to clear warning: ~${formatGiB(pressure.diskRecoveryBytes)}`);
  }
  return parts.join("\n");
}

/**
 * Edge-triggers `host.disk.low` once per low-disk episode.
 * `HostResources` applies 1.25x hysteresis before returning `disk` to `"none"`,
 * so clearing only on `"none"` prevents threshold flapping.
 */
export function advanceDiskLowEpisode(
  state: DiskLowEpisodeState,
  pressure: HostPressure,
  nowMs: number,
): {
  readonly next: DiskLowEpisodeState;
  readonly dispatch: UltraBotEventDispatch | null;
} {
  if (pressure.disk === "none") {
    return { next: INITIAL_DISK_LOW_EPISODE_STATE, dispatch: null };
  }
  if (state.activeEpisodeKey !== null) {
    return { next: state, dispatch: null };
  }
  const startedAt = pressure.severeSince?.disk ?? nowMs;
  const episodeKey = `host.disk.low:${startedAt}`;
  return {
    next: { activeEpisodeKey: episodeKey },
    dispatch: {
      event: "host.disk.low",
      episodeKey,
      details: formatDiskLowEventDetails(pressure),
    },
  };
}

export interface EventTriggerTaskState {
  readonly lastEpisodeKey: string | null;
  readonly lastTriggeredAtMs: number | null;
}

export type EventTriggerSkipReason = "running" | "duplicate_episode" | "cooldown";

function evaluateEventTriggerGuard(input: {
  readonly schedule: ScheduledTaskEventSchedule;
  readonly state: EventTriggerTaskState | undefined;
  readonly episodeKey: string;
  readonly isRunning: boolean;
  readonly nowMs: number;
}): { readonly allow: true } | { readonly allow: false; readonly reason: EventTriggerSkipReason } {
  if (input.isRunning) {
    return { allow: false, reason: "running" };
  }
  if (input.state?.lastEpisodeKey === input.episodeKey) {
    return { allow: false, reason: "duplicate_episode" };
  }
  const cooldownMs = (input.schedule.cooldownSeconds ?? DEFAULT_EVENT_COOLDOWN_SECONDS) * 1000;
  if (
    input.state?.lastTriggeredAtMs !== undefined &&
    input.state.lastTriggeredAtMs !== null &&
    input.nowMs - input.state.lastTriggeredAtMs < cooldownMs
  ) {
    return { allow: false, reason: "cooldown" };
  }
  return { allow: true };
}

export function appendEventDetailsToPrompt(prompt: string, details: string | undefined): string {
  if (!details) return prompt;
  return `${prompt}\n\n---\n${details}`;
}

export function createEventTriggerGuardStore() {
  const states = new Map<ScheduledTaskId, EventTriggerTaskState>();
  return {
    check(input: {
      readonly taskId: ScheduledTaskId;
      readonly schedule: ScheduledTaskEventSchedule;
      readonly episodeKey: string;
      readonly isRunning: boolean;
      readonly nowMs: number;
    }) {
      return evaluateEventTriggerGuard({
        schedule: input.schedule,
        state: states.get(input.taskId),
        episodeKey: input.episodeKey,
        isRunning: input.isRunning,
        nowMs: input.nowMs,
      });
    },
    recordDispatched(taskId: ScheduledTaskId, episodeKey: string, nowMs: number) {
      states.set(taskId, {
        lastEpisodeKey: episodeKey,
        lastTriggeredAtMs: nowMs,
      });
    },
    clear(taskId: ScheduledTaskId) {
      states.delete(taskId);
    },
  };
}

const runUltraEventTriggerBridge = Effect.fn("UltraEventTriggers.runBridge")(function* (
  triggerEvent: (dispatch: UltraBotEventDispatch) => Effect.Effect<void>,
) {
  const hostResources = yield* HostResources;
  let diskState = INITIAL_DISK_LOW_EPISODE_STATE;

  const handlePressure = Effect.fn("UltraEventTriggers.handlePressure")(function* (
    pressure: HostPressure,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const { next, dispatch } = advanceDiskLowEpisode(diskState, pressure, nowMs);
    diskState = next;
    if (dispatch !== null) {
      yield* triggerEvent(dispatch);
    }
  });

  // Check current pressure once on startup in case disk is already low.
  yield* hostResources.readPressure.pipe(Effect.flatMap(handlePressure), Effect.ignoreCause);

  yield* hostResources.pressure.pipe(
    Stream.runForEach((pressure) => handlePressure(pressure).pipe(Effect.ignoreCause)),
  );
});

export const layerBridge = Layer.effectDiscard(
  Effect.gen(function* () {
    const scheduledTasks = yield* ScheduledTaskService;
    yield* runUltraEventTriggerBridge((dispatch) =>
      scheduledTasks.triggerEvent(dispatch).pipe(Effect.asVoid),
    ).pipe(Effect.forkScoped);
  }),
);
