import type { ScheduledTask, UltraBot } from "@t3tools/contracts";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import * as Option from "effect/Option";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { assessBotAnswer } from "./BotFinish.ts";
import type { BotFallbackReason, BotModelRole } from "./BotModelSelection.ts";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as SqlClient from "effect/sql/SqlClient";

// Deterministic event ids make retries, replays and repeated sweeps add no second fact. Payloads
// hold ids, closed enums and measurements only. Usage stays in the provider-turn projection,
// joined by run and attempt id, so request and turn totals are never stored twice.
const BOT_TELEMETRY_SCHEMA_VERSION = 1;

export const BOT_TELEMETRY_RETENTION_DAYS = 90;
const SWEEP_LIMIT = 100;
const PRUNE_LIMIT = 1_000;
/** A run row that never reached a provider run after this long is recorded as never started. */
const NEVER_STARTED_AFTER_HOURS = 24;
const MAX_CONTINUATION_CHAIN = 32;
/** A failed continuation can still be retried until the orchestrator's failure reactor runs. */
const CONTINUATION_RETRY_GRACE_MINUTES = 5;
const TERMINAL_STATUSES = ["completed", "failed", "cancelled", "interrupted", "rolled_back"];

export type BotRunOrigin = "manual" | "composer" | "mcp" | "trigger";
export type BotRefusalReason =
  | "paused"
  | "trigger_missing"
  | "permission"
  | "policy"
  | "mcp_unavailable";
type BotRunOutcome =
  | "completed"
  | "failed"
  | "timed_out"
  | "interrupted"
  | "cancelled"
  | "rolled_back"
  | "never_started";

/** What a run came to. `unknown` is an answer: nothing recorded says more. */
type BotRunOutcomeKind = "fixed" | "noop" | "escalated" | "failed" | "unknown";

/** The reasons a Bot may give for its own run, and the outcome each one means. */
const BOT_REPORTED_OUTCOMES = {
  work_completed: "fixed",
  nothing_to_do: "noop",
  already_handled: "noop",
  needs_decision: "escalated",
  needs_access: "escalated",
  handed_off: "escalated",
  blocked: "failed",
  attempt_failed: "failed",
  still_working: "unknown",
} as const satisfies Record<string, BotRunOutcomeKind>;
export const BotReportedReason = Schema.Literals(Struct.keys(BOT_REPORTED_OUTCOMES));
export type BotReportedReason = typeof BotReportedReason.Type;
const isBotReportedReason = Schema.is(BotReportedReason);

/** The host's record of a failure outranks the Bot's report; silence is never read as success. */
function describeOutcome(
  outcome: BotRunOutcome,
  failureClass: string | null,
  reported: string | null,
) {
  if (outcome === "failed" || outcome === "timed_out" || outcome === "never_started") {
    return {
      outcomeKind: "failed" as const,
      outcomeReason: outcome === "failed" ? (failureClass ?? outcome) : outcome,
      outcomeSource: "host" as const,
    };
  }
  if (isBotReportedReason(reported)) return describeReport(reported);
  return {
    outcomeKind: "unknown" as const,
    outcomeReason: outcome === "completed" ? "not_reported" : outcome,
    outcomeSource: "host" as const,
  };
}

const describeReport = (reason: BotReportedReason) => ({
  outcomeKind: BOT_REPORTED_OUTCOMES[reason],
  outcomeReason: reason,
  outcomeSource: "bot" as const,
});

export function assignedBotOutcome(
  status: string,
  assignment: string,
  report: string | null,
  reason: string | null,
) {
  const outcome = outcomeOf(status, false) ?? "never_started";
  if (outcome !== "completed") return describeOutcome(outcome, null, null);
  const assessed = assessBotAnswer(assignment, report, isBotReportedReason(reason) ? reason : null);
  if (assessed === undefined) {
    return {
      outcomeKind: "unknown",
      outcomeReason: "insufficient_evidence",
      outcomeSource: "host",
    } as const;
  }
  if (assessed === reason) return describeReport(assessed);
  return { ...describeReport(assessed), outcomeSource: "host" as const };
}

const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const SCHEDULED_MESSAGE_PREFIX = "scheduled-task-message:";

/** The occurrence id in a trigger run's message id, or `undefined` if it belongs to no such trigger. */
function triggerOccurrenceId(messageId: string, taskId: string | null) {
  if (taskId === null) return undefined;
  const prefix = `${SCHEDULED_MESSAGE_PREFIX}${taskId}:`;
  return messageId.startsWith(prefix)
    ? messageId.slice(SCHEDULED_MESSAGE_PREFIX.length)
    : undefined;
}

/** The trigger occurrence a run answers, read from the deterministic fire key in its message id. */
export function botRunOccurrence(
  messageId: string,
  task: Pick<ScheduledTask, "id" | "schedule"> | undefined,
) {
  if (task === undefined) return undefined;
  const occurrenceId = triggerOccurrenceId(messageId, task.id);
  if (occurrenceId === undefined) return undefined;
  // Fire keys: `<task>:cloud:<dispatch>` for cloud schedules, `<task>:webhook:<delivery>` where
  // cloud gateway deliveries are `delivery:cloud:<dispatch>`.
  const rest = occurrenceId.slice(task.id.length + 1);
  const cloud = rest.startsWith("cloud:") || rest.startsWith("webhook:delivery:cloud:");
  return {
    occurrenceId,
    triggerType: task.schedule.type,
    dispatch: cloud ? ("cloud" as const) : ("local" as const),
  };
}

/** Names of the definition fields that differ. Values are never recorded. */
export function changedBotFields(before: UltraBot | undefined, after: UltraBot): string[] {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after)]);
  keys.delete("id");
  const record = (bot: UltraBot | undefined) => (bot ?? {}) as Readonly<Record<string, unknown>>;
  return [...keys]
    .filter((key) => JSON.stringify(record(before)[key]) !== JSON.stringify(record(after)[key]))
    .sort();
}

function outcomeOf(status: string | null, timedOut: boolean): BotRunOutcome | undefined {
  if (status === null) return undefined;
  if (!TERMINAL_STATUSES.includes(status)) return undefined;
  if (timedOut && status !== "completed") return "timed_out";
  return status as BotRunOutcome;
}

const millisBetween = (from: string | null, to: string | null) => {
  if (from === null || to === null) return null;
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
};

/** The identity and configuration revision a fact describes; `null` revision means unknown. */
export interface BotTelemetryIdentity {
  readonly logicalBotId: string;
  readonly configRevision: number | null;
}

interface BotTelemetryEvent extends BotTelemetryIdentity {
  readonly eventId: string;
  readonly kind: string;
  readonly occurredAt: string;
  readonly botId: string;
  readonly triggerId?: string | null | undefined;
  readonly occurrenceId?: string | null | undefined;
  readonly executionId?: string | null | undefined;
  readonly runId?: string | null | undefined;
  readonly attemptId?: string | null | undefined;
  readonly payload: Readonly<Record<string, string | number | boolean | null | readonly string[]>>;
}

interface BotAttribution {
  readonly botId: string;
  readonly triggerId: string | null;
  readonly triggerType: string | null;
  /** `null` for runs requested before Bots had a secondary model. */
  readonly botModelRole: BotModelRole | null;
  readonly botFallbackReason: BotFallbackReason | null;
}

// A trigger can change or be deleted before a turn ends. Use the request's captured schedule type.
export const readBotAttribution = Effect.fn("BotTelemetry.readBotAttribution")(function* (
  sql: SqlClient.SqlClient,
  target: { readonly threadId: string } | { readonly runId: string },
) {
  const match =
    "threadId" in target
      ? sql`b.thread_id = ${target.threadId}`
      : sql`b.message_id IN (
        WITH RECURSIVE chain(thread_id, ordinal, message_id, parent, depth) AS (
          SELECT thread_id, ordinal, json_extract(payload_json, '$.userMessageId'), json_extract(payload_json, '$.restartContinuationOfRunId'), 0
          FROM orchestration_v2_projection_runs WHERE run_id = ${target.runId}
          UNION ALL
          SELECT r.thread_id, r.ordinal, json_extract(r.payload_json, '$.userMessageId'), json_extract(r.payload_json, '$.restartContinuationOfRunId'), chain.depth + 1
          FROM chain JOIN orchestration_v2_projection_runs r ON r.run_id = chain.parent
          WHERE chain.depth < ${MAX_CONTINUATION_CHAIN}
        )
        SELECT message_id FROM chain
        UNION ALL
        -- A watch sends its own message. Attribute it to the preceding Bot request, even
        -- when a later trigger has since reused this thread.
        SELECT (
          SELECT prior.message_id FROM orchestration_v2_projection_runs r
          JOIN ultra_bot_runs prior ON prior.message_id = json_extract(r.payload_json, '$.userMessageId')
            AND prior.thread_id = r.thread_id
          WHERE r.thread_id = chain.thread_id AND r.ordinal < chain.ordinal
          ORDER BY r.ordinal DESC LIMIT 1
        )
        FROM chain JOIN orchestration_v2_projection_messages m
          ON m.message_id = chain.message_id AND m.thread_id = chain.thread_id
        WHERE json_extract(m.payload_json, '$.notification.source.kind') = 'monitor'
          AND json_type(m.payload_json, '$.notification.source.pullRequest') = 'object'
      )`;
  const [row] = yield* sql<BotAttribution>`
    SELECT b.bot_id AS botId, b.task_id AS triggerId,
      json_extract(e.payload_json, '$.triggerType') AS triggerType,
      json_extract(e.payload_json, '$.botModelRole') AS botModelRole,
      json_extract(e.payload_json, '$.botFallbackReason') AS botFallbackReason
    FROM ultra_bot_runs b
    LEFT JOIN ultra_bot_telemetry_events e ON e.event_id = 'bot.run.requested:' || b.message_id
    WHERE ${match} ORDER BY b.requested_at DESC LIMIT 1`;
  return row;
});

export const botAnalyticsProperties = ({
  botId,
  triggerId,
  triggerType,
  botModelRole,
  botFallbackReason,
}: BotAttribution) => ({
  botId: hashTelemetryId(botId),
  triggerId: triggerId === null ? null : hashTelemetryId(triggerId),
  triggerType,
  botModelRole,
  ...(botFallbackReason === null ? {} : { botFallbackReason }),
});

export const makeBotTelemetry = Effect.gen(function* () {
  const checkAssignments = yield* Config.Boolean("ULTRA_BOT_FINISH_CHECK").pipe(
    Config.withDefault(true),
    Effect.orElseSucceed(() => false),
  );
  const sql = yield* SqlClient.SqlClient;
  const analytics = yield* Effect.serviceOption(AnalyticsService);

  /**
   * Inserts once per event id. Callers pass the identity the fact describes: execution facts use
   * the one captured with the request, never the Bot's live revision.
   */
  const record = Effect.fn("BotTelemetry.record")(function* (event: BotTelemetryEvent) {
    const recordedAt = DateTime.formatIso(yield* DateTime.now);
    const payload = yield* encodePayload(event.payload);
    yield* sql`
      INSERT INTO ultra_bot_telemetry_events (
        event_id, schema_version, kind, occurred_at, recorded_at, bot_id, logical_bot_id,
        config_revision, trigger_id, occurrence_id, execution_id, run_id, attempt_id, payload_json
      )
      VALUES (${event.eventId}, ${BOT_TELEMETRY_SCHEMA_VERSION}, ${event.kind}, ${event.occurredAt},
        ${recordedAt}, ${event.botId}, ${event.logicalBotId}, ${event.configRevision},
        ${event.triggerId ?? null}, ${event.occurrenceId ?? null}, ${event.executionId ?? null},
        ${event.runId ?? null}, ${event.attemptId ?? null}, ${payload})
      ON CONFLICT (event_id) DO NOTHING`;
  });

  /** Telemetry outside a run's own transaction must never fail the action it describes. */
  const recordQuietly = (event: BotTelemetryEvent) =>
    record(event).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not record Bot telemetry", { kind: event.kind, cause }),
      ),
    );

  const configChanged = Effect.fn("BotTelemetry.configChanged")(function* (
    before: UltraBot | undefined,
    after: UltraBot,
    linkChangedFields: ReadonlyArray<string> = [],
  ) {
    const changedFields = changedBotFields(before, after);
    // A save or toggle that changes nothing is not a revision, even when no earlier fact exists.
    if (before !== undefined && changedFields.length === 0 && linkChangedFields.length === 0)
      return;
    const [identity] = yield* sql<{ logical_bot_id: string; revision: number }>`
      SELECT logical_bot_id, revision FROM ultra_bot_identities WHERE bot_id = ${after.id}`;
    if (identity === undefined) return;
    yield* recordQuietly({
      eventId: `bot.config.revised:${after.id}:${identity.revision}`,
      kind: before === undefined ? "bot.config.created" : "bot.config.revised",
      occurredAt: DateTime.formatIso(yield* DateTime.now),
      botId: after.id,
      logicalBotId: identity.logical_bot_id,
      configRevision: identity.revision,
      payload: {
        changedFields,
        enabled: after.enabled,
        ...(linkChangedFields.length === 0 ? {} : { linkChangedFields }),
      },
    });
  });

  /** Call only after a delete removed the row; the identity row outlives it. */
  const configDeleted = Effect.fn("BotTelemetry.configDeleted")(function* (botId: string) {
    const [identity] = yield* sql<{ logical_bot_id: string; revision: number }>`
      SELECT logical_bot_id, revision FROM ultra_bot_identities WHERE bot_id = ${botId}`;
    if (identity === undefined) return;
    yield* recordQuietly({
      eventId: `bot.config.deleted:${botId}:${identity.revision}`,
      kind: "bot.config.deleted",
      occurredAt: DateTime.formatIso(yield* DateTime.now),
      botId,
      logicalBotId: identity.logical_bot_id,
      configRevision: identity.revision,
      payload: {},
    });
  });

  const recordFinished = Effect.fn("BotTelemetry.recordFinished")(function* (
    run: BotAttribution & {
      readonly messageId: string;
      readonly provider: string | null;
      readonly model: string | null;
    },
    result: ReturnType<typeof assignedBotOutcome>,
  ) {
    if (Option.isNone(analytics)) return;
    yield* analytics.value.record("bot.run.finished", {
      ...botAnalyticsProperties(run),
      // A late report sends the run again, so readers count runs by this key.
      runKey: hashTelemetryId(run.messageId),
      provider: run.provider,
      model: run.model,
      outcome: result.outcomeKind,
      reason: result.outcomeReason,
      source: result.outcomeSource,
    });
  });

  /**
   * Records what the Bot says its latest started run on this thread came to; `false` when the
   * thread has none. Background work can report after the run settled, which fills in an unknown
   * outcome but never replaces a known one.
   */
  const reportOutcome = Effect.fn("BotTelemetry.reportOutcome")(function* (
    threadId: string,
    reason: BotReportedReason,
  ) {
    const [run] = yield* sql<{
      message_id: string;
      bot_id: string;
      logical_bot_id: string | null;
      config_revision: number | null;
      task_id: string | null;
      run_id: string;
    }>`
      SELECT b.message_id, b.bot_id, b.logical_bot_id, b.config_revision, b.task_id, r.run_id
      FROM ultra_bot_runs b
      LEFT JOIN orchestration_v2_projection_messages m
        ON b.run_id = '' AND m.message_id = b.message_id AND m.thread_id = b.thread_id
      JOIN orchestration_v2_projection_runs r
        ON r.run_id = COALESCE(NULLIF(b.run_id, ''), m.run_id) AND r.thread_id = b.thread_id
      WHERE b.thread_id = ${threadId} AND r.status NOT IN ('preparing', 'queued')
      ORDER BY r.ordinal DESC LIMIT 1`;
    if (run === undefined) return false;
    const now = DateTime.formatIso(yield* DateTime.now);
    const result = describeReport(reason);
    const updated = yield* sql.withTransaction(
      Effect.gen(function* () {
        const eventId = `bot.outcome.reported:${run.message_id}`;
        yield* record({
          eventId,
          kind: "bot.outcome.reported",
          occurredAt: now,
          botId: run.bot_id,
          logicalBotId: run.logical_bot_id ?? run.bot_id,
          configRevision: run.config_revision,
          triggerId: run.task_id,
          executionId: run.message_id,
          runId: run.run_id,
          payload: { reason },
        });
        // The last report stands: "still working" gives way to how the work ended.
        yield* sql`UPDATE ultra_bot_telemetry_events
          SET recorded_at = ${now}, payload_json = json_set(payload_json, '$.reason', ${reason})
          WHERE event_id = ${eventId}`;
        return yield* sql<{
          provider: string | null;
          model: string | null;
          triggerType: string | null;
          botModelRole: BotModelRole | null;
          botFallbackReason: BotFallbackReason | null;
        }>`
          UPDATE ultra_bot_telemetry_events SET recorded_at = ${now},
            payload_json = json_set(payload_json, '$.outcomeKind', ${result.outcomeKind},
              '$.outcomeReason', ${result.outcomeReason}, '$.outcomeSource', ${result.outcomeSource})
          WHERE event_id = ${`bot.run.terminal:${run.message_id}`}
            AND json_extract(payload_json, '$.outcomeKind') = 'unknown'
            AND json_extract(payload_json, '$.assignmentChecked') IS NULL
            AND json_extract(payload_json, '$.outcomeReason') <> ${result.outcomeReason}
          RETURNING json_extract(payload_json, '$.provider') AS provider,
            json_extract(payload_json, '$.model') AS model,
            json_extract(payload_json, '$.triggerType') AS triggerType,
            json_extract(payload_json, '$.botModelRole') AS botModelRole,
            json_extract(payload_json, '$.botFallbackReason') AS botFallbackReason`;
      }),
    );
    const [late] = updated;
    if (late !== undefined) {
      yield* recordFinished(
        { ...late, botId: run.bot_id, triggerId: run.task_id, messageId: run.message_id },
        result,
      );
    }
    return true;
  });

  // Wait for the last restart continuation before marking the execution final. Filter pending
  // recoveries before LIMIT so they cannot crowd settled runs out of every sweep.
  const sweepTerminalRuns = Effect.fn("BotTelemetry.sweepTerminalRuns")(function* (checked?: {
    readonly messageId: string;
    readonly answeringRunId: string;
    readonly result: ReturnType<typeof assignedBotOutcome>;
  }) {
    const now = yield* DateTime.now;
    const neverStartedBefore = DateTime.formatIso(
      DateTime.subtract(now, { hours: NEVER_STARTED_AFTER_HOURS }),
    );
    const retryGraceBefore = DateTime.formatIso(
      DateTime.subtract(now, { minutes: CONTINUATION_RETRY_GRACE_MINUTES }),
    );
    const rows = yield* sql<{
      message_id: string;
      bot_id: string;
      logical_bot_id: string | null;
      config_revision: number | null;
      origin: BotRunOrigin | null;
      task_id: string | null;
      thread_id: string;
      trigger_type: string | null;
      provider: string | null;
      model: string | null;
      model_role: BotModelRole | null;
      fallback_reason: BotFallbackReason | null;
      invoker_thread_id: string | null;
      requested_at: string;
      timed_out: number;
      run_id: string | null;
      started_at: string | null;
      answering_run_id: string | null;
      status: string | null;
      completed_at: string | null;
      attempt_id: string | null;
      attempts: number;
      failure_class: string | null;
      reported: string | null;
    }>`
      SELECT c.message_id, c.bot_id, c.logical_bot_id, c.config_revision, c.origin, c.task_id,
        c.thread_id, json_extract(request.payload_json, '$.triggerType') AS trigger_type,
        json_extract(request.payload_json, '$.provider') AS provider,
        json_extract(request.payload_json, '$.model') AS model,
        json_extract(request.payload_json, '$.botModelRole') AS model_role,
        json_extract(request.payload_json, '$.botFallbackReason') AS fallback_reason,
        c.invoker_thread_id, c.requested_at, c.timed_out, c.run_id, c.started_at,
        leaf.run_id AS answering_run_id, leaf.status, leaf.completed_at,
        json_extract(leaf.payload_json, '$.activeAttemptId') AS attempt_id,
        (SELECT COUNT(*) FROM orchestration_v2_projection_run_attempts a
          WHERE a.run_id IN (SELECT value FROM json_each(c.chain) UNION SELECT leaf.run_id UNION SELECT c.run_id)) AS attempts,
        (SELECT json_extract(i.payload_json, '$.failure.class')
          FROM orchestration_v2_projection_turn_items i
          WHERE i.thread_id = c.thread_id AND i.run_id = leaf.run_id
            AND i.type = 'error' AND i.status = 'failed'
          ORDER BY i.updated_at DESC, i.ordinal DESC LIMIT 1) AS failure_class,
        json_extract(report.payload_json, '$.reason') AS reported
      FROM (
        SELECT b.message_id, b.bot_id, b.logical_bot_id, b.config_revision, b.origin, b.task_id,
          b.invoker_thread_id, b.requested_at, b.timed_out, b.thread_id, r.run_id,
          json_extract(r.payload_json, '$.startedAt') AS started_at,
          CASE WHEN r.run_id IS NULL THEN NULL ELSE (
            WITH RECURSIVE chain(run_id, depth) AS (
              SELECT COALESCE(f.run_id,r.run_id), 0
              UNION ALL
              SELECT (
                SELECT s.run_id FROM orchestration_v2_projection_runs AS s
                  INDEXED BY orchestration_v2_projection_runs_restart_continuation_idx
                WHERE s.thread_id = b.thread_id AND json_valid(s.payload_json)
                  AND json_extract(s.payload_json, '$.restartContinuationOfRunId') = +chain.run_id
                ORDER BY s.ordinal LIMIT 1
              ), chain.depth + 1
              FROM chain WHERE chain.run_id IS NOT NULL AND chain.depth < ${MAX_CONTINUATION_CHAIN}
            )
            SELECT json_group_array(run_id ORDER BY depth) FROM chain WHERE run_id IS NOT NULL
          ) END AS chain
        FROM ultra_bot_runs b
        LEFT JOIN orchestration_v2_projection_messages m
          ON b.run_id = '' AND m.message_id = b.message_id AND m.thread_id = b.thread_id
        LEFT JOIN orchestration_v2_projection_runs r
          ON r.run_id = COALESCE(NULLIF(b.run_id, ''), m.run_id) AND r.thread_id = b.thread_id
        LEFT JOIN orchestration_v2_projection_messages f
          ON f.message_id='bot-finish:'||b.message_id AND f.thread_id=b.thread_id
        WHERE b.terminal_recorded_at IS NULL
          AND ${checked ? sql`b.message_id = ${checked.messageId}` : sql`(b.invoker_status IS NOT 'pending' OR (${!checkAssignments} AND f.run_id IS NULL))`}
          AND (r.status IN ${sql.in(TERMINAL_STATUSES)}
            OR (r.run_id IS NULL AND b.requested_at < ${neverStartedBefore}))
      ) c
      LEFT JOIN ultra_bot_telemetry_events request ON request.event_id = 'bot.run.requested:' || c.message_id
      LEFT JOIN ultra_bot_telemetry_events report ON report.event_id = 'bot.outcome.reported:' || c.message_id
      LEFT JOIN orchestration_v2_projection_runs leaf
        ON leaf.run_id = COALESCE(${checked?.answeringRunId ?? null},json_extract(c.chain, '$[#-1]')) AND leaf.thread_id = c.thread_id
      LEFT JOIN orchestration_v2_effect_outbox e
        ON e.effect_id = 'effect:restart-continuation:' || leaf.run_id
      WHERE c.run_id IS NULL
        OR (leaf.status IN ${sql.in(TERMINAL_STATUSES)}
          AND (e.status IS NULL OR e.status NOT IN ('pending', 'running'))
          AND NOT (e.effect_id IS NULL AND leaf.status = 'failed'
            AND json_extract(leaf.payload_json, '$.restartContinuationOfRunId') IS NOT NULL
            AND leaf.completed_at IS NOT NULL AND leaf.completed_at > ${retryGraceBefore}))
      ORDER BY c.requested_at
      LIMIT ${SWEEP_LIMIT}`;
    for (const row of rows) {
      const outcome = outcomeOf(row.status, row.timed_out === 1) ?? "never_started";
      const result =
        checked && outcome === "completed"
          ? checked.result
          : describeOutcome(outcome, row.failure_class, checked ? null : row.reported);
      const occurredAt = row.completed_at ?? row.requested_at;
      const failed = outcome === "failed" || outcome === "timed_out" || outcome === "never_started";
      const claimed = yield* sql.withTransaction(
        Effect.gen(function* () {
          const updated =
            yield* sql`UPDATE ultra_bot_runs SET terminal_recorded_at = ${DateTime.formatIso(
              yield* DateTime.now,
            )} WHERE message_id=${row.message_id} AND terminal_recorded_at IS NULL RETURNING message_id`;
          if (updated.length === 0) return false;
          const fact = {
            occurredAt,
            botId: row.bot_id,
            // Runs from before telemetry have no captured identity: keep the local id and leave
            // the revision unknown rather than attribute them to today's configuration.
            logicalBotId: row.logical_bot_id ?? row.bot_id,
            configRevision: row.config_revision,
            triggerId: row.task_id,
            occurrenceId: triggerOccurrenceId(row.message_id, row.task_id) ?? null,
            executionId: row.message_id,
            // The run the request started; the attempt belongs to `answeringRunId`, which ended it.
            runId: row.run_id,
            attemptId: row.attempt_id,
            payload: {
              outcome,
              ...result,
              ...(checked ? { assignmentChecked: true } : {}),
              threadId: row.thread_id,
              triggerType: row.trigger_type,
              provider: row.provider,
              model: row.model,
              botModelRole: row.model_role,
              botFallbackReason: row.fallback_reason,
              // Runs from before origins were stored: MCP and trigger runs are still recognizable,
              // but a manual run and a composer run look the same.
              origin:
                row.origin ??
                (row.invoker_thread_id !== null
                  ? "mcp"
                  : row.task_id !== null
                    ? "trigger"
                    : "unknown"),
              requestedAt: row.requested_at,
              startedAt: row.started_at,
              completedAt: row.completed_at,
              queueDelayMs: millisBetween(row.requested_at, row.started_at),
              durationMs: millisBetween(row.started_at, row.completed_at),
              attempts: row.attempts,
              answeringRunId: row.answering_run_id,
            },
          };
          for (const kind of failed
            ? ["bot.run.terminal", "bot.run.failed"]
            : ["bot.run.terminal"]) {
            yield* record({ ...fact, eventId: `${kind}:${row.message_id}`, kind });
          }
          return true;
        }),
      );
      if (!claimed) continue;
      const attribution = {
        botId: row.bot_id,
        triggerId: row.task_id,
        triggerType: row.trigger_type,
        botModelRole: row.model_role,
        botFallbackReason: row.fallback_reason,
      };
      yield* recordFinished(
        { ...attribution, messageId: row.message_id, provider: row.provider, model: row.model },
        result,
      );
      if (failed && Option.isSome(analytics)) {
        yield* analytics.value.record("bot.run.failed", {
          ...botAnalyticsProperties(attribution),
          provider: row.provider,
          model: row.model,
          outcome,
        });
      }
    }
    if (checked) return;
    const cutoff = DateTime.formatIso(
      DateTime.subtract(now, { days: BOT_TELEMETRY_RETENTION_DAYS }),
    );
    yield* sql`
      DELETE FROM ultra_bot_telemetry_events WHERE event_id IN (
        SELECT event_id FROM ultra_bot_telemetry_events WHERE occurred_at < ${cutoff} LIMIT ${PRUNE_LIMIT}
      )`;
  });

  return {
    checkAssignments,
    record,
    recordQuietly,
    configChanged,
    configDeleted,
    reportOutcome,
    sweepTerminalRuns,
  };
});
