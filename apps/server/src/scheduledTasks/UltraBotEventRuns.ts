import {
  DEFAULT_EVENT_COOLDOWN_SECONDS,
  type ScheduledTask,
  type ScheduledTaskError,
  type ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { localNow, type ScheduledTaskService } from "./ScheduledTaskService.ts";
import * as UltraBotCloud from "./UltraBotCloud.ts";
import type { UltraBotStore } from "./UltraBots.ts";
import { createEventTriggerGuardStore, type UltraBotEventDispatch } from "./UltraEventTriggers.ts";

interface Host {
  readonly bots: UltraBotStore;
  readonly listRows: () => Effect.Effect<
    ReadonlyArray<ScheduledTask>,
    ScheduledTaskError | SqlError.SqlError
  >;
  readonly findTask: (
    id: ScheduledTaskId,
  ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
  readonly runTask: (
    task: ScheduledTask,
    trigger: "event",
    webhook: undefined,
    slot: undefined,
    cloudDispatch: undefined,
    eventDetails: string | undefined,
  ) => Effect.Effect<
    { readonly threadId: ThreadId | null; readonly dispatchFailed: boolean },
    { readonly _tag: string }
  >;
}

/** Runs event triggers, and holds the delayed runs that pausing, editing or deleting must cancel. */
export const make = Effect.fnUntraced(function* (host: Host) {
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  const cloud = yield* UltraBotCloud.UltraBotCloud;
  const eventTriggerGuards = createEventTriggerGuardStore();
  const runningEventTaskIds = new Set<ScheduledTaskId>();
  const pendingDelayedEventFibers = new Map<
    ScheduledTaskId,
    { readonly fiber: Fiber.Fiber<void, never>; readonly botId: string | undefined }
  >();

  const cancel = Effect.fnUntraced(function* (taskId: ScheduledTaskId, clearGuards = false) {
    const pending = pendingDelayedEventFibers.get(taskId);
    if (pending !== undefined) {
      pendingDelayedEventFibers.delete(taskId);
      yield* Fiber.interrupt(pending.fiber);
    }
    if (clearGuards || pending !== undefined) {
      eventTriggerGuards.clear(taskId);
    }
  });

  const cancelForBot = Effect.fnUntraced(function* (botId: string, clearGuards = false) {
    const matching: Array<ScheduledTaskId> = [];
    for (const [taskId, pending] of pendingDelayedEventFibers) {
      if (pending.botId === botId) matching.push(taskId);
    }
    for (const taskId of matching) {
      yield* cancel(taskId, clearGuards);
    }
  });

  const runEvent = (task: ScheduledTask, dispatch: UltraBotEventDispatch) =>
    host.runTask(task, "event", undefined, undefined, undefined, dispatch.details).pipe(
      Effect.map((run) => run.threadId !== null && !run.dispatchFailed),
      Effect.catchCause(() => Effect.succeed(false)),
      Effect.flatMap((launched) => {
        if (dispatch.wakes === undefined) return Effect.void;
        if (launched) return dispatch.wakes.record(task.id);
        return Effect.sync(() => eventTriggerGuards.forgetEpisode(task.id, dispatch.episodeKey));
      }),
      Effect.ensuring(
        Effect.sync(() => {
          runningEventTaskIds.delete(task.id);
        }),
      ),
    );

  /** The control plane discards a report it gets within the cooldown, so an owed one waits here. */
  const cloudCoolingDown = (task: ScheduledTask, cooldownSeconds: number, nowMs: number) => {
    const cooldownStart = nowMs - cooldownSeconds * 1000;
    const lastTriggeredAtMs = eventTriggerGuards.lastTriggeredAtMs(task.id);
    return (
      (lastTriggeredAtMs !== null && lastTriggeredAtMs > cooldownStart) ||
      (task.lastRunAt !== null && Date.parse(task.lastRunAt) > cooldownStart)
    );
  };

  const triggerEvent: ScheduledTaskService["Service"]["triggerEvent"] = Effect.fn(
    "ScheduledTaskService.triggerEvent",
  )(function* (dispatch) {
    const nowMs = DateTime.toEpochMillis(yield* localNow);
    const rows = yield* host.listRows().pipe(Effect.catchCause(() => Effect.succeed([])));
    let triggered = 0;
    let skipped = 0;
    for (const task of rows) {
      if (
        !task.enabled ||
        task.schedule.type !== "event" ||
        task.schedule.event !== dispatch.event
      ) {
        continue;
      }
      if (dispatch.projectId !== undefined && task.projectId !== dispatch.projectId) {
        continue;
      }
      if (dispatch.ref !== undefined && (task.schedule.ref ?? "HEAD") !== dispatch.ref) {
        continue;
      }
      if (dispatch.wakes?.isOwed(task.id) === false) {
        skipped += 1;
        continue;
      }
      if (task.botId !== undefined) {
        const binding = yield* host.bots.load(task.botId).pipe(Effect.orElseSucceed(() => null));
        if (!binding?.bot.enabled) {
          skipped += 1;
          continue;
        }
        if (binding.bot.cloudMode !== undefined) {
          if (!cloud || !dispatch.observation) {
            skipped += 1;
            continue;
          }
          const cooldownSeconds = task.schedule.cooldownSeconds ?? DEFAULT_EVENT_COOLDOWN_SECONDS;
          if (dispatch.wakes !== undefined && cloudCoolingDown(task, cooldownSeconds, nowMs)) {
            skipped += 1;
            continue;
          }
          // Persist only the latest observation while offline. A poll may finish after a newer event
          // arrives. An owed wake is offered again, so it waits for an unsent report instead.
          const pending = UltraBotCloud.encodePendingEvent({
            event: dispatch.observation,
            observedAt: nowMs,
          });
          const updated = yield* sql`UPDATE scheduled_tasks SET pending_cloud_event = ${pending}
            WHERE task_id = ${task.id} AND bot_id = ${task.botId} AND created_at = ${task.createdAt}
              AND updated_at = ${task.updatedAt} AND enabled = 1
              AND (pending_cloud_event IS NULL OR ${dispatch.wakes === undefined ? 1 : 0} = 1)
              AND EXISTS (
                SELECT 1 FROM ultra_bots WHERE id = ${task.botId}
                AND json_extract(definition, '$.enabled') = 1
                AND json_extract(definition, '$.cloudMode') = ${binding.bot.cloudMode}
              ) RETURNING task_id`.pipe(Effect.orElseSucceed(() => []));
          if (updated.length) {
            triggered += 1;
            if (dispatch.wakes !== undefined) {
              eventTriggerGuards.recordDispatched(task.id, dispatch.episodeKey, nowMs);
              yield* dispatch.wakes.record(task.id);
            }
          } else skipped += 1;
          continue;
        }
      }
      const decision = eventTriggerGuards.check({
        taskId: task.id,
        schedule: task.schedule,
        episodeKey: dispatch.episodeKey,
        isRunning:
          task.lastRunStatus === "running" ||
          runningEventTaskIds.has(task.id) ||
          pendingDelayedEventFibers.has(task.id),
        nowMs,
      });
      if (!decision.allow) {
        skipped += 1;
        continue;
      }
      eventTriggerGuards.recordDispatched(task.id, dispatch.episodeKey, nowMs);
      triggered += 1;
      const delaySeconds = task.schedule.delaySeconds ?? 0;
      if (delaySeconds <= 0) {
        runningEventTaskIds.add(task.id);
        yield* runEvent(task, dispatch).pipe(Effect.forkIn(scope));
        continue;
      }
      // Pending event delays live in memory and are cancelled on server shutdown/restart.
      const delayedTaskId = task.id;
      let delayedFiber: Fiber.Fiber<void, never> | undefined;
      const delayedRun = Effect.gen(function* () {
        yield* Effect.sleep(Duration.seconds(delaySeconds));
        const latest = yield* host
          .findTask(delayedTaskId)
          .pipe(Effect.catchCause(() => Effect.succeed(null)));
        if (
          latest === null ||
          !latest.enabled ||
          latest.schedule.type !== "event" ||
          latest.schedule.event !== dispatch.event ||
          (dispatch.projectId !== undefined && latest.projectId !== dispatch.projectId) ||
          (dispatch.ref !== undefined && (latest.schedule.ref ?? "HEAD") !== dispatch.ref) ||
          latest.lastRunStatus === "running" ||
          runningEventTaskIds.has(delayedTaskId)
        ) {
          if (dispatch.wakes !== undefined) {
            eventTriggerGuards.forgetEpisode(delayedTaskId, dispatch.episodeKey);
          }
          return;
        }
        // Release pending-wait handle before runTask starts so pause/edit/delete
        // cannot interrupt an already-started run mid-send.
        if (pendingDelayedEventFibers.get(delayedTaskId)?.fiber === delayedFiber) {
          pendingDelayedEventFibers.delete(delayedTaskId);
        }
        const fireNowMs = DateTime.toEpochMillis(yield* localNow);
        eventTriggerGuards.recordDispatched(delayedTaskId, dispatch.episodeKey, fireNowMs);
        runningEventTaskIds.add(delayedTaskId);
        yield* runEvent(latest, dispatch);
      });
      delayedFiber = yield* delayedRun.pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (pendingDelayedEventFibers.get(delayedTaskId)?.fiber === delayedFiber) {
              pendingDelayedEventFibers.delete(delayedTaskId);
            }
          }),
        ),
        Effect.forkIn(scope),
      );
      pendingDelayedEventFibers.set(delayedTaskId, {
        fiber: delayedFiber,
        botId: task.botId,
      });
    }
    return { triggered, skipped };
  });

  return { triggerEvent, cancel, cancelForBot };
});
