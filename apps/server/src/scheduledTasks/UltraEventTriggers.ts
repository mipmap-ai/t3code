import type { ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { HostPressure } from "@t3tools/contracts/resourceTelemetry";
import {
  DEFAULT_EVENT_COOLDOWN_SECONDS,
  type ScheduledTaskEventSchedule,
  type UltraBotEventType,
} from "@t3tools/contracts/scheduledTask";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import type { CloudEvent } from "./UltraBotCloud.ts";
import { ScheduledTaskService } from "./ScheduledTaskService.ts";

const GIT_REF_POLL_INTERVAL = Duration.seconds(60);

export interface UltraBotEventDispatch {
  readonly event: UltraBotEventType;
  readonly episodeKey: string;
  readonly projectId?: ProjectId;
  readonly ref?: string;
  readonly details?: string;
  readonly observation?: CloudEvent;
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

export function formatEventDetails(event: CloudEvent): string {
  if (event.type === "git.remote_ref.updated") {
    return [
      `Event: ${event.type}`,
      `Ref: ${event.ref}`,
      `Previous SHA: ${event.previousSha}`,
      `New SHA: ${event.sha}`,
    ].join("\n");
  }
  const parts = [`Event: host.disk.low`, `Level: ${event.level}`];
  if (event.freeBytes !== null) parts.push(`Free space: ~${formatGiB(event.freeBytes)}`);
  if (event.recoveryBytes !== null && event.recoveryBytes > 0) {
    parts.push(`Needed to clear warning: ~${formatGiB(event.recoveryBytes)}`);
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
  const observation: CloudEvent = {
    type: "host.disk.low",
    startedAt,
    level: pressure.disk,
    freeBytes: pressure.diskFreeBytes,
    recoveryBytes: pressure.diskRecoveryBytes ?? null,
  };
  const episodeKey = `host.disk.low:${startedAt}`;
  return {
    next: { activeEpisodeKey: episodeKey },
    dispatch: {
      event: "host.disk.low",
      episodeKey,
      observation,
      details: formatEventDetails(observation),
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

export function parseGitLsRemoteSha(stdout: string): string | null {
  const firstLine = stdout.trim().split("\n")[0];
  if (!firstLine) return null;
  const sha = firstLine.split(/\s+/)[0];
  return sha && /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
}

export function advanceGitRemoteRefState(
  seen: ReadonlyMap<string, string>,
  input: {
    readonly projectId: ProjectId;
    readonly ref: string;
    readonly sha: string;
  },
): {
  readonly next: Map<string, string>;
  readonly dispatch: UltraBotEventDispatch | null;
} {
  const key = `${input.projectId}\0${input.ref}`;
  const prevSha = seen.get(key);
  const next = new Map(seen);
  next.set(key, input.sha);
  // First observation records baseline so server restarts do not trigger spurious runs.
  if (prevSha === undefined || prevSha === input.sha) {
    return { next, dispatch: null };
  }
  const observation: CloudEvent = {
    type: "git.remote_ref.updated",
    ref: input.ref,
    previousSha: prevSha,
    sha: input.sha,
  };
  return {
    next,
    dispatch: {
      event: "git.remote_ref.updated",
      projectId: input.projectId,
      ref: input.ref,
      episodeKey: `git.remote_ref.updated:${input.projectId}:${input.ref}:${input.sha}`,
      observation,
      details: formatEventDetails(observation),
    },
  };
}

const pollGitRemoteRefs = Effect.fn("UltraEventTriggers.pollGitRemoteRefs")(function* (seenRef: {
  current: Map<string, string>;
}) {
  const scheduledTasks = yield* ScheduledTaskService;
  const projectStore = yield* ProjectStoreV2;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { tasks } = yield* scheduledTasks.list();
  const targets = new Map<string, { readonly projectId: ProjectId; readonly ref: string }>();
  for (const task of tasks) {
    if (
      !task.enabled ||
      task.schedule.type !== "event" ||
      task.schedule.event !== "git.remote_ref.updated"
    ) {
      continue;
    }
    const ref = task.schedule.ref ?? "HEAD";
    targets.set(`${task.projectId}\0${ref}`, { projectId: task.projectId, ref });
  }
  if (targets.size === 0) return;

  const projectIds = [...new Set([...targets.values()].map((t) => t.projectId))];
  const projects = yield* projectStore.list({ projectIds });
  const rootByProject = new Map(projects.map((p) => [p.projectId, p.workspaceRoot]));

  for (const target of targets.values()) {
    const cwd = rootByProject.get(target.projectId);
    if (!cwd) continue;
    const stdout = yield* spawner
      .string(ChildProcess.make("git", ["ls-remote", "origin", target.ref], { cwd }))
      .pipe(
        Effect.timeout("10 seconds"),
        Effect.catchCause(() => Effect.succeed("")),
      );
    const sha = parseGitLsRemoteSha(stdout);
    if (!sha) continue;
    const { next, dispatch } = advanceGitRemoteRefState(seenRef.current, {
      projectId: target.projectId,
      ref: target.ref,
      sha,
    });
    seenRef.current = next;
    if (dispatch !== null) {
      yield* scheduledTasks.triggerEvent(dispatch).pipe(Effect.ignoreCause);
    }
  }
});

export const layerBridge = Layer.effectDiscard(
  Effect.gen(function* () {
    const scheduledTasks = yield* ScheduledTaskService;
    yield* runUltraEventTriggerBridge((dispatch) =>
      scheduledTasks.triggerEvent(dispatch).pipe(Effect.asVoid),
    ).pipe(Effect.forkScoped);

    const seenGitRefs = { current: new Map<string, string>() };
    yield* pollGitRemoteRefs(seenGitRefs).pipe(
      Effect.ignoreCause,
      Effect.repeat(Schedule.spaced(GIT_REF_POLL_INTERVAL)),
      Effect.forkScoped,
    );
  }),
);
