import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE ultra_bot_runs ADD COLUMN invoker_thread_id TEXT`;
  yield* sql`ALTER TABLE ultra_bot_runs ADD COLUMN invoker_status TEXT`;
  yield* sql`ALTER TABLE ultra_bot_runs ADD COLUMN invoker_notified_at TEXT`;
  yield* sql`CREATE INDEX ultra_bot_runs_invoker_pending ON ultra_bot_runs(invoker_status, invoker_thread_id) WHERE invoker_status = 'pending'`;
});
