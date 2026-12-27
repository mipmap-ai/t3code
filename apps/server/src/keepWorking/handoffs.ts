import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { outsideAssignment } from "./assignment.ts";

const split = "Ultra · Keep working\nDelegate independent parts in parallel";
const integrate = "Ultra · Keep working\nIntegrate the collected worker results";
const recover = "Ultra · Keep working\nRecover the missing worker results";
const maxTurns = 64;
const maxTasks = 32;

type Status = "none" | "partial" | "failed" | "ready" | "integrated" | "recovered" | "unavailable";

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
) {
  if (firstOrdinal >= lastOrdinal) return summary("none", []);
  // Dispatch races rotate the generation. The stamped source run and the caller's
  // assignment window survive those retries, including direct "Continue" turns.
  const key = sql`substr(m.message_id, length('keep-working:')+1)`;
  const turns = yield* sql<{
    id: string;
    ordinal: number;
    started: string;
    finished: string | null;
    action: "split" | "integrate" | "recover" | "continue";
    parent: string | null;
  }>`
    WITH eligible AS (
      SELECT r.run_id AS id, r.ordinal, r.completed_at AS finished,
        json_extract(r.payload_json, '$.startedAt') AS started,
        CASE WHEN source.run_id IS NULL THEN 'continue'
          WHEN instr(json_extract(m.payload_json, '$.text'), ${split})=1 THEN 'split'
          WHEN r.status='failed' THEN 'continue'
          WHEN instr(json_extract(m.payload_json, '$.text'), ${integrate})=1 THEN 'integrate'
          WHEN instr(json_extract(m.payload_json, '$.text'), ${recover})=1 THEN 'recover'
          ELSE 'continue' END AS action,
        json_extract(m.payload_json, '$.delegatedCompletion.parentRunId') AS parent
      FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_messages m ON m.thread_id=r.thread_id AND m.run_id=r.run_id
        AND m.message_id=COALESCE((
          SELECT json_extract(prompt.payload_json, '$.messageId')
          FROM orchestration_v2_projection_turn_items prompt
          WHERE prompt.thread_id=r.thread_id AND prompt.run_id=r.run_id
            AND prompt.type IN ('user_message','notification') ORDER BY prompt.ordinal LIMIT 1
        ), json_extract(r.payload_json, '$.userMessageId'))
      LEFT JOIN orchestration_v2_projection_runs source ON source.thread_id=r.thread_id
        AND m.message_id GLOB 'keep-working:*' AND instr(${key}, ':')>1
        AND source.run_id=substr(${key}, instr(${key}, ':')+1)
        AND source.ordinal BETWEEN ${firstOrdinal} AND r.ordinal-1 AND source.status IN ('completed','failed')
      WHERE r.thread_id=${threadId} AND r.ordinal BETWEEN ${firstOrdinal + 1} AND ${lastOrdinal}
        AND r.status IN ('completed','failed') AND started IS NOT NULL AND m.role='user'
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
  // Acknowledging an inline result replaces the delivery stamp. Keep the earlier
  // proof only when the wake still contains this exact result for this task.
  const separator = "\n\nDelegated task ";
  const tasks = yield* sql<{
    id: string;
    owner: string;
    child: string | null;
    status: OrchestrationV2Subagent["status"];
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
      CASE WHEN t.completion_delivery_state IN ('delivered','acknowledged') THEN (
        SELECT MIN(w.ordinal) FROM orchestration_v2_projection_messages m
        JOIN orchestration_v2_projection_runs w ON w.run_id=m.run_id AND w.thread_id=m.thread_id
        JOIN orchestration_v2_projection_provider_threads p
          ON p.provider_thread_id=w.provider_thread_id AND p.thread_id=w.thread_id
        WHERE m.thread_id=t.thread_id AND m.run_id IN ${sql.in(ids)} AND p.driver<>'codex'
          AND w.status='completed' AND t.completed_at<=json_extract(w.payload_json, '$.startedAt')
          AND m.role='user' AND json_extract(m.payload_json, '$.createdBy')='agent'
          AND json_extract(m.payload_json, '$.creationSource')='server'
          AND json_extract(m.payload_json, '$.delegatedCompletion.parentRunId')=t.run_id
          AND t.subagent_id IN (SELECT value FROM json_each(m.payload_json, '$.delegatedCompletion.taskIds'))
          AND instr(char(10,10) || json_extract(m.payload_json, '$.text') || ${separator},
            ${separator} || t.subagent_id ||
            COALESCE(' (' || json_extract(t.payload_json, '$.title') || ')', '') ||
            COALESCE(' in child thread ' || t.child_thread_id, '') ||
            ' [completed]:' || char(10) || json_extract(t.payload_json, '$.result') || ${separator})>0
      ) END AS wake
    FROM orchestration_v2_projection_subagents t
    WHERE t.thread_id=${threadId} AND t.run_id IN ${sql.in(ids)} AND t.origin IN ('app_owned','provider_native')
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
      task.wake ??
      (task.delivery === "acknowledged" && task.observer ? owners.get(task.observer) : null);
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
  if (tasks.length > maxTasks) return summary("partial", receipts, children.size);
  const incomplete = failed || children.size < 2 || missing;
  // Recovery can collect an existing result itself. Integration requires prior
  // collection, even when it re-reads the result and advances updated_at.
  const action = incomplete ? "recover" : "integrate";
  const turn = turns.findLast(
    (candidate) => candidate.action === action && owners.has(candidate.id),
  );
  const reconciled =
    turn &&
    (incomplete ? turn.ordinal >= latest : turn.ordinal > latest) &&
    tasks.every((task) => {
      if (isOrchestrationV2WorkActive(task.status) || owners.get(task.owner)! >= turn.ordinal)
        return false;
      if (task.completed && task.completed > turn.started) return false;
      if (task.updated <= turn.started) return true;
      return (
        task.delivery === "acknowledged" &&
        task.observer === turn.id &&
        task.completed != null &&
        turn.finished != null &&
        task.updated <= turn.finished
      );
    });
  if (incomplete) {
    if (reconciled) return summary("recovered", receipts, children.size);
    return summary(failed ? "failed" : "partial", receipts, children.size);
  }
  return summary(reconciled ? "integrated" : "ready", receipts, children.size);
});
