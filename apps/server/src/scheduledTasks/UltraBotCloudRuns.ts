import type { MessageId, ScheduledTaskId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { HELD_OCCURRENCE_ERROR, taskError } from "./ScheduledTaskService.ts";
import type { CloudDispatchFence } from "./UltraBotCloudFence.ts";

interface CloudRunsHost {
  readonly notifyChanged: Effect.Effect<void>;
}

/** The parts of `runTask` that only a run timed by the cloud needs. */
export const make = Effect.fnUntraced(function* (host: CloudRunsHost) {
  const sql = yield* SqlClient.SqlClient;

  /** Leaves an unfinished previous occurrence alone and returns why this one was skipped. */
  const skipOccurrence = Effect.fnUntraced(function* (
    active: ScheduledTask,
    state: "queued" | "held" | "awaiting",
    startedAtIso: string,
    fence: CloudDispatchFence,
  ) {
    yield* fence.verifyBeforeCommit;
    yield* Effect.logInfo("Skipping schedule task run", {
      taskId: active.id,
      reason:
        state === "awaiting"
          ? "previous occurrence still awaiting background work"
          : "previous occurrence still queued",
    });
    if (state === "held") {
      const updated = yield* sql`
        UPDATE scheduled_tasks
        SET updated_at = ${startedAtIso},
            last_run_status = CASE
              WHEN last_run_status IS ${active.lastRunStatus}
                AND last_run_error IS ${active.lastRunError}
              THEN 'failed' ELSE last_run_status END,
            last_run_error = CASE
              WHEN last_run_status IS ${active.lastRunStatus}
                AND last_run_error IS ${active.lastRunError}
              THEN ${HELD_OCCURRENCE_ERROR} ELSE last_run_error END
        WHERE task_id = ${active.id}
          AND last_run_at IS ${active.lastRunAt}
        RETURNING task_id
      `.pipe(Effect.orElseSucceed(() => []));
      if (updated.length > 0) yield* host.notifyChanged;
      return HELD_OCCURRENCE_ERROR;
    }
    return state === "awaiting"
      ? "Previous occurrence is still awaiting background work."
      : "Previous occurrence is still queued.";
  });

  /** The run an earlier attempt at the same cloud dispatch already started. */
  const findPriorRun = (taskId: ScheduledTaskId, messageId: MessageId) =>
    sql<{ thread_id: ThreadId }>`
      SELECT thread_id FROM ultra_bot_runs WHERE message_id = ${messageId} AND run_id <> ''
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows[0]),
      Effect.mapError((cause) =>
        taskError("Could not inspect prior cloud Bot run.", { taskId, cause }),
      ),
    );

  return { skipOccurrence, findPriorRun };
});
