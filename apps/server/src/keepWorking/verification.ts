import * as NodeUtil from "node:util";
import type { CheckpointRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import {
  isAbsolutePath,
  isWindowsAbsolutePath,
  normalizeProjectPathForComparison,
  workspaceRelativeFilePath,
} from "@t3tools/shared/path";
import { commandIndicatesFailure } from "@t3tools/shared/toolOutput";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { CheckpointStore } from "../checkpointing/CheckpointStore.ts";
import { parseTurnDiffFilesFromNumstat } from "../checkpointing/Diffs.ts";
import { verifierCommand } from "../relay/VerifiedOutcome.ts";
import { directAssignmentMessage, outsideAssignment } from "./assignment.ts";
import { workspaceCheckpointPaths } from "./checkpointPaths.ts";
import { isFollowUp } from "./nextAction.ts";
import {
  confirmedClaudeTest,
  failedTestSummary,
  noTestsFound,
  testOutputFailed,
  requestedChange,
  relevantCheck,
  verifyChange,
  verifyTest,
} from "./verificationPolicy.ts";

const maxRecords = 256;
const maxRuns = 64;

type Change = "none" | "named" | "other" | "named and other";
function observation(paths: Set<string>, target: string): Change {
  if (!paths.size) return "none";
  if (!paths.has(target)) return "other";
  return paths.size === 1 ? "named" : "named and other";
}

const verifyPrompt =
  "Ultra · Keep working\nIndependently check the original artifacts and report exact evidence for any missing requirements.";

// A literal project test target can inform the two reviewers after an explicit
// independent check. It never establishes relevance or a passing result here.
function projectTest(input: string) {
  const command = verifierCommand(input);
  if (/^(?:make|just|task|\.\/gradlew) test$/u.test(command)) return command;
}

function relativePath(file: string, root?: string | null) {
  const path = isAbsolutePath(file) ? workspaceRelativeFilePath(file, root) : file;
  if (!path || path.split(/[/\\]/u).includes("..")) return;
  const relative = root && isWindowsAbsolutePath(root) ? path.replaceAll("\\", "/") : path;
  return relative.replace(/^\.\//u, "");
}

type Run = {
  id: string;
  ordinal: number;
  direct: number;
  prompt: string;
  source: string | null;
  automatic: number;
  checkpoint: CheckpointRef | null;
  baseline: CheckpointRef | null;
  cwd: string | null;
  scopeRoot: string | null;
  path: string | null;
};

// Per-turn summaries are deltas. A path modified twice may have been restored,
// or changed again. Only compare snapshots from one continuous assignment.
const netChanges = Effect.fnUntraced(function* (
  runs: Run[],
  host: Set<string>,
  root?: string | null,
) {
  const first = runs[0];
  const last = runs.at(-1);
  if (
    !root ||
    !first?.baseline ||
    !last?.checkpoint ||
    !runs.every(
      (run, i) =>
        run.scopeRoot &&
        (i === 0 ||
          (run.ordinal === runs[i - 1]!.ordinal + 1 && run.baseline === runs[i - 1]!.checkpoint)),
    )
  )
    return;
  const store = yield* Effect.serviceOption(CheckpointStore);
  if (Option.isNone(store)) return;
  const diff = yield* store.value
    .diffCheckpoints({
      cwd: root,
      fromCheckpointRef: first.baseline,
      toCheckpointRef: last.checkpoint,
      ignoreWhitespace: false,
      fallbackFromToHead: false,
      filePaths: [...host],
      format: "numstat",
      maxOutputBytes: 256 * 1024,
    })
    .pipe(Effect.timeout("2 seconds"), Effect.option);
  if (Option.isNone(diff)) return;
  const paths = new Set<string>();
  for (const file of parseTurnDiffFilesFromNumstat(diff.value)) {
    paths.add(file.path);
    if (file.previousPath) paths.add(file.previousPath);
  }
  for (const path of host) if (!paths.has(path)) host.delete(path);
});

export const collectVerification = Effect.fn("KeepWorking.collectVerification")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  firstOrdinal: number,
  lastOrdinal: number,
  instruction: string,
  workspaceRoot?: string | null,
) {
  const request = requestedChange(instruction);
  if (!request) return { evidence: [], requiredCheck: null, fingerprint: "" };

  const incomplete = {
    evidence: ["Verification history incomplete."],
    requiredCheck: verifyChange,
    fingerprint: "incomplete",
  };
  if (lastOrdinal - firstOrdinal >= maxRuns) return incomplete;

  // Authenticate each wake against its original prompt and an already eligible
  // owner. An unrelated scheduled job, guest or old answer cannot join the window.
  const key = sql`substr(m.message_id,length('keep-working:')+1)`;
  const rows = yield* sql<Run>`
    WITH eligible AS MATERIALIZED (
      SELECT r.run_id AS id, r.ordinal, json_extract(r.payload_json,'$.checkpointId') AS capture,
        m.direct, substr(json_extract(m.payload_json,'$.text'),1,512) AS prompt,
        json_extract(s.payload_json,'$.cwd') AS cwd,
        m.server AND m.message_id GLOB 'keep-working:*' AS automatic,
        CASE WHEN m.server AND m.message_id GLOB 'keep-working:*' THEN
          CASE WHEN instr(${key},':')>1 THEN substr(${key},instr(${key},':')+1) END
          WHEN m.server THEN json_extract(m.payload_json,'$.delegatedCompletion.parentRunId')
          WHEN m.message_id GLOB 'async-answer:*' AND json_extract(m.payload_json,'$.createdBy')='user' THEN (
            SELECT n.run_id FROM orchestration_v2_projection_runtime_requests q
            JOIN orchestration_v2_projection_nodes n ON n.node_id=q.node_id AND n.thread_id=q.thread_id
            WHERE q.thread_id=r.thread_id AND q.runtime_request_id=substr(m.message_id,length('async-answer:')+1)
              AND q.kind='user_input' AND q.status='resolved' AND q.resolved_at IS NOT NULL
          ) END AS source
      FROM orchestration_v2_projection_runs r
      JOIN (
        SELECT *, (${directAssignmentMessage(sql)}) AS direct,
          (json_extract(payload_json,'$.createdBy')='agent' AND json_extract(payload_json,'$.creationSource')='server') AS server
        FROM orchestration_v2_projection_messages WHERE role='user'
          AND json_extract(payload_json,'$.senderThreadId') IS NULL
          AND json_extract(payload_json,'$.linkedSender') IS NULL
          AND json_extract(payload_json,'$.context.guest') IS NULL
          AND json_extract(payload_json,'$.scheduledTaskId') IS NULL
      ) m ON m.thread_id=r.thread_id AND m.run_id=r.run_id AND m.message_id=COALESCE((
        SELECT json_extract(p.payload_json,'$.messageId') FROM orchestration_v2_projection_turn_items p
        WHERE p.thread_id=r.thread_id AND p.run_id=r.run_id AND p.type IN ('user_message','notification')
        ORDER BY p.ordinal LIMIT 1
      ),json_extract(r.payload_json,'$.userMessageId'))
      LEFT JOIN orchestration_v2_projection_provider_threads t ON t.thread_id=r.thread_id AND t.provider_thread_id=r.provider_thread_id
      LEFT JOIN orchestration_v2_projection_provider_sessions s ON s.provider_session_id=t.provider_session_id
      WHERE r.thread_id=${threadId} AND r.ordinal BETWEEN ${firstOrdinal} AND ${lastOrdinal}
        AND r.status IN ('completed','failed','interrupted') AND json_extract(r.payload_json,'$.startedAt') IS NOT NULL
        AND NOT ${outsideAssignment(sql, threadId, sql`r.run_id`, "review")}
    )
    SELECT e.*, json_extract(c.payload_json,'$.ref') AS checkpoint,
      json_extract(b.payload_json,'$.ref') AS baseline,
      json_extract(scope.payload_json,'$.cwd') AS scopeRoot, json_extract(f.value,'$.path') AS path
    FROM eligible e LEFT JOIN orchestration_v2_projection_checkpoints c
      ON c.checkpoint_id=e.capture AND c.thread_id=${threadId} AND c.run_id=e.id
      AND c.status='ready' AND c.app_run_ordinal=e.ordinal AND json_extract(c.payload_json,'$.conversationOnly') IS NOT TRUE
    LEFT JOIN orchestration_v2_projection_checkpoint_scopes scope
      ON scope.scope_id=c.scope_id AND scope.thread_id=c.thread_id AND scope.kind='root_run'
    LEFT JOIN orchestration_v2_projection_checkpoints b
      ON b.checkpoint_id=json_extract(c.payload_json,'$.parentCheckpointId') AND b.scope_id=c.scope_id AND b.thread_id=c.thread_id
      AND b.status='ready' AND b.ordinal_within_scope=c.ordinal_within_scope-1
      AND json_extract(b.payload_json,'$.conversationOnly') IS NOT TRUE
    LEFT JOIN json_each(c.payload_json,'$.files') f
    ORDER BY e.ordinal LIMIT ${maxRecords + 1}`;
  if (rows.length > maxRecords) return incomplete;
  const runs = new Map<string, Run>();
  const host = new Set<string>();
  let repeated = false;
  let firstEdit = lastOrdinal;
  let lastEdit = -1;
  for (const row of rows) {
    if (row.direct) {
      if (/^\/compact(?:\s|$)/iu.test(row.prompt.trimStart())) continue;
      if (row.ordinal !== firstOrdinal && (!runs.size || !isFollowUp(row.prompt)))
        return incomplete;
    } else if (!row.source || !runs.has(row.source)) continue;
    if (
      workspaceRoot &&
      [row.cwd, row.scopeRoot].some(
        (cwd) =>
          cwd &&
          normalizeProjectPathForComparison(cwd) !==
            normalizeProjectPathForComparison(workspaceRoot),
      )
    )
      continue;
    runs.set(row.id, row);
    if (row.path && row.scopeRoot) {
      firstEdit = Math.min(firstEdit, row.ordinal);
      repeated ||= host.has(row.path);
      host.add(row.path);
      lastEdit = row.ordinal;
    }
  }
  if (!runs.size) return incomplete;
  if (repeated)
    yield* netChanges(
      [...runs.values()].filter((run) => run.ordinal >= firstEdit && run.ordinal <= lastEdit),
      host,
      workspaceRoot,
    );

  // Only split long reports. Overlapping slices can turn a logged example
  // into a second, seemingly independent failure after the real summary.
  const report = sql`json_extract(i.payload_json,'$.output')`;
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
    driver: string | null;
    oldPath: string | null;
    nativeId: string | null;
    strength: string | null;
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
      json_extract(i.payload_json,'$.nativeItemRef.driver') AS driver,
      json_extract(f.value,'$.oldPath') AS oldPath,
      json_extract(i.payload_json,'$.nativeItemRef.nativeId') AS nativeId,
      json_extract(i.payload_json,'$.nativeItemRef.strength') AS strength,
      json_extract(i.payload_json,'$.exitCode') AS exitCode,
      json_extract(i.payload_json,'$.outputIndicatesFailure') AS failed,
      CASE WHEN length(${report}) > 65536
        THEN substr(${report},1,32768) || char(10) || substr(${report},-32768)
        ELSE ${report} END AS output
    FROM orchestration_v2_projection_turn_items i
      INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
    JOIN orchestration_v2_projection_runs owner ON owner.run_id=i.run_id AND owner.thread_id=i.thread_id
      AND (i.provider_thread_id IS NULL OR i.provider_thread_id=owner.provider_thread_id)
    LEFT JOIN json_each(i.payload_json,'$.changes') f
    WHERE i.thread_id=${threadId} AND i.run_id IN ${sql.in([...runs.keys()])}
      AND i.provider_turn_id IS NOT NULL
      AND json_extract(i.payload_json,'$.toolNonExecutionKind') IS NULL
      AND ((i.type='file_change' AND i.status='completed')
        OR (i.type='command_execution' AND i.turn_item_id IN (
          -- Keep test candidates plus the last other shell command per run.
          -- Declined or foreign commands cannot hide an earlier shell write.
          WITH commands AS (
            SELECT cmd.turn_item_id AS id, cmd.run_id, cmd.ordinal,
              COALESCE(json_extract(cmd.payload_json,'$.input'),'') AS command
            FROM orchestration_v2_projection_turn_items cmd
              INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
            JOIN orchestration_v2_projection_runs r ON r.thread_id=cmd.thread_id AND r.run_id=cmd.run_id
            WHERE cmd.thread_id=${threadId} AND cmd.run_id IN ${sql.in([...runs.keys()])}
              AND cmd.type='command_execution' AND cmd.provider_turn_id IS NOT NULL
              AND (cmd.provider_thread_id IS NULL OR cmd.provider_thread_id=r.provider_thread_id)
              AND json_extract(cmd.payload_json,'$.toolNonExecutionKind') IS NULL
          ), ranked AS (
            SELECT id, command LIKE '%test%' OR command LIKE '%jest%' AS candidate,
              row_number() OVER (PARTITION BY run_id, (command LIKE '%test%' OR command LIKE '%jest%')
                ORDER BY ordinal DESC) AS position
            FROM commands
          )
          SELECT id FROM ranked WHERE candidate OR position=1
        )))
    LIMIT ${maxRecords + 1}`;
  if (items.length > maxRecords) return incomplete;

  const edits = new Set<string>();
  const workspaceHost = yield* workspaceCheckpointPaths(host, workspaceRoot);
  const changes = new Set(workspaceHost);
  let position = -1;
  let ended = "";
  const ordered = items.toSorted(
    (a, b) => runs.get(a.run)!.ordinal - runs.get(b.run)!.ordinal || a.ordinal - b.ordinal,
  );
  for (const item of ordered) {
    if (item.type !== "file_change" || !item.path) continue;
    const run = runs.get(item.run)!;
    for (const file of [item.path, item.oldPath]) {
      if (!file) continue;
      const path = relativePath(file, workspaceRoot);
      edits.add(path ?? file);
      // A ready snapshot with its baseline supersedes intermediate edits within
      // that workspace. Never use it to dismiss a write outside the workspace.
      const covered = run.scopeRoot && (run.baseline || (run.path && path === request.path));
      if (!path || !covered) changes.add(path ?? file);
    }
    if (item.ended && item.ended > ended) ended = item.ended;
    if (run.ordinal < lastEdit) continue;
    lastEdit = run.ordinal;
    position = item.ordinal;
  }

  const failures = new Map<string, string>();
  // Preserve the red side of a repair across edits without forwarding commands
  // or output. Another check may cover the same behavior, so this is context
  // for the reviewers, never an instruction to run a particular command.
  const earlierFailures = new Map<string, string>();
  const reruns = new Set<string>();
  let result: "none" | "passed" | "unknown" = "none";
  let independent = false;
  for (const item of ordered) {
    if (lastEdit < 0 || item.type !== "command_execution") continue;
    const relevant = relevantCheck(item.input ?? "", request.path, workspaceRoot);
    const command = relevant ?? projectTest(item.input ?? "");

    const owner = runs.get(item.run)!;
    const run = owner.ordinal;
    if (
      run < lastEdit ||
      (run === lastEdit && (position < 0 || item.ordinal <= position)) ||
      (item.started && item.started < ended)
    ) {
      if (
        relevant &&
        item.nativeId &&
        item.strength === "strong" &&
        (item.status === "completed" || item.status === "failed") &&
        failedTestSummary(NodeUtil.stripVTControlCharacters(item.output ?? ""), relevant)
      ) {
        const finished = item.ended ?? item.updated;
        if (finished > (earlierFailures.get(relevant) ?? ""))
          earlierFailures.set(relevant, finished);
      }
      continue;
    }
    if (
      !command ||
      !item.nativeId ||
      item.strength !== "strong" ||
      (item.status !== "completed" && item.status !== "failed")
    ) {
      // A checkpoint records the turn's net changes, not when shell writes
      // occurred. Require a fresh test if a later command may have edited them.
      if (run === lastEdit) {
        reruns.clear();
        independent = false;
        result = "none";
      }
      continue;
    }
    const output = NodeUtil.stripVTControlCharacters(item.output ?? "");
    const succeeded =
      item.exitCode === 0 ||
      (item.exitCode === null &&
        item.driver === "claudeAgent" &&
        confirmedClaudeTest(output, relevant));
    const failed =
      item.status === "failed" ||
      !!item.failed ||
      noTestsFound(output) ||
      (item.exitCode === 0 && failedTestSummary(output, relevant)) ||
      (!succeeded &&
        (commandIndicatesFailure({ exitCode: item.exitCode ?? undefined, output }) ||
          testOutputFailed(output)));
    if (failed) {
      // Parallel failures can finish out of ordinal order. A successful
      // rerun must start after every failure of this command has finished.
      const finished = item.ended ?? item.updated;
      if (finished > (failures.get(command) ?? "")) failures.set(command, finished);
      reruns.delete(command);
      continue;
    }
    if (succeeded && item.started && (failures.get(command) ?? "") <= item.started)
      failures.delete(command);
    if (relevant && succeeded) {
      const previous = earlierFailures.get(relevant);
      if (previous && item.started && previous <= item.started && !failures.has(relevant))
        reruns.add(relevant);
      result = "passed";
    } else if (result !== "passed") {
      // A project-level target can leave relevance for the reviewers, but
      // arbitrary output such as "Starting tests" never establishes success.
      independent = !!owner.automatic && owner.prompt.startsWith(verifyPrompt) && succeeded;
      result = "unknown";
    }
  }
  const diff = observation(workspaceHost, request.path);
  const reported = observation(edits, request.path);
  const change = observation(changes, request.path);
  const inScope = request.only
    ? change === "named"
    : change === "named" || change === "named and other";
  const check = failures.size ? "failed" : result;
  const evidence = [
    `Host checkpoint · ${[...runs.values()].some((run) => run.checkpoint) ? diff : "unknown"}`,
    `Provider change · ${reported}`,
    `Net change · ${change}`,
    `Relevant test after change · ${check}`,
  ];
  if (earlierFailures.size)
    evidence.push(
      `Earlier failing test commands · ${reruns.size} of ${earlierFailures.size} passed again after the last change`,
    );
  const requiredCheck = !inScope
    ? verifyChange
    : check === "passed" || (check === "unknown" && independent)
      ? null
      : verifyTest;
  const fingerprint = canonicalJsonDigest([
    request,
    rows,
    evidence,
    requiredCheck,
    ordered.map(({ output: _, ...receipt }) => receipt),
  ]);
  return { evidence, requiredCheck, fingerprint };
});
