import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as Sqlite from "../persistence/Sqlite.ts";
import { hashTelemetryId } from "@t3tools/shared/telemetryId";
import { AnalyticsService } from "../telemetry/AnalyticsService.ts";
import { assignedBotOutcome, makeBotTelemetry } from "./BotTelemetry.ts";

const NOW = "2026-12-20T12:00:00.000Z";

it.effect("records a restarted Bot run once, when its continuation chain settles", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const sql = yield* SqlClient.SqlClient;
    const failures: unknown[] = [];
    const telemetry = yield* makeBotTelemetry.pipe(
      Effect.provideService(AnalyticsService, {
        record: (event, properties) =>
          Effect.sync(() => {
            if (event === "bot.run.failed") failures.push({ event, properties });
            return true;
          }),
        recordOwners: () => Effect.void,
        flush: Effect.void,
      }),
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

it.effect("gives every settled Bot run one outcome, from host facts before the Bot's report", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const sql = yield* SqlClient.SqlClient;
    const finished: Array<Readonly<Record<string, unknown>> | undefined> = [];
    const telemetry = yield* makeBotTelemetry.pipe(
      Effect.provideService(AnalyticsService, {
        record: (event, properties) =>
          Effect.sync(() => {
            if (event === "bot.run.finished") finished.push(properties);
            return true;
          }),
        recordOwners: () => Effect.void,
        flush: Effect.void,
      }),
    );
    const start = (name: string, status = "running") =>
      Effect.all([
        sql`INSERT INTO ultra_bot_runs(message_id, bot_id, thread_id, run_id, assignment, requested_at, mode)
          VALUES(${name}, 'bot', ${`thread:${name}`}, ${`run:${name}`}, 'a', ${NOW}, 'new_thread')`,
        sql`INSERT INTO orchestration_v2_projection_runs(run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES(${`run:${name}`}, ${`thread:${name}`}, 1, 'codex', ${status}, ${NOW}, '{}')`,
      ]);
    const settle = (name: string, status: string) =>
      sql`UPDATE orchestration_v2_projection_runs SET status = ${status}, completed_at = ${NOW}
        WHERE run_id = ${`run:${name}`}`;
    const outcomes = Effect.fnUntraced(function* () {
      const rows = yield* sql<{ execution_id: string; result: string }>`
        SELECT execution_id, json_extract(payload_json, '$.outcomeKind') || ':' ||
          json_extract(payload_json, '$.outcomeReason') || ':' ||
          json_extract(payload_json, '$.outcomeSource') AS result
        FROM ultra_bot_telemetry_events WHERE kind = 'bot.run.terminal'`;
      return Object.fromEntries(rows.map((row) => [row.execution_id, row.result]));
    });

    for (const name of ["silent", "stopped", "reported", "crashed", "background"])
      yield* start(name);
    yield* telemetry.reportOutcome("thread:reported", "still_working");
    yield* telemetry.reportOutcome("thread:reported", "nothing_to_do");
    // A Bot can say it finished and still have its run fail under it.
    yield* telemetry.reportOutcome("thread:crashed", "work_completed");
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES('error', 'thread:crashed', 'run:crashed', 1, 'error', 'failed', ${NOW},
        ${JSON.stringify({ failure: { class: "usage_limit", message: "Private text" } })})`;
    yield* telemetry.reportOutcome("thread:background", "still_working");
    // Not a Bot thread, and a Bot run that has not started, have nothing to report on.
    expect(yield* telemetry.reportOutcome("thread:other", "work_completed")).toBe(false);
    yield* start("queued", "queued");
    expect(yield* telemetry.reportOutcome("thread:queued", "work_completed")).toBe(false);

    for (const name of ["silent", "reported", "background"]) yield* settle(name, "completed");
    yield* settle("stopped", "interrupted");
    yield* settle("crashed", "failed");
    yield* telemetry.sweepTerminalRuns();
    yield* telemetry.sweepTerminalRuns();
    const settled = {
      silent: "unknown:not_reported:host",
      stopped: "unknown:interrupted:host",
      reported: "noop:nothing_to_do:bot",
      crashed: "failed:usage_limit:host",
      background: "unknown:still_working:bot",
    };
    expect(yield* outcomes()).toEqual(settled);
    expect(finished).toHaveLength(5);

    // Work left in the background fills in the unknown; known outcomes stay as recorded.
    yield* telemetry.reportOutcome("thread:background", "needs_decision");
    yield* telemetry.reportOutcome("thread:background", "work_completed");
    yield* telemetry.reportOutcome("thread:crashed", "work_completed");
    yield* telemetry.reportOutcome("thread:reported", "work_completed");
    expect(yield* outcomes()).toEqual({
      ...settled,
      background: "escalated:needs_decision:bot",
    });
    expect(finished).toHaveLength(6);
    const runKey = hashTelemetryId("background");
    expect(finished.filter((event) => event?.runKey === runKey)).toMatchObject([
      { outcome: "unknown", reason: "still_working", source: "bot" },
      { outcome: "escalated", reason: "needs_decision", source: "bot" },
    ]);
    expect(JSON.stringify(finished)).not.toContain("Private text");
  }).pipe(Effect.provide(Sqlite.layerMemory)),
);

it("checks the assigned actions before trusting a report or continuing a promise", () => {
  const task = "Install and launch Juniper.\n\nContext:\nThe other app is Cypress.";
  const outcome = (reply: string, reason: string | null = null) =>
    assignedBotOutcome("completed", task, reply, reason);
  expect(outcome("Installed Juniper. I will launch it next.")).toEqual({
    outcomeKind: "unknown",
    outcomeReason: "still_working",
    outcomeSource: "host",
  });
  expect(outcome("Installed Juniper. Launch is pending.", "work_completed")).toEqual({
    outcomeKind: "unknown",
    outcomeReason: "insufficient_evidence",
    outcomeSource: "host",
  });
  expect(outcome("Installed and launched Cypress.", "work_completed")).toEqual({
    outcomeKind: "unknown",
    outcomeReason: "insufficient_evidence",
    outcomeSource: "host",
  });
  expect(outcome("Installed and launched Juniper. Version 2 opened.", "work_completed")).toEqual({
    outcomeKind: "fixed",
    outcomeReason: "work_completed",
    outcomeSource: "bot",
  });
  expect(outcome("Juniper needs your approval to launch.")).toEqual({
    outcomeKind: "escalated",
    outcomeReason: "needs_decision",
    outcomeSource: "host",
  });
  expect(outcome("Juniper could not start.", "attempt_failed")).toEqual({
    outcomeKind: "failed",
    outcomeReason: "attempt_failed",
    outcomeSource: "bot",
  });
  expect(
    assignedBotOutcome("failed", task, "Installed and launched Juniper.", "work_completed"),
  ).toEqual({ outcomeKind: "failed", outcomeReason: "failed", outcomeSource: "host" });
  expect(
    assignedBotOutcome(
      "completed",
      "Report the Juniper status only.",
      "I will launch Juniper next.",
      null,
    ),
  ).toEqual({
    outcomeKind: "unknown",
    outcomeReason: "insufficient_evidence",
    outcomeSource: "host",
  });
});

it("uses the latest state of the assigned work even after a successful step", () => {
  const task = "Roll out Juniper and verify the canary.";
  for (const text of [
    "Waiting for compilation to finish.",
    "Still running the preflight command.",
    "Waiting for compilation before starting the rollout.",
    "I'll proceed with the canary once that completes.",
    "Running the staging command now.",
    "Updated the Juniper manifest. Running the preflight now.",
    "Verified Juniper staging. The canary build is queued.",
    "The release is building now.",
    "Checked Juniper. I'll promote it after the build.",
  ])
    expect(assignedBotOutcome("completed", task, text, null), text).toEqual({
      outcomeKind: "unknown",
      outcomeReason: "still_working",
      outcomeSource: "host",
    });
  expect(
    assignedBotOutcome(
      "completed",
      "Open the Juniper PR and wait for CI.",
      "Opened the Juniper PR and verified the diff. Watching CI now.",
      null,
    ),
  ).toEqual({ outcomeKind: "unknown", outcomeReason: "still_working", outcomeSource: "host" });
  for (const text of [
    "Rolled out Juniper and verified it. Another build is still running.",
    "Rolled out Juniper and verified it. I left the monitor running on purpose.",
    "Rolled out Juniper and verified it. I'll run it again if you want.",
    "Rolled out Juniper and verified it. The next check is scheduled for tomorrow.",
    "Rolled out Juniper and verified it. You can check the dashboard now.",
    "While waiting for the build I checked the logs. Rolled out Juniper and verified it.",
  ])
    expect(assignedBotOutcome("completed", task, text, null), text).toEqual({
      outcomeKind: "fixed",
      outcomeReason: "work_completed",
      outcomeSource: "host",
    });
  for (const verb of [
    "Roll out",
    "Enable",
    "Give access to",
    "Update",
    "Fix",
    "Merge",
    "Remove",
    "Configure",
  ])
    expect(
      assignedBotOutcome("completed", verb + " Juniper.", "Checked Juniper.", "work_completed"),
      verb,
    ).toEqual({
      outcomeKind: "unknown",
      outcomeReason: "insufficient_evidence",
      outcomeSource: "host",
    });
});

it("distinguishes a handoff, another review and an access failure from progress", () => {
  const assess = (task: string, text: string) => assignedBotOutcome("completed", task, text, null);
  expect(
    assess(
      "Verify Juniper tests.",
      "Verified Juniper tests. Reading the diff and running the gate is up to you.",
    ),
  ).toEqual({ outcomeKind: "fixed", outcomeReason: "work_completed", outcomeSource: "host" });
  expect(
    assess("Check the Juniper patch.", "Checked Juniper. A separate review is pending."),
  ).toEqual({
    outcomeKind: "unknown",
    outcomeReason: "insufficient_evidence",
    outcomeSource: "host",
  });
  expect(
    assess(
      "Read-only check of Juniper access.",
      "I could not verify Juniper access. No changes made.",
    ),
  ).toEqual({
    outcomeKind: "unknown",
    outcomeReason: "insufficient_evidence",
    outcomeSource: "host",
  });
});

it("keeps an unresolved next step open after an observation about another step", () => {
  expect(
    assignedBotOutcome(
      "completed",
      "Read-only inspection of Juniper builds.",
      "The Juniper build is running. I will verify the result. Found the earlier log.",
      null,
    ),
  ).toEqual({
    outcomeKind: "unknown",
    outcomeReason: "insufficient_evidence",
    outcomeSource: "host",
  });
});

it("distinguishes an active step from a clean workspace or idle host", () => {
  for (const text of [
    "Working tree clean.",
    "Nothing is running on this host.",
    "The service is still running and I left it alone.",
  ])
    expect(
      assignedBotOutcome("completed", "Update Juniper.", "Updated Juniper. " + text, null),
      text,
    ).toEqual({ outcomeKind: "fixed", outcomeReason: "work_completed", outcomeSource: "host" });
});
