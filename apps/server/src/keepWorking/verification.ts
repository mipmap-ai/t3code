import { canonicalJsonDigest, type ThreadId } from "@t3tools/contracts";
import { commandIndicatesFailure } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { verifierCommand } from "../relay/VerifiedOutcome.ts";
import { outsideAssignment } from "./assignment.ts";

const maxRecords = 256;
const maxRuns = 64;

function requestedChange(instruction: string) {
  if (/\?|\b(?:not|never|without|unless|instead|avoid|if|don['’]t|no)\b/iu.test(instruction))
    return;
  const match =
    /(?:^|[.!\n])\s*(?:please\s+)?(?:change|edit|fix|update|repair|create|modify)\s+(only\s+)?([`"']?)([\w./-]+\.\w+)\2(\s+only)?(?=[.!](?:\s|$)|\s*(?:$|\n))/iu.exec(
      instruction,
    );
  if (!match) return;
  const path = match[3]!.replace(/^\.\//u, "");
  // Do not require a code test for prose, assets or unsupported languages.
  if (path.startsWith("/") || path.includes("..") || !/\.(?:[cm]?[jt]sx?|py|go|rs)$/u.test(path))
    return;
  for (const [name] of instruction.matchAll(/(?<![\w/-])[\w/-]+(?:\.[\w-]+)+/gu)) {
    if (name !== path) return;
  }
  return { path, only: !!(match[1] || match[4]) };
}

// Recognize a direct suite invocation or a test for the requested module. Never
// interpret shell syntax, package setup, discovery flags, or arbitrary scripts.
function relevantCheck(input: string, path: string) {
  if (input.length > 1024 || /[^\w./ '"-]/u.test(input)) return;
  const command = verifierCommand(input).replace(/ +/gu, " ");
  if (command === "go test ./..." && path.endsWith(".go")) return command;
  if (command === "cargo test" && path.endsWith(".rs")) return command;
  if (path.endsWith(".go") || path.endsWith(".rs")) return;
  const runner = path.endsWith(".py")
    ? /^(?:python3? -m )?pytest(?: -q)?(?: ([\w./-]+))?$/u
    : /^(?:(?:npm|pnpm|yarn|bun) (?:run )?test(?: (?:-- )?--run)?|vp test(?: run)?|(?:npx )?(?:vitest(?: run)?|jest)|node --test)(?: (?:-- )?([\w./-]+))?$/u;
  const match = runner.exec(command);
  if (!match) return;
  const file = match[1];
  if (!file) return command;
  if (file.startsWith("-") || file.includes("..")) return;
  const stem = path
    .split("/")
    .at(-1)!
    .replace(/\.\w+$/u, "");
  const name = file.split("/").at(-1)!;
  if (path.endsWith(".py")) {
    if (name === `test_${stem}.py` || name === `${stem}_test.py`) return command;
  } else if (name.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/u, "") === stem && name !== stem) {
    return command;
  }
}

type Change = "none" | "named" | "other" | "named and other";
function observation(paths: Set<string>, target: string): Change {
  if (!paths.size) return "none";
  if (!paths.has(target)) return "other";
  return paths.size === 1 ? "named" : "named and other";
}

const verifyChange =
  "Confirm the requested file changed within the authorized scope, then verify the result. Report any missing evidence.";
const verifyTest =
  "Check the requested change with a relevant authorized test and verify its result. Report any blocker if that is unavailable.";

export const collectVerification = Effect.fn("KeepWorking.collectVerification")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  firstOrdinal: number,
  lastOrdinal: number,
  instruction: string,
) {
  const request = requestedChange(instruction);
  if (!request) return { evidence: [], requiredCheck: null, fingerprint: "" };

  const incomplete = {
    evidence: ["Verification history incomplete."],
    requiredCheck: verifyChange,
    fingerprint: "incomplete",
  };
  if (lastOrdinal - firstOrdinal >= maxRuns) return incomplete;

  // The caller supplies the genuine assignment's run. Other turns must be
  // server-authored continuations, never a guest, scheduled task or worker.
  const runs = yield* sql<{
    id: string;
    ordinal: number;
    ready: number;
    path: string | null;
  }>`
    WITH eligible AS MATERIALIZED (
      SELECT r.run_id, r.ordinal, json_extract(r.payload_json,'$.checkpointId') AS checkpoint
      FROM orchestration_v2_projection_runs r
      WHERE r.thread_id=${threadId} AND r.ordinal BETWEEN ${firstOrdinal} AND ${lastOrdinal}
        AND r.status='completed' AND (r.ordinal=${firstOrdinal} OR EXISTS (
          SELECT 1 FROM orchestration_v2_projection_messages m
          WHERE m.thread_id=r.thread_id AND m.run_id=r.run_id AND m.role='user'
            AND m.message_id=COALESCE((
              SELECT json_extract(prompt.payload_json,'$.messageId')
              FROM orchestration_v2_projection_turn_items prompt
              WHERE prompt.thread_id=r.thread_id AND prompt.run_id=r.run_id
                AND prompt.type IN ('user_message','notification')
              ORDER BY prompt.ordinal LIMIT 1
            ),json_extract(r.payload_json,'$.userMessageId'))
            AND m.message_id GLOB 'keep-working:*'
            AND json_extract(m.payload_json,'$.createdBy')='agent'
            AND json_extract(m.payload_json,'$.creationSource')='server'
        ))
        AND NOT ${outsideAssignment(sql, threadId, sql`r.run_id`, "review")}
      ORDER BY r.ordinal
    )
    SELECT e.run_id AS id, e.ordinal, c.checkpoint_id IS NOT NULL AS ready,
      json_extract(f.value,'$.path') AS path
    FROM eligible e LEFT JOIN orchestration_v2_projection_checkpoints c
      ON c.checkpoint_id=e.checkpoint AND c.thread_id=${threadId} AND c.run_id=e.run_id
      AND c.status='ready' AND json_extract(c.payload_json,'$.conversationOnly') IS NOT TRUE
    LEFT JOIN json_each(c.payload_json,'$.files') f
    LIMIT ${maxRecords + 1}`;
  const ordinals = new Map(runs.map((run) => [run.id, run.ordinal]));
  if (!runs.length || runs.length > maxRecords) return incomplete;

  const items = yield* sql<{
    id: string;
    run: string;
    ordinal: number;
    status: string;
    type: string;
    started: string | null;
    ended: string | null;
    path: string | null;
    input: string | null;
    nativeId: string | null;
    providerTurn: string;
    updated: string;
    exitCode: number | null;
    failed: number | null;
    output: string | null;
  }>`
    SELECT i.turn_item_id AS id, i.run_id AS run, i.ordinal, i.status, i.type,
      i.provider_turn_id AS providerTurn, i.updated_at AS updated,
      json_extract(i.payload_json,'$.startedAt') AS started,
      json_extract(i.payload_json,'$.completedAt') AS ended,
      COALESCE(json_extract(f.value,'$.path'), json_extract(i.payload_json,'$.fileName')) AS path,
      substr(json_extract(i.payload_json,'$.input'),1,1025) AS input,
      json_extract(i.payload_json,'$.nativeItemRef.nativeId') AS nativeId,
      json_extract(i.payload_json,'$.exitCode') AS exitCode,
      json_extract(i.payload_json,'$.outputIndicatesFailure') AS failed,
      substr(json_extract(i.payload_json,'$.output'),1,32768) ||
        char(10) || substr(json_extract(i.payload_json,'$.output'),-32768) AS output
    FROM orchestration_v2_projection_turn_items i
      INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
    LEFT JOIN json_each(i.payload_json,'$.changes') f
    WHERE i.thread_id=${threadId} AND i.run_id IN ${sql.in([...ordinals.keys()])}
      AND i.provider_turn_id IS NOT NULL
      AND json_extract(i.payload_json,'$.toolNonExecutionKind') IS NULL
      AND ((i.type='file_change' AND i.status='completed')
        OR (i.type='command_execution' AND i.status IN ('completed','failed')
          AND json_extract(i.payload_json,'$.nativeItemRef.strength')='strong'
          AND json_extract(i.payload_json,'$.nativeItemRef.nativeId') IS NOT NULL))
    LIMIT ${maxRecords + 1}`;
  if (items.length > maxRecords) return incomplete;

  const host = new Set<string>();
  const edits = new Set<string>();
  let lastEdit = -1;
  let position = -1;
  let ended = "";
  for (const run of runs) {
    if (!run.path) continue;
    host.add(run.path);
    lastEdit = Math.max(lastEdit, run.ordinal);
  }
  // A checkpoint has no per-file edit time. Only a provider edit can
  // establish that a test in the same run was started after the change.
  const ordered = items.toSorted(
    (a, b) => ordinals.get(a.run)! - ordinals.get(b.run)! || a.ordinal - b.ordinal,
  );
  for (const item of ordered) {
    if (item.type !== "file_change" || !item.path) continue;
    edits.add(item.path.replace(/^\.\//u, ""));
    const run = ordinals.get(item.run)!;
    if (run < lastEdit) continue;
    lastEdit = run;
    position = item.ordinal;
    if (item.ended && item.ended > ended) ended = item.ended;
  }

  const failures = new Map<string, string>();
  let result: "none" | "passed" | "unknown" = "none";
  for (const item of ordered) {
    if (lastEdit < 0 || item.type !== "command_execution" || !item.input) continue;
    const command = relevantCheck(item.input, request.path);
    if (!command) continue;
    const run = ordinals.get(item.run)!;
    if (
      run < lastEdit ||
      (run === lastEdit && (position < 0 || item.ordinal <= position)) ||
      (item.started && item.started < ended)
    )
      continue;
    const failed =
      item.status === "failed" ||
      (item.exitCode !== null && item.exitCode !== 0) ||
      commandIndicatesFailure({
        outputIndicatesFailure: !!item.failed,
        output: item.output ?? "",
      }) ||
      /\b[1-9]\d* failed\b|no tests? (?:files? )?found|^\s*(?:FAIL(?:ED)?\b|AssertionError\b|not ok\b)/imu.test(
        item.output ?? "",
      );
    if (failed) {
      failures.set(command, item.ended ?? "");
    } else if (item.exitCode === 0) {
      if ((failures.get(command) ?? "") <= (item.started ?? "")) failures.delete(command);
      result = "passed";
    } else {
      result = "unknown";
    }
  }
  const diff = observation(host, request.path);
  const reported = observation(edits, request.path);
  const change = host.size ? diff : reported;
  const inScope = request.only
    ? change === "named" && (reported === "none" || reported === "named")
    : change === "named" || change === "named and other";
  const check = failures.size ? "failed" : result;
  const evidence = [
    `Host checkpoint · ${runs.some((run) => run.ready) ? diff : "unknown"}`,
    `Provider change · ${reported}`,
    `Relevant test after change · ${check}`,
  ];
  const requiredCheck = !inScope
    ? verifyChange
    : check === "passed"
      ? null
      : check === "unknown"
        ? "No test exit code was recorded. Verify using an authorized check that reports a result, or report the blocker if none is available."
        : verifyTest;
  const fingerprint = canonicalJsonDigest([
    request,
    runs,
    evidence,
    ordered.map(({ output: _, ...receipt }) => receipt),
  ]);
  return { evidence, requiredCheck, fingerprint };
});
