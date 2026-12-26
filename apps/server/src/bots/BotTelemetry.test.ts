import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { makeTestAnalytics } from "../../testkit/AnalyticsFixtures.ts";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { makeBotTelemetry } from "./BotTelemetry.ts";

const NOW = "2026-12-20T12:00:00.000Z";

it.effect("records a restarted Bot run once, when its continuation chain settles", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const sql = yield* SqlClient.SqlClient;
    const failures: unknown[] = [];
    const telemetry = yield* makeBotTelemetry.pipe(
      Effect.provideService(
        AnalyticsService,
        makeTestAnalytics((event, properties) =>
          Effect.sync(() => {
            failures.push({ event, properties });
            return true;
          }),
        ),
      ),
    );

    const request = (messageId: string, threadId: string, runId: string, timedOut = 0) =>
      sql`INSERT INTO ultra_bot_runs(message_id, bot_id, thread_id, run_id, assignment, requested_at, mode, timed_out, logical_bot_id, config_revision, origin)
        VALUES(${messageId}, 'bot-restart', ${threadId}, ${runId}, 'a', '2026-12-20T00:00:00.000Z', 'new_thread', ${timedOut}, 'bot-restart', 1, 'composer')`;
    const run = (
      runId: string,
      threadId: string,
      ordinal: number,
      status: string,
      completedAt: string | null,
      payload: Record<string, string>,
    ) =>
      sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json)
        VALUES(${runId}, ${threadId}, ${ordinal}, 'codex', ${status}, '2026-12-20T00:00:00.000Z', ${completedAt}, ${JSON.stringify(payload)})`;
    const attempt = (attemptId: string, threadId: string, runId: string) =>
      sql`INSERT INTO orchestration_v2_projection_run_attempts(attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
        VALUES(${attemptId}, ${threadId}, ${runId}, 1, 'node', 'codex', 'provider-thread', 'completed', '{}')`;
    const continuation = (threadId: string, sourceRunId: string, status: string) =>
      sql`INSERT INTO orchestration_v2_effect_outbox(effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at)
        VALUES(${`effect:restart-continuation:${sourceRunId}`}, 'command', ${threadId}, 'provider-runtime.continue', '{}', ${status}, ${NOW}, ${NOW}, ${NOW})`;
    const requested = (messageId: string, model: Record<string, string | null>) =>
      sql`INSERT INTO ultra_bot_telemetry_events(event_id,schema_version,kind,occurred_at,recorded_at,bot_id,logical_bot_id,payload_json)
        VALUES(${`bot.run.requested:${messageId}`}, 1, 'bot.run.requested', ${NOW}, ${NOW}, 'bot-restart', 'bot-restart', ${JSON.stringify(model)})`;
    const terminal = Effect.fnUntraced(function* () {
      const rows = yield* sql<{
        execution_id: string;
        run_id: string;
        attempt_id: string | null;
        payload_json: string;
      }>`SELECT execution_id, run_id, attempt_id, payload_json FROM ultra_bot_telemetry_events
        WHERE kind = 'bot.run.terminal' ORDER BY execution_id`;
      return rows.map(({ payload_json, ...row }) => ({
        ...row,
        payload: JSON.parse(payload_json),
      }));
    });

    // A restart cut the run and its continuation is owed, but no successor run exists yet.
    yield* request("message:restarted", "thread:restarted", "run-0");
    yield* run("run-0", "thread:restarted", 1, "interrupted", "2026-12-20T01:00:00.000Z", {
      startedAt: "2026-12-20T00:10:00.000Z",
      activeAttemptId: "attempt-0",
    });
    yield* attempt("attempt-0", "thread:restarted", "run-0");
    yield* continuation("thread:restarted", "run-0", "pending");
    // More deferred executions than one sweep reads must not hold back a settled one behind them.
    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120)
      INSERT INTO ultra_bot_runs(message_id, bot_id, thread_id, run_id, assignment, requested_at, mode)
      SELECT 'message:held:' || i, 'bot-restart', 'thread:held', 'run-held', 'a', '2026-12-19T00:00:00.000Z', 'new_thread' FROM n`;
    yield* run("run-held", "thread:held", 1, "interrupted", "2026-12-20T01:00:00.000Z", {});
    yield* continuation("thread:held", "run-held", "running");
    // An ordinary interrupt and a timeout owe no continuation.
    yield* request("message:stopped", "thread:stopped", "run-stopped");
    yield* run("run-stopped", "thread:stopped", 1, "interrupted", "2026-12-20T01:00:00.000Z", {});
    yield* request("message:timed-out", "thread:timed-out", "run-timed-out", 1);
    yield* requested("message:timed-out", {
      provider: "claudeAgent",
      model: "claude-opus-5-5",
      botModelRole: "secondary",
      botFallbackReason: "usage_limited",
    });
    yield* run("run-timed-out", "thread:timed-out", 1, "interrupted", NOW, {});
    yield* telemetry.sweepTerminalRuns();
    expect((yield* terminal()).map((row) => [row.execution_id, row.payload.outcome])).toEqual([
      ["message:stopped", "interrupted"],
      ["message:timed-out", "timed_out"],
    ]);

    // The continuation runs, fails before its prompt, and the failure reactor has not queued
    // its retry yet; then the retry completes the work.
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'
      WHERE effect_id = 'effect:restart-continuation:run-0'`;
    yield* run("run-1", "thread:restarted", 2, "running", null, {
      restartContinuationOfRunId: "run-0",
    });
    yield* telemetry.sweepTerminalRuns();
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'failed',
      completed_at = '2026-12-20T11:58:00.000Z' WHERE run_id = 'run-1'`;
    yield* attempt("attempt-1", "thread:restarted", "run-1");
    yield* telemetry.sweepTerminalRuns();
    expect(yield* terminal()).toHaveLength(2);
    yield* continuation("thread:restarted", "run-1", "succeeded");
    yield* run("run-2", "thread:restarted", 3, "completed", "2026-12-20T12:30:00.000Z", {
      restartContinuationOfRunId: "run-1",
      startedAt: "2026-12-20T12:00:00.000Z",
      activeAttemptId: "attempt-2",
    });
    yield* attempt("attempt-2", "thread:restarted", "run-2");
    yield* telemetry.sweepTerminalRuns();
    yield* telemetry.sweepTerminalRuns();

    const facts = yield* terminal();
    expect(facts).toHaveLength(3);
    expect(facts.find((row) => row.execution_id === "message:restarted")).toEqual({
      execution_id: "message:restarted",
      run_id: "run-0",
      attempt_id: "attempt-2",
      payload: expect.objectContaining({
        outcome: "completed",
        answeringRunId: "run-2",
        origin: "composer",
        startedAt: "2026-12-20T00:10:00.000Z",
        completedAt: "2026-12-20T12:30:00.000Z",
        attempts: 3,
      }),
    });

    // A failed continuation that gets no retry ends the execution once the grace passes.
    yield* request("message:abandoned", "thread:abandoned", "run-a0");
    yield* requested("message:abandoned", {
      provider: "codex",
      model: "gpt-6-sol",
      botModelRole: "primary",
      botFallbackReason: null,
    });
    yield* run("run-a0", "thread:abandoned", 1, "interrupted", "2026-12-20T01:00:00.000Z", {});
    yield* continuation("thread:abandoned", "run-a0", "succeeded");
    yield* run("run-a1", "thread:abandoned", 2, "failed", NOW, {
      restartContinuationOfRunId: "run-a0",
    });
    yield* telemetry.sweepTerminalRuns();
    expect((yield* terminal()).some((row) => row.execution_id === "message:abandoned")).toBe(false);
    yield* TestClock.adjust("10 minutes");
    yield* telemetry.sweepTerminalRuns();
    const abandoned = (yield* terminal()).find((row) => row.execution_id === "message:abandoned");
    expect(abandoned).toMatchObject({
      run_id: "run-a0",
      payload: {
        outcome: "failed",
        answeringRunId: "run-a1",
        provider: "codex",
        model: "gpt-6-sol",
        botModelRole: "primary",
        botFallbackReason: null,
      },
    });
    yield* telemetry.sweepTerminalRuns();
    yield* request("message:missing", "thread:missing", "");
    yield* TestClock.adjust("24 hours");
    yield* telemetry.sweepTerminalRuns();
    yield* telemetry.sweepTerminalRuns();
    expect(
      yield* sql`SELECT execution_id, json_extract(payload_json, '$.outcome') AS outcome,
      json_extract(payload_json, '$.threadId') AS thread_id FROM ultra_bot_telemetry_events
      WHERE kind = 'bot.run.failed' ORDER BY execution_id`,
    ).toEqual([
      { execution_id: "message:abandoned", outcome: "failed", thread_id: "thread:abandoned" },
      { execution_id: "message:missing", outcome: "never_started", thread_id: "thread:missing" },
      { execution_id: "message:timed-out", outcome: "timed_out", thread_id: "thread:timed-out" },
    ]);
    expect(failures).toEqual(
      [
        {
          outcome: "timed_out",
          provider: "claudeAgent",
          model: "claude-opus-5-5",
          botModelRole: "secondary",
          botFallbackReason: "usage_limited",
        },
        { outcome: "failed", provider: "codex", model: "gpt-6-sol", botModelRole: "primary" },
        // Requested before runs recorded their model.
        { outcome: "never_started", provider: null, model: null, botModelRole: null },
      ].map((facts) => ({
        event: "bot.run.failed",
        properties: {
          ...facts,
          botId: hashTelemetryId("bot-restart"),
          triggerId: null,
          triggerType: null,
        },
      })),
    );
    const [held] = yield* sql<{ count: number }>`
      SELECT COUNT(*) AS count FROM ultra_bot_telemetry_events WHERE execution_id LIKE 'message:held:%'`;
    expect(held?.count).toBe(0);
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);
