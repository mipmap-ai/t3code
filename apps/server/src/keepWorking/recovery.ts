import { CommandId, type ProjectId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { isRuntimeModeAbove, type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { makeCompactionSql } from "../orchestration-v2/compactionSql.ts";
import type {
  ProjectionRuntimeRecoveryState,
  ProjectionStoreV2Shape,
} from "../orchestration-v2/ProjectionStore.ts";
import {
  restartContinuationBlocked,
  restartStopRequested,
} from "../orchestration-v2/RestartContinuation.ts";
import { EVENT_LOG_PRUNED_THROUGH } from "../persistence/OrchestrationEventStore.ts";

export const keepWorkingResendCommandId = (runId: RunId) =>
  CommandId.make(`command:keep-working-resend:${runId}`);

export function isRestoredKeepWorkingLaunchAllowed(input: {
  readonly currentSettings: ServerSettings | null;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly projectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly runtimeMode: RuntimeMode;
}): boolean {
  if (input.currentSettings === null) return false;
  if (
    !resolveProjectSettings(input.currentSettings, input.projectId).settings
      .continueThreadsAfterServerUpdate
  ) {
    return false;
  }
  if (
    !resolveProjectProviderInstanceEnabled(
      input.currentSettings,
      input.projectId,
      input.providerInstanceId,
    )
  ) {
    return false;
  }
  const maxRuntimeMode = input.managedPolicy?.limits?.maxRuntimeMode;
  return maxRuntimeMode === undefined || !isRuntimeModeAbove(input.runtimeMode, maxRuntimeMode);
}

const KEEP_WORKING_PREFIX = "keep-working:";

function parseKeepWorkingMessageId(messageId: string): {
  readonly generation: string;
  readonly sourceRunId: string;
} | null {
  if (!messageId.startsWith(KEEP_WORKING_PREFIX)) return null;
  const rest = messageId.slice(KEEP_WORKING_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  const generation = rest.slice(0, sep);
  const sourceRunId = rest.slice(sep + 1);
  return sourceRunId.length > 0 ? { generation, sourceRunId } : null;
}

/**
 * Re-verifies Keep working consent, generation, continuation policy, provider enablement,
 * and thread eligibility right before launching a recovered resend. Fails closed on errors.
 */
export const verifyRestoredKeepWorkingLaunch = Effect.fn(
  "KeepWorkingRecovery.verifyRestoredKeepWorkingLaunch",
)(function* (input: {
  readonly thread: OrchestrationV2AppThread;
  readonly run: OrchestrationV2Run;
  readonly currentSettings: ServerSettings | null;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly now: DateTime.Utc;
  readonly sql: SqlClient.SqlClient;
}) {
  const { thread, run, currentSettings, managedPolicy, now, sql } = input;
  if (
    !isRestoredKeepWorkingLaunchAllowed({
      currentSettings,
      managedPolicy,
      projectId: thread.projectId,
      providerInstanceId: run.providerInstanceId,
      runtimeMode: thread.runtimeMode,
    })
  ) {
    return false;
  }
  if (
    thread.archivedAt != null ||
    thread.deletedAt != null ||
    thread.settledOverride === "settled" ||
    (thread.handoff != null && thread.handoff.state !== "failed") ||
    thread.delegatedFrom != null ||
    thread.lineage.relationshipToParent === "subagent" ||
    thread.workflowRun != null ||
    thread.interactionMode === "plan" ||
    (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now)) ||
    thread.providerInstanceId !== run.providerInstanceId ||
    !modelSelectionsEqual(thread.modelSelection, run.modelSelection) ||
    thread.botId != null ||
    thread.id.startsWith("thread:bot-chat:")
  ) {
    return false;
  }
  const parsed = parseKeepWorkingMessageId(run.userMessageId);
  if (parsed === null) return false;
  return yield* Effect.gen(function* () {
    const [kwRow] = yield* sql<{
      readonly generation: string;
      readonly run_id: string | null;
      readonly status: string;
    }>`
      SELECT generation, run_id, status
      FROM ultra_keep_working
      WHERE thread_id = ${thread.id}
      LIMIT 1
    `;
    if (
      kwRow === undefined ||
      kwRow.status !== "working" ||
      kwRow.generation !== parsed.generation ||
      (kwRow.run_id !== parsed.sourceRunId && kwRow.run_id !== run.id)
    ) {
      return false;
    }
    const [projectRow] = yield* sql<{
      readonly deleted_at: string | null;
      readonly archived_at: string | null;
    }>`
      SELECT deleted_at, archived_at
      FROM projection_projects
      WHERE project_id = ${thread.projectId}
      LIMIT 1
    `;
    if (
      projectRow !== undefined &&
      (projectRow.deleted_at !== null || projectRow.archived_at !== null)
    ) {
      return false;
    }
    const [botLink] = yield* sql<{ readonly hit: number }>`
      SELECT 1 AS hit WHERE
        EXISTS (SELECT 1 FROM ultra_bot_runs WHERE thread_id = ${thread.id} LIMIT 1)
        OR EXISTS (SELECT 1 FROM ultra_bot_chats WHERE thread_id = ${thread.id} LIMIT 1)
        OR EXISTS (SELECT 1 FROM ultra_bots WHERE thread_id = ${thread.id} LIMIT 1)
    `;
    return botLink === undefined;
  }).pipe(Effect.orElseSucceed(() => false));
});

const HARMLESS_POST_DISPATCH_EVENTS = new Set<string>([
  "thread.visited",
  "thread.visit-recorded",
  "thread.marked-unread",
  "thread.pinned",
  "thread.unpinned",
  "thread.pin-reordered",
  "thread.active-reordered",
  "thread.auto-settle-set",
]);

const RECONCILE_POST_DISPATCH_EVENTS = new Set<string>([
  "provider-session.updated",
  "provider-thread.updated",
]);

const SERVER_RECONCILE_CANCEL_REASONS = new Set<string>([
  "Cancelled because the server restarted before the provider work completed.",
  "Cancelled because the server shut down before the provider work completed.",
  "Cancelled because the server process ended before the effect completed.",
]);

interface UnclaimedKeepWorkingRecoveryInput {
  readonly stored: ProjectionRuntimeRecoveryState;
  readonly run: OrchestrationV2Run;
  readonly message: OrchestrationV2ConversationMessage;
  readonly now: DateTime.Utc;
  readonly currentSettings: ServerSettings;
  readonly managedPolicy: ManagedPolicySummary | undefined;
  readonly maxResends: number;
  readonly projections: ProjectionStoreV2Shape;
  readonly sql: SqlClient.SqlClient;
}

interface UnclaimedKeepWorkingRecoveryDecision {
  readonly eligible: boolean;
  readonly priorResendCount: number;
  readonly reason?: string;
}

const ineligible = (reason: string): UnclaimedKeepWorkingRecoveryDecision => ({
  eligible: false,
  priorResendCount: 0,
  reason,
});

/**
 * Decides whether a Keep working automatic run can be safely resent on the same
 * accepted message and run after shutdown/restart before any worker claimed it.
 */
export const evaluateUnclaimedKeepWorkingRecovery = Effect.fn(
  "KeepWorkingRecovery.evaluateUnclaimedKeepWorkingRecovery",
)(function* (input: UnclaimedKeepWorkingRecoveryInput) {
  const {
    stored,
    run,
    message,
    now,
    currentSettings,
    managedPolicy,
    maxResends,
    projections,
    sql,
  } = input;
  const thread = stored.thread;

  // Check pre-rewind stored run so a run rewound from running->starting cannot qualify.
  const storedRun = stored.runs.find((candidate) => candidate.id === run.id);
  if (
    storedRun === undefined ||
    storedRun.status !== "starting" ||
    storedRun.startedAt !== null ||
    storedRun.completedAt !== null ||
    storedRun.activeAttemptId === null ||
    storedRun.rootNodeId === null ||
    storedRun.userMessageId !== message.id ||
    storedRun.restartContinuationOfRunId != null ||
    storedRun.usageLimitContinuationOfRunId != null ||
    storedRun.manualContinuationOfRunId != null ||
    storedRun.delegatedTaskId != null
  ) {
    return ineligible("stored-run");
  }

  // Fast filter on accepted automatic message shape; provenance is still verified below.
  if (
    message.threadId !== thread.id ||
    message.runId !== storedRun.id ||
    message.role !== "user" ||
    message.createdBy !== "agent" ||
    message.creationSource !== "server" ||
    message.scheduledTaskId != null ||
    message.notification != null ||
    message.delegatedCompletion != null ||
    message.idleCompaction != null ||
    message.workflowScript != null ||
    message.context?.guest != null ||
    message.senderThreadId != null ||
    message.linkedSender != null ||
    !message.id.startsWith("keep-working:")
  ) {
    return ineligible("message-shape");
  }

  // Verify current provider enablement (global + project) and managed policy ceiling.
  if (
    !isRestoredKeepWorkingLaunchAllowed({
      currentSettings,
      managedPolicy,
      projectId: thread.projectId,
      providerInstanceId: storedRun.providerInstanceId,
      runtimeMode: thread.runtimeMode,
    })
  ) {
    return ineligible("launch-policy");
  }

  // Verify thread-level eligibility and fail closed on Bot threads (definition edits can keep generation).
  if (
    thread.archivedAt != null ||
    thread.deletedAt != null ||
    thread.settledOverride === "settled" ||
    (thread.handoff != null && thread.handoff.state !== "failed") ||
    thread.delegatedFrom != null ||
    thread.lineage.relationshipToParent === "subagent" ||
    thread.workflowRun != null ||
    stored.providerThreads.some((providerThread) => providerThread.goal?.status === "active") ||
    thread.interactionMode === "plan" ||
    (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now)) ||
    thread.providerInstanceId !== storedRun.providerInstanceId ||
    !modelSelectionsEqual(thread.modelSelection, storedRun.modelSelection) ||
    thread.botId != null ||
    thread.id.startsWith("thread:bot-chat:") ||
    restartContinuationBlocked(stored, storedRun, now, false)
  ) {
    return ineligible("thread-eligibility");
  }

  if (yield* projections.isBotConversation(thread.id)) {
    return ineligible("bot-conversation");
  }
  const [botLink] = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit WHERE
      EXISTS (SELECT 1 FROM ultra_bot_runs WHERE thread_id = ${thread.id} LIMIT 1)
      OR EXISTS (SELECT 1 FROM ultra_bot_chats WHERE thread_id = ${thread.id} LIMIT 1)
      OR EXISTS (SELECT 1 FROM ultra_bots WHERE thread_id = ${thread.id} LIMIT 1)
  `;
  if (botLink !== undefined) {
    return ineligible("bot-link");
  }

  const [projectRow] = yield* sql<{
    readonly deleted_at: string | null;
    readonly archived_at: string | null;
  }>`
    SELECT deleted_at, archived_at
    FROM projection_projects
    WHERE project_id = ${thread.projectId}
    LIMIT 1
  `;
  if (
    projectRow !== undefined &&
    (projectRow.deleted_at !== null || projectRow.archived_at !== null)
  ) {
    return ineligible("project-unavailable");
  }

  // Verify durable Keep working consent, exact generation, and real source run from message key.
  const [kwRow] = yield* sql<{
    readonly generation: string;
    readonly run_id: string | null;
    readonly status: string;
  }>`
    SELECT generation, run_id, status
    FROM ultra_keep_working
    WHERE thread_id = ${thread.id}
    LIMIT 1
  `;
  if (kwRow === undefined || kwRow.generation.length === 0 || kwRow.status !== "working") {
    return ineligible("keep-working-row");
  }
  const expectedPrefix = `keep-working:${kwRow.generation}:`;
  if (!message.id.startsWith(expectedPrefix)) {
    return ineligible("generation-mismatch");
  }
  const sourceRunId = message.id.slice(expectedPrefix.length);
  if (sourceRunId.length === 0) {
    return ineligible("missing-source-run-id");
  }
  // KeepWorking's scheduler tick can advance ultra_keep_working.run_id from sourceRunId to storedRun.id.
  if (kwRow.run_id !== sourceRunId && kwRow.run_id !== storedRun.id) {
    return ineligible("keep-working-run-id");
  }

  const [sourceRun] = yield* sql<{ readonly ordinal: number; readonly status: string }>`
    SELECT ordinal, status
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ${thread.id} AND run_id = ${sourceRunId}
    LIMIT 1
  `;
  if (
    sourceRun === undefined ||
    sourceRun.ordinal >= storedRun.ordinal ||
    (sourceRun.status !== "completed" && sourceRun.status !== "failed")
  ) {
    return ineligible("source-run");
  }

  const { isSilentShellRun } = makeCompactionSql(sql);
  const [interveningRun] = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM orchestration_v2_projection_runs r
    WHERE r.thread_id = ${thread.id}
      AND r.ordinal > ${sourceRun.ordinal}
      AND r.ordinal < ${storedRun.ordinal}
      AND NOT ${isSilentShellRun("r")}
    LIMIT 1
  `;
  if (interveningRun !== undefined) {
    return ineligible("intervening-run");
  }

  // Verify thread shell eligibility and no superseding/pending gates.
  const shell = yield* projections.getThreadShell(thread.id);
  if (
    shell === null ||
    shell.latestRunId !== storedRun.id ||
    shell.deletedAt != null ||
    shell.archivedAt != null ||
    shell.settledOverride === "settled" ||
    shell.delegatedFrom != null ||
    shell.workflowRun != null ||
    shell.goal?.status === "active" ||
    (shell.handoff != null && shell.handoff.state !== "failed") ||
    shell.hasActionableProposedPlan ||
    shell.pendingRuntimeRequest != null ||
    (shell.pendingGuestMessageCount ?? 0) > 0 ||
    shell.latestRunStopRequested === true ||
    (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
    (shell.runningSubagentCount ?? 0) > 0 ||
    shell.pullRequests?.some((link) => !!link.watch) === true
  ) {
    return ineligible("shell");
  }

  // Verify accepted message.dispatch receipt, event provenance, and unpruned event log.
  const [receipt] = yield* sql<{
    readonly status: string;
    readonly result_sequence: number | null;
  }>`
    SELECT status, result_sequence
    FROM orchestration_command_receipts
    WHERE command_id = ${message.id}
      AND aggregate_kind = 'thread'
      AND aggregate_id = ${thread.id}
      AND command_type = 'message.dispatch'
    LIMIT 1
  `;
  if (
    receipt === undefined ||
    receipt.status !== "accepted" ||
    receipt.result_sequence === null ||
    receipt.result_sequence <= 0
  ) {
    return ineligible("receipt");
  }
  const dispatchSequence = receipt.result_sequence;

  const [prunedRow] = yield* sql<{ readonly last_sequence: number }>`
    SELECT last_sequence
    FROM orchestration_v2_projection_metadata
    WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}
    LIMIT 1
  `;
  if ((prunedRow?.last_sequence ?? 0) >= dispatchSequence) {
    return ineligible("event-log-pruned");
  }

  const dispatchEvents = yield* sql<{
    readonly event_type: string;
    readonly item_id: string | null;
  }>`
    SELECT event_type, json_extract(payload_json, '$.id') AS item_id
    FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND stream_id = ${thread.id}
      AND command_id = ${message.id}
      AND sequence <= ${dispatchSequence}
      AND event_type IN ('run.created', 'message.updated')
  `;
  const hasRunCreated = dispatchEvents.some(
    (row) => row.event_type === "run.created" && row.item_id === storedRun.id,
  );
  const hasMessageUpdated = dispatchEvents.some(
    (row) => row.event_type === "message.updated" && row.item_id === message.id,
  );
  if (!hasRunCreated || !hasMessageUpdated) {
    return ineligible("dispatch-events");
  }

  // Fence all post-dispatch mutations (runtime/interaction/model/tool/worktree/stops/new work).
  const postDispatchEvents = yield* sql<{
    readonly event_type: string;
    readonly command_id: string | null;
  }>`
    SELECT event_type, command_id
    FROM orchestration_events INDEXED BY idx_orchestration_events_agent_stream_sequence
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND stream_id = ${thread.id}
      AND sequence > ${dispatchSequence}
    ORDER BY sequence ASC
  `;
  for (const event of postDispatchEvents) {
    if (HARMLESS_POST_DISPATCH_EVENTS.has(event.event_type)) continue;
    if (
      event.command_id !== null &&
      event.command_id.startsWith("command:runtime-reconcile:") &&
      RECONCILE_POST_DISPATCH_EVENTS.has(event.event_type)
    ) {
      continue;
    }
    return ineligible(`post-dispatch:${event.event_type}`);
  }

  // Verify single pending attempt, single pending root node, zero provider turns, clean turn items.
  const attempts = yield* sql<{
    readonly attempt_id: string;
    readonly attempt_ordinal: number;
    readonly root_node_id: string;
    readonly status: string;
    readonly provider_turn_id: string | null;
    readonly started_at: string | null;
    readonly completed_at: string | null;
  }>`
    SELECT
      attempt_id,
      attempt_ordinal,
      root_node_id,
      status,
      provider_turn_id,
      json_extract(payload_json, '$.startedAt') AS started_at,
      json_extract(payload_json, '$.completedAt') AS completed_at
    FROM orchestration_v2_projection_run_attempts
    WHERE thread_id = ${thread.id} AND run_id = ${storedRun.id}
  `;
  if (
    attempts.length !== 1 ||
    attempts[0]!.attempt_id !== storedRun.activeAttemptId ||
    attempts[0]!.attempt_ordinal !== 1 ||
    attempts[0]!.root_node_id !== storedRun.rootNodeId ||
    attempts[0]!.status !== "pending" ||
    attempts[0]!.provider_turn_id !== null ||
    attempts[0]!.started_at !== null ||
    attempts[0]!.completed_at !== null
  ) {
    return ineligible("attempt-state");
  }

  const nodes = yield* sql<{
    readonly node_id: string;
    readonly status: string;
    readonly provider_turn_id: string | null;
    readonly started_at: string | null;
    readonly completed_at: string | null;
  }>`
    SELECT node_id, status, provider_turn_id, started_at, completed_at
    FROM orchestration_v2_projection_nodes
    WHERE thread_id = ${thread.id} AND run_id = ${storedRun.id}
  `;
  if (
    nodes.length !== 1 ||
    nodes[0]!.node_id !== storedRun.rootNodeId ||
    nodes[0]!.status !== "pending" ||
    nodes[0]!.provider_turn_id !== null ||
    nodes[0]!.started_at !== null ||
    nodes[0]!.completed_at !== null
  ) {
    return ineligible("node-state");
  }

  const [existingTurn] = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM orchestration_v2_projection_provider_turns
    WHERE thread_id = ${thread.id}
      AND (run_attempt_id = ${storedRun.activeAttemptId} OR node_id = ${storedRun.rootNodeId})
    LIMIT 1
  `;
  if (existingTurn !== undefined) {
    return ineligible("existing-provider-turn");
  }

  const [unexpectedItem] = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${thread.id}
      AND run_id = ${storedRun.id}
      AND (type != 'user_message' OR json_extract(payload_json, '$.messageId') != ${message.id})
    LIMIT 1
  `;
  if (unexpectedItem !== undefined) {
    return ineligible("unexpected-turn-item");
  }

  // Verify no superseding runs, other active/queued runs, or extra messages on this run.
  const [supersedingRun] = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM orchestration_v2_projection_runs
    WHERE thread_id = ${thread.id}
      AND run_id != ${storedRun.id}
      AND (
        ordinal > ${storedRun.ordinal}
        OR status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
      )
    LIMIT 1
  `;
  if (supersedingRun !== undefined) {
    return ineligible("superseding-run");
  }

  const [extraMessage] = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ${thread.id}
      AND run_id = ${storedRun.id}
      AND message_id != ${message.id}
    LIMIT 1
  `;
  if (extraMessage !== undefined) {
    return ineligible("extra-message");
  }

  // Check explicit stop requests on the accepted run or its source run.
  if (yield* restartStopRequested(projections.getThreadRecords, stored.thread, storedRun)) {
    return ineligible("restart-stop-requested");
  }
  const [stopItem] = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM orchestration_v2_projection_turn_items
    WHERE thread_id = ${thread.id}
      AND run_id IN (${storedRun.id}, ${sourceRunId})
      AND type = 'run_interrupt_request'
      AND status != 'cancelled'
    LIMIT 1
  `;
  if (stopItem !== undefined) {
    return ineligible("stop-item");
  }

  // Verify outbox proves zero claims across the original start and any prior zero-claim resends.
  const resendCommandId = keepWorkingResendCommandId(storedRun.id);
  const legacyResendCommandId = `command:restart-resend:${storedRun.id}`;
  const originalEffectId = `effect:${message.id}:provider-turn.start:${storedRun.id}`;
  const startEffects = yield* sql<{
    readonly effect_id: string;
    readonly command_id: string;
    readonly effect_type: string;
    readonly status: string;
    readonly attempt_count: number;
    readonly lease_owner: string | null;
    readonly completed_at: string | null;
    readonly last_error: string | null;
  }>`
    SELECT
      effect_id,
      command_id,
      effect_type,
      status,
      attempt_count,
      lease_owner,
      completed_at,
      last_error
    FROM orchestration_v2_effect_outbox
    WHERE thread_id = ${thread.id}
      AND (
        (
          effect_type IN ('provider-turn.start', 'provider-turn.restart')
          AND json_extract(payload_json, '$.runId') = ${storedRun.id}
        )
        OR command_id IN (${message.id}, ${resendCommandId}, ${legacyResendCommandId})
      )
    ORDER BY rowid ASC
  `;

  const originalRow = startEffects.find((row) => row.effect_id === originalEffectId);
  if (originalRow === undefined || originalRow.command_id !== message.id) {
    return ineligible("missing-original-effect");
  }

  const pendingRows: Array<(typeof startEffects)[number]> = [];
  const resendRows: Array<(typeof startEffects)[number]> = [];
  for (const row of startEffects) {
    if (
      row.effect_type !== "provider-turn.start" ||
      (row.command_id !== message.id && row.command_id !== resendCommandId) ||
      row.attempt_count !== 0 ||
      row.lease_owner !== null ||
      (row.status !== "pending" && row.status !== "cancelled")
    ) {
      return ineligible("claimed-or-ambiguous-effect");
    }
    if (row.command_id === resendCommandId) {
      resendRows.push(row);
    }
    if (row.status === "pending") {
      if (row.completed_at !== null) return ineligible("pending-with-completed-at");
      pendingRows.push(row);
    } else if (row.last_error === null || !SERVER_RECONCILE_CANCEL_REASONS.has(row.last_error)) {
      return ineligible("unexpected-cancel-reason");
    }
  }

  if (pendingRows.length !== 1) {
    return ineligible("pending-count");
  }
  const activePending = pendingRows[0]!;
  if (resendRows.length === 0) {
    if (activePending.effect_id !== originalRow.effect_id) {
      return ineligible("pending-not-original");
    }
  } else {
    if (
      resendRows.length >= maxResends ||
      originalRow.status !== "cancelled" ||
      activePending.command_id !== resendCommandId ||
      activePending.effect_id !== resendRows.at(-1)?.effect_id
    ) {
      return ineligible("resend-chain");
    }
  }

  const [conflictingEffect] = yield* sql<{ readonly hit: number }>`
    SELECT 1 AS hit
    FROM orchestration_v2_effect_outbox
    WHERE thread_id = ${thread.id}
      AND (
        (
          status IN ('pending', 'running')
          AND effect_type IN (
            'provider-thread.rollback',
            'checkpoint.capture',
            'provider-turn.interrupt',
            'provider-turn.steer'
          )
        )
        OR (
          effect_type IN ('provider-turn.interrupt', 'provider-turn.steer')
          AND json_extract(payload_json, '$.runId') = ${storedRun.id}
        )
      )
    LIMIT 1
  `;
  if (conflictingEffect !== undefined) {
    return ineligible("conflicting-effect");
  }

  return {
    eligible: true,
    priorResendCount: resendRows.length,
  } satisfies UnclaimedKeepWorkingRecoveryDecision;
});
