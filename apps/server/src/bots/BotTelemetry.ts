import type { ScheduledTask, UltraBot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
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

export const makeBotTelemetry = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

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

  // Wait for the last restart continuation before marking the execution final. Filter pending
  // recoveries before LIMIT so they cannot crowd settled runs out of every sweep.
  const sweepTerminalRuns = Effect.fn("BotTelemetry.sweepTerminalRuns")(function* () {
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
    }>`
      SELECT c.message_id, c.bot_id, c.logical_bot_id, c.config_revision, c.origin, c.task_id,
        c.invoker_thread_id, c.requested_at, c.timed_out, c.run_id, c.started_at,
        leaf.run_id AS answering_run_id, leaf.status, leaf.completed_at,
        json_extract(leaf.payload_json, '$.activeAttemptId') AS attempt_id,
        (SELECT COUNT(*) FROM orchestration_v2_projection_run_attempts a
          WHERE a.run_id IN (SELECT value FROM json_each(c.chain))) AS attempts
      FROM (
        SELECT b.message_id, b.bot_id, b.logical_bot_id, b.config_revision, b.origin, b.task_id,
          b.invoker_thread_id, b.requested_at, b.timed_out, b.thread_id, r.run_id,
          json_extract(r.payload_json, '$.startedAt') AS started_at,
          CASE WHEN r.run_id IS NULL THEN NULL ELSE (
            WITH RECURSIVE chain(run_id, depth) AS (
              SELECT r.run_id, 0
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
        WHERE b.terminal_recorded_at IS NULL
          AND (r.status IN ${sql.in(TERMINAL_STATUSES)}
            OR (r.run_id IS NULL AND b.requested_at < ${neverStartedBefore}))
      ) c
      LEFT JOIN orchestration_v2_projection_runs leaf
        ON leaf.run_id = json_extract(c.chain, '$[#-1]') AND leaf.thread_id = c.thread_id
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
      const occurredAt = row.completed_at ?? row.requested_at;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* record({
            eventId: `bot.run.terminal:${row.message_id}`,
            kind: "bot.run.terminal",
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
          });
          yield* sql`UPDATE ultra_bot_runs SET terminal_recorded_at = ${DateTime.formatIso(
            yield* DateTime.now,
          )} WHERE message_id = ${row.message_id}`;
        }),
      );
    }
    const cutoff = DateTime.formatIso(
      DateTime.subtract(now, { days: BOT_TELEMETRY_RETENTION_DAYS }),
    );
    yield* sql`
      DELETE FROM ultra_bot_telemetry_events WHERE event_id IN (
        SELECT event_id FROM ultra_bot_telemetry_events WHERE occurred_at < ${cutoff} LIMIT ${PRUNE_LIMIT}
      )`;
  });

  return { record, recordQuietly, configChanged, configDeleted, sweepTerminalRuns };
});
