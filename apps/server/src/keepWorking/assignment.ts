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
    kind === "review"
      ? sql`(origin.direct AND ancestor.status IN ('rolled_back', 'cancelled', 'queued')) OR`
      : sql``;
  // Keep SQLite's lookups keyed by the lineage row. Reordering these joins
  // can scan every run in the thread for each human message.
  return sql`EXISTS (
    WITH RECURSIVE lineage(run_id, direct) AS (
      SELECT ${source}, 1
      UNION
      SELECT COALESCE(json_extract(parent.payload_json, '$.restartContinuationOfRunId'),
        json_extract(parent.payload_json, '$.usageLimitContinuationOfRunId'),
        json_extract(parent.payload_json, '$.manualContinuationOfRunId')), 1
      FROM lineage JOIN orchestration_v2_projection_runs parent
        ON parent.run_id=lineage.run_id AND parent.thread_id=${threadId}
      WHERE lineage.direct
      UNION
      -- Provider wakes in a scheduled fresh session carry no schedule or restart marker.
      -- Only use the opener to identify a side session, never to inherit its stop state.
      SELECT opener.run_id, 0 FROM lineage
      CROSS JOIN orchestration_v2_projection_runs member
        ON member.run_id=lineage.run_id AND member.thread_id=${threadId}
      CROSS JOIN orchestration_v2_projection_provider_threads session
        ON session.provider_thread_id=member.provider_thread_id AND session.thread_id=member.thread_id
      CROSS JOIN orchestration_v2_projection_runs opener
        ON opener.thread_id=session.thread_id AND opener.ordinal=session.first_run_ordinal
      WHERE lineage.direct AND opener.ordinal < member.ordinal AND json_extract(opener.payload_json, '$.freshContext') = 1
    )
    SELECT 1 FROM lineage origin CROSS JOIN orchestration_v2_projection_runs ancestor
      ON ancestor.run_id=origin.run_id AND ancestor.thread_id=${threadId}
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
