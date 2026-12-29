import {
  DEFAULT_EVENT_COOLDOWN_SECONDS,
  type HostPressure,
  type ProjectId,
  type ScheduledTaskEventSchedule,
  type ScheduledTaskId,
  type UltraBotEventType,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import * as DiskLowSpell from "../resourceTelemetry/DiskLowSpell.ts";
import { HostResources, type HostPressureReading } from "../resourceTelemetry/HostResources.ts";
import type { CloudEvent } from "./UltraBotCloud.ts";
import { ScheduledTaskService } from "./ScheduledTaskService.ts";

const GIT_REF_POLL_INTERVAL = Duration.seconds(60);
const DISK_WAKE_RETRY_INTERVAL = Duration.seconds(60);

export interface UltraBotEventDispatch {
  readonly event: UltraBotEventType;
  readonly episodeKey: string;
  readonly projectId?: ProjectId;
  readonly ref?: string;
  readonly details?: string;
  readonly observation?: CloudEvent;
  /**
   * Set when the sender keeps offering the event until every trigger has taken it. A trigger is
   * recorded only once its run launched, or its report was stored for the control plane.
   */
  readonly wakes?: {
    readonly isOwed: (taskId: ScheduledTaskId) => boolean;
    readonly record: (taskId: ScheduledTaskId) => Effect.Effect<void>;
  };
}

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

const DISK_LOW_RANK = { elevated: 1, severe: 2 } as const;

/** `HostResources` applies the recovery margin, so "none" from a real reading ends the spell. */
function advanceDiskLowSpell(
  spell: DiskLowSpell.DiskLowSpell | null,
  pressure: HostPressureReading,
  nowMs: number,
): DiskLowSpell.DiskLowSpell | null {
  if (pressure.disk === "none") return pressure.diskUnread ? spell : null;
  if (spell?.level === pressure.disk) return spell;
  return {
    startedAt: spell?.startedAt ?? nowMs,
    level: pressure.disk,
    severeAt: spell?.severeAt ?? (pressure.disk === "severe" ? nowMs : null),
    woken: spell?.woken ?? {},
  };
}

/** A trigger is owed one wake per spell, and one more if the spell later turns severe. */
function isDiskLowWakeOwed(spell: DiskLowSpell.DiskLowSpell, taskId: ScheduledTaskId) {
  const woken = spell.woken[taskId];
  return woken === undefined || DISK_LOW_RANK[spell.level] > DISK_LOW_RANK[woken];
}

function diskLowDispatch(
  spell: DiskLowSpell.DiskLowSpell,
  pressure: HostPressure,
): UltraBotEventDispatch {
  // The control plane drops a second report with the same start, so severe reports its own.
  const startedAt = (spell.level === "severe" ? spell.severeAt : null) ?? spell.startedAt;
  const observation: CloudEvent = {
    type: "host.disk.low",
    startedAt,
    level: spell.level,
    freeBytes: pressure.diskFreeBytes,
    recoveryBytes: pressure.diskRecoveryBytes ?? null,
  };
  return {
    event: "host.disk.low",
    episodeKey: `host.disk.low:${startedAt}`,
    observation,
    details: formatEventDetails(observation),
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
    lastTriggeredAtMs: (taskId: ScheduledTaskId) => states.get(taskId)?.lastTriggeredAtMs ?? null,
    /** Lets a failed wake be offered again, once the cooldown has passed. */
    forgetEpisode(taskId: ScheduledTaskId, episodeKey: string) {
      const state = states.get(taskId);
      if (state?.lastEpisodeKey === episodeKey) {
        states.set(taskId, { ...state, lastEpisodeKey: null });
      }
    },
    clear(taskId: ScheduledTaskId) {
      states.delete(taskId);
    },
  };
}

export const runDiskLowBridge = Effect.fn("UltraEventTriggers.runDiskLowBridge")(function* (
  triggerEvent: (dispatch: UltraBotEventDispatch) => Effect.Effect<unknown>,
) {
  const hostResources = yield* HostResources;
  let spell = yield* DiskLowSpell.read;
  let saved = spell;
  const saveLock = yield* Semaphore.make(1);

  // A full disk can refuse the write. Every reading tries again while the file is out of date.
  const save = saveLock.withPermits(1)(
    Effect.suspend(() => {
      const next = spell;
      if (next === saved) return Effect.void;
      return DiskLowSpell.write(next).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            saved = next;
          }),
        ),
        Effect.catch((error) =>
          Effect.logWarning("Could not save the low disk spell", { reason: error._tag }),
        ),
      );
    }),
  );
  const context = yield* Effect.context<Effect.Services<typeof save>>();
  const saveSpell = save.pipe(Effect.provideContext(context));

  const handlePressure = Effect.fnUntraced(function* (
    pressure: HostPressureReading,
    retry: boolean,
  ) {
    const previous = spell;
    const current = advanceDiskLowSpell(previous, pressure, yield* Clock.currentTimeMillis);
    spell = current;
    // Saved before the wake: if the server dies in between, the repeat carries the same start.
    yield* saveSpell;
    if (current === null || pressure.disk === "none") return;
    if (current === previous && !retry) return;
    yield* triggerEvent({
      ...diskLowDispatch(current, pressure),
      wakes: {
        isOwed: (taskId) => spell !== null && isDiskLowWakeOwed(spell, taskId),
        record: (taskId) =>
          Effect.suspend(() => {
            // The run may launch after the spell it was woken for has ended.
            if (spell?.startedAt !== current.startedAt) return Effect.void;
            if (spell.woken[taskId] === "severe") return Effect.void;
            spell = { ...spell, woken: { ...spell.woken, [taskId]: current.level } };
            return saveSpell;
          }),
      },
    });
  });

  yield* Stream.merge(
    hostResources.pressure.pipe(Stream.map((pressure) => ({ pressure, retry: false }))),
    Stream.fromEffectSchedule(
      hostResources.readPressure,
      Schedule.spaced(DISK_WAKE_RETRY_INTERVAL),
    ).pipe(Stream.map((pressure) => ({ pressure, retry: true }))),
  ).pipe(
    Stream.runForEach(({ pressure, retry }) =>
      handlePressure(pressure, retry).pipe(Effect.ignoreCause),
    ),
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
    yield* runDiskLowBridge(scheduledTasks.triggerEvent).pipe(Effect.forkScoped);

    const seenGitRefs = { current: new Map<string, string>() };
    yield* pollGitRemoteRefs(seenGitRefs).pipe(
      Effect.ignoreCause,
      Effect.repeat(Schedule.spaced(GIT_REF_POLL_INTERVAL)),
      Effect.forkScoped,
    );
  }),
);
