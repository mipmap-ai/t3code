import { canonicalJsonDigest, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { directAssignmentMessage, outsideAssignment } from "./assignment.ts";

const split = "Ultra · Keep working\nDelegate independent parts in parallel";
const integrate = "Ultra · Keep working\nIntegrate the collected worker results";
const maxTurns = 64;
const maxTasks = 32;

type Status = "none" | "partial" | "failed" | "ready" | "integrated" | "unavailable";

function summary(status: Status, receipts: unknown, collected = 0) {
  const evidence: readonly string[] =
    status === "none"
      ? []
      : [`Delegated work · ${status} · ${collected} distinct worker results collected`];
  return {
    status,
    evidence,
    fingerprint: canonicalJsonDigest([status, receipts]),
  };
}

export const collectHandoffs = Effect.fn("KeepWorking.collectHandoffs")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  firstOrdinal: number,
  lastOrdinal: number,
  generation: string,
) {
  if (firstOrdinal >= lastOrdinal) return summary("none", []);
  const prefix = `keep-working:${generation}:`;
  const turns = yield* sql<{
    id: string;
    ordinal: number;
    started: string;
    action: "split" | "integrate" | "continue";
    parent: string | null;
  }>`
    WITH boundary AS (
      SELECT COALESCE(MAX(d.ordinal), ${firstOrdinal}) AS floor
      FROM orchestration_v2_projection_runs d
      WHERE d.thread_id=${threadId} AND d.ordinal BETWEEN ${firstOrdinal + 1} AND ${lastOrdinal}
        AND d.status NOT IN ('queued','rolled_back','cancelled')
        AND json_extract(d.payload_json, '$.startedAt') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages
          WHERE thread_id=d.thread_id AND run_id=d.run_id AND ${directAssignmentMessage(sql)}
        )
        AND NOT ${outsideAssignment(sql, threadId, sql`d.run_id`, "instruction")}
    ), eligible AS (
      SELECT r.run_id AS id, r.ordinal, json_extract(r.payload_json, '$.startedAt') AS started,
        CASE WHEN source.run_id IS NULL THEN 'continue'
          WHEN instr(json_extract(m.payload_json, '$.text'), ${split})=1 THEN 'split'
          WHEN instr(json_extract(m.payload_json, '$.text'), ${integrate})=1 THEN 'integrate'
          ELSE 'continue' END AS action,
        json_extract(m.payload_json, '$.delegatedCompletion.parentRunId') AS parent
      FROM boundary CROSS JOIN orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_messages m ON m.thread_id=r.thread_id AND m.run_id=r.run_id
        AND m.message_id=COALESCE((
          SELECT json_extract(prompt.payload_json, '$.messageId')
          FROM orchestration_v2_projection_turn_items prompt
          WHERE prompt.thread_id=r.thread_id AND prompt.run_id=r.run_id
            AND prompt.type IN ('user_message','notification') ORDER BY prompt.ordinal LIMIT 1
        ), json_extract(r.payload_json, '$.userMessageId'))
      LEFT JOIN orchestration_v2_projection_runs source ON source.thread_id=r.thread_id
        AND source.run_id=substr(m.message_id, length(${prefix})+1)
        AND m.message_id=${prefix} || source.run_id
        AND source.ordinal BETWEEN boundary.floor AND r.ordinal-1 AND source.status IN ('completed','failed')
      WHERE r.thread_id=${threadId} AND r.ordinal BETWEEN boundary.floor+1 AND ${lastOrdinal}
        AND r.status='completed' AND started IS NOT NULL AND m.role='user'
        AND json_extract(m.payload_json, '$.createdBy')='agent'
        AND json_extract(m.payload_json, '$.creationSource')='server'
        AND (source.run_id IS NOT NULL OR parent IS NOT NULL)
        AND NOT ${outsideAssignment(sql, threadId, sql`r.run_id`, "review")}
    )
    SELECT * FROM eligible WHERE ordinal >= (SELECT MAX(ordinal) FROM eligible WHERE action='split')
    ORDER BY ordinal LIMIT ${maxTurns + 1}`;
  const start = turns[0];
  if (!start) return summary("none", []);
  if (turns.length > maxTurns) return summary("partial", turns);
  const owners = new Map<string, number>();
  for (const turn of turns) {
    if (turn.parent && !owners.has(turn.parent)) continue;
    owners.set(turn.id, turn.ordinal);
  }
  const ids = [...owners.keys()];

  // task_status (including a terminal wait) stamps the observing run. A delivered
  // wake can carry only a reference on Codex or when the inline byte budget ran out.
  const tasks = yield* sql<{
    id: string;
    owner: string;
    child: string | null;
    status: string;
    delivery: string | null;
    observer: string | null;
    wake: number | null;
    completed: string | null;
    updated: string;
    result: string | null;
    resultLength: number | null;
  }>`
    SELECT t.subagent_id AS id, t.run_id AS owner,
      COALESCE(t.child_thread_id, json_extract(t.payload_json, '$.remoteChild.environmentId')
        || ':' || json_extract(t.payload_json, '$.remoteChild.threadId')) AS child,
      t.status, t.completed_at AS completed, t.updated_at AS updated,
      t.completion_delivery_state AS delivery,
      json_extract(t.payload_json, '$.completionDelivery.observedByRunId') AS observer,
      length(json_extract(t.payload_json, '$.result')) AS resultLength,
      substr(json_extract(t.payload_json, '$.result'), 1, 16000) AS result,
      CASE WHEN t.completion_delivery_state='delivered' THEN (
        SELECT MIN(w.ordinal) FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_runs w ON w.run_id=m.run_id AND w.thread_id=m.thread_id
        JOIN orchestration_v2_projection_provider_threads p
          ON p.provider_thread_id=w.provider_thread_id AND p.thread_id=w.thread_id
        WHERE m.thread_id=t.thread_id AND m.run_id IN ${sql.in(ids)} AND p.driver<>'codex'
          AND m.role='user' AND json_extract(m.payload_json, '$.createdBy')='agent'
          AND json_extract(m.payload_json, '$.creationSource')='server'
          AND json_extract(m.payload_json, '$.delegatedCompletion.parentRunId')=t.run_id
          AND t.subagent_id IN (SELECT value FROM json_each(m.payload_json, '$.delegatedCompletion.taskIds'))
          AND instr(json_extract(m.payload_json, '$.text'),
            'Delegated task ' || t.subagent_id ||
            COALESCE(' (' || json_extract(t.payload_json, '$.title') || ')', '') ||
            COALESCE(' in child thread ' || t.child_thread_id, '') ||
            ' [completed]:' || char(10) || json_extract(t.payload_json, '$.result'))>0
      ) END AS wake
    FROM orchestration_v2_projection_subagents t
    WHERE t.thread_id=${threadId} AND t.run_id IN ${sql.in(ids)} AND t.origin='app_owned'
      AND json_extract(t.payload_json, '$.createdBy')='agent'
    ORDER BY t.subagent_id LIMIT ${maxTasks + 1}`;
  const receipts = [turns, tasks];
  if (!tasks.length) return summary("unavailable", receipts);
  const children = new Set<string>();
  let latest = start.ordinal;
  let missing = false;
  let failed = false;
  for (const task of tasks) {
    if (
      ["failed", "cancelled", "interrupted"].includes(task.status) ||
      task.delivery === "disposed"
    ) {
      failed = true;
      continue;
    }
    const observed =
      task.delivery === "acknowledged" && task.observer ? owners.get(task.observer) : task.wake;
    if (
      task.status !== "completed" ||
      !task.child ||
      !task.completed ||
      !task.result?.trim() ||
      task.result.includes("Child task completed without an assistant result.") ||
      observed == null ||
      observed < owners.get(task.owner)!
    ) {
      missing = true;
      continue;
    }
    latest = Math.max(latest, observed);
    children.add(task.child);
  }
  if (failed) return summary("failed", receipts, children.size);
  if (tasks.length > maxTasks || children.size < 2 || missing)
    return summary("partial", receipts, children.size);
  const integrated = turns.some(
    (turn) =>
      turn.action === "integrate" &&
      turn.ordinal > latest &&
      tasks.every((task) => task.updated <= turn.started),
  );
  return summary(integrated ? "integrated" : "ready", receipts, children.size);
});
