import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE ultra_bots (id TEXT PRIMARY KEY, definition TEXT NOT NULL, thread_id TEXT)`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN bot_id TEXT REFERENCES ultra_bots(id) ON DELETE CASCADE`;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN creator_bot_id TEXT`;
  yield* sql`CREATE TABLE ultra_bot_runs (
    message_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL, assignment TEXT NOT NULL, trigger_name TEXT, task_id TEXT,
    requested_at TEXT NOT NULL, mode TEXT NOT NULL, limit_minutes INTEGER, timed_out INTEGER NOT NULL DEFAULT 0
  )`;
  yield* sql`CREATE INDEX ultra_bot_history ON ultra_bot_runs(bot_id, requested_at DESC)`;
  yield* sql`CREATE INDEX ultra_bot_threads ON ultra_bot_runs(thread_id, requested_at DESC)`;
  yield* sql`CREATE INDEX ultra_bot_deadlines ON ultra_bot_runs(limit_minutes) WHERE limit_minutes IS NOT NULL AND timed_out = 0`;
});
