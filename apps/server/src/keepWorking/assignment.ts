import type { ThreadId } from "@t3tools/contracts";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

// A steering restart can change userMessageId. As in scheduledRunTaskId, the
// first prompt owns the run. Follow recovery runs back to that original session.
export function outsideAssignment(
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  source: Statement.Fragment,
  kind: "instruction" | "review",
) {
  // A genuine human steer on a restarted run survives its cancelled parent.
  // ProjectionStore already excludes discarded instructions on the run itself.
  const discarded =
    kind === "review" ? sql`ancestor.status IN ('rolled_back', 'cancelled', 'queued') OR` : sql``;
  return sql`EXISTS (
    WITH RECURSIVE lineage(run_id) AS (
      SELECT ${source}
      UNION
      SELECT COALESCE(json_extract(parent.payload_json, '$.restartContinuationOfRunId'),
        json_extract(parent.payload_json, '$.usageLimitContinuationOfRunId'),
        json_extract(parent.payload_json, '$.manualContinuationOfRunId'))
      FROM lineage JOIN orchestration_v2_projection_runs parent
        ON parent.run_id=lineage.run_id AND parent.thread_id=${threadId}
    )
    SELECT 1 FROM lineage JOIN orchestration_v2_projection_runs ancestor
      ON ancestor.run_id=lineage.run_id AND ancestor.thread_id=${threadId}
    WHERE ${discarded} COALESCE(
      (SELECT json_extract(prompt.payload_json, '$.scheduledTaskId') IS NOT NULL
       FROM orchestration_v2_projection_turn_items prompt
       WHERE prompt.thread_id=${threadId} AND prompt.run_id=ancestor.run_id AND prompt.type='user_message'
       ORDER BY prompt.ordinal LIMIT 1),
      (SELECT json_extract(initial.payload_json, '$.scheduledTaskId') IS NOT NULL
       FROM orchestration_v2_projection_messages initial
       WHERE initial.thread_id=${threadId} AND initial.message_id=json_extract(ancestor.payload_json,'$.userMessageId')),
      0
    )
  )`;
}
