import type { ThreadId } from "@t3tools/contracts/baseSchemas";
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
  // A scheduled session can later receive an ordinary user turn after a
  // provider switch. Judge the run's first input, never a steer added later.
  // Inline the views so every lookup stays keyed by run or thread and ordinal.
  return sql`EXISTS (
    WITH RECURSIVE runs AS NOT MATERIALIZED (
      SELECT r.*,
        COALESCE(json_extract(r.payload_json, '$.restartContinuationOfRunId'),
          json_extract(r.payload_json, '$.usageLimitContinuationOfRunId'),
          json_extract(r.payload_json, '$.manualContinuationOfRunId')) AS recovery,
        (SELECT prompt.payload_json FROM orchestration_v2_projection_turn_items prompt
         WHERE prompt.thread_id=r.thread_id AND prompt.run_id=r.run_id AND prompt.type IN ('user_message','notification')
         ORDER BY prompt.ordinal LIMIT 1) AS prompt
      FROM orchestration_v2_projection_runs r WHERE r.thread_id=${threadId}
    ), starts AS NOT MATERIALIZED (
      SELECT r.*, initial.message_id AS initial_id, initial.payload_json AS initial,
        json_extract(COALESCE(r.prompt, initial.payload_json), '$.scheduledTaskId') IS NOT NULL AS scheduled,
        -- A non-live answer starts its own run. Trace it to the original request.
        CASE WHEN initial.message_id GLOB 'async-answer:*' THEN (
          SELECT node.run_id FROM orchestration_v2_projection_runtime_requests request
          JOIN orchestration_v2_projection_nodes node
            ON node.thread_id=request.thread_id AND node.node_id=request.node_id
          WHERE request.thread_id=r.thread_id
            AND request.runtime_request_id=substr(initial.message_id, length('async-answer:')+1)
            AND node.run_id<>r.run_id
        ) END AS answered_run
      FROM runs r LEFT JOIN orchestration_v2_projection_messages initial
        ON initial.thread_id=r.thread_id AND initial.message_id=COALESCE(
          json_extract(r.prompt, '$.messageId'), json_extract(r.payload_json,'$.userMessageId'))
    ), lineage(run_id, direct) AS (
      SELECT ${source}, 1
      UNION
      SELECT COALESCE(member.recovery, member.answered_run), lineage.direct
      FROM lineage CROSS JOIN starts member ON member.run_id=lineage.run_id
      UNION
      -- A recovery can start a new provider session or rejoin the main one.
      -- An untagged wake inherits the last recovery or answer in its session.
      -- A rewind can erase that session's only turn but keeps its opener as
      -- provenance. Rewound turns on an established session own nothing.
      SELECT (
        SELECT COALESCE(prior.recovery, prior.answered_run) FROM starts prior
        WHERE prior.provider_thread_id=member.provider_thread_id AND prior.ordinal < member.ordinal
          AND prior.status <> 'queued'
          AND (json_extract(prior.payload_json, '$.startedAt') IS NOT NULL
            OR json_extract(prior.payload_json, '$.restartContinuationOfRunId') IS NOT NULL)
          AND (prior.status <> 'rolled_back' OR prior.ordinal = (
            SELECT first_run_ordinal FROM orchestration_v2_projection_provider_threads
            WHERE thread_id=prior.thread_id AND provider_thread_id=prior.provider_thread_id
          ))
          AND (prior.recovery IS NOT NULL OR json_extract(prior.initial, '$.notification') IS NULL)
        ORDER BY prior.ordinal DESC LIMIT 1
      ), 0 FROM lineage CROSS JOIN starts member ON member.run_id=lineage.run_id
      WHERE member.recovery IS NULL AND json_extract(member.initial, '$.notification') IS NOT NULL
    )
    SELECT 1 FROM lineage origin CROSS JOIN starts ancestor ON ancestor.run_id=origin.run_id
    WHERE ${discarded} ancestor.scheduled OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_threads session
      CROSS JOIN starts opener ON opener.ordinal=session.first_run_ordinal
      WHERE session.provider_thread_id=ancestor.provider_thread_id AND session.thread_id=ancestor.thread_id
        AND opener.ordinal < ancestor.ordinal AND (
          -- A still-running job can wake a session left behind by /clear.
          opener.ordinal < (
            SELECT MAX(cleared.ordinal) FROM starts cleared
            WHERE json_valid(cleared.payload_json) AND json_extract(cleared.payload_json, '$.freshContext') = 1
              AND cleared.status NOT IN ('queued', 'rolled_back')
              AND (cleared.status <> 'cancelled' OR json_extract(cleared.payload_json, '$.startedAt') IS NOT NULL
                OR json_extract(cleared.payload_json, '$.restartContinuationOfRunId') IS NOT NULL)
              AND NOT cleared.scheduled
          ) OR (
            opener.scheduled AND json_extract(opener.payload_json, '$.freshContext') = 1
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_messages
              WHERE thread_id=ancestor.thread_id AND message_id=ancestor.initial_id AND run_id=ancestor.run_id
                AND COALESCE(json_extract(ancestor.prompt, '$.inputIntent'), 'turn_start') IN ('turn_start','queued_turn')
                AND (${directAssignmentMessage(sql)}
                  OR (message_id GLOB 'keep-working:*' AND json_extract(payload_json,'$.createdBy')='agent'
                    AND json_extract(payload_json,'$.creationSource')='server')
                  OR (message_id GLOB 'async-answer:*' AND json_extract(payload_json,'$.createdBy')='user'
                    AND ancestor.answered_run IS NOT NULL))
            )
          )
        )
    )
  )`;
}

// Shared by projection reads and the session check above.
export const directAssignmentMessage = (sql: SqlClient.SqlClient) =>
  sql`role = 'user'
    AND json_extract(payload_json, '$.createdBy') = 'user'
    AND json_extract(payload_json, '$.creationSource') IN ('web', 'mobile')
    AND message_id NOT GLOB 'async-answer:*'
    AND message_id NOT GLOB 'approval-feedback:*'
    AND json_extract(payload_json, '$.scheduledTaskId') IS NULL
    AND json_extract(payload_json, '$.context.guest') IS NULL
    AND json_extract(payload_json, '$.senderThreadId') IS NULL
    AND json_extract(payload_json, '$.linkedSender') IS NULL
    AND json_extract(payload_json, '$.idleCompaction') IS NULL
    AND json_extract(payload_json, '$.workflowScript') IS NOT TRUE
    AND json_extract(payload_json, '$.notification') IS NULL
    AND json_extract(payload_json, '$.delegatedCompletion') IS NULL`;
