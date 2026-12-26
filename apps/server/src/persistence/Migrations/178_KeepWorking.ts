import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE ultra_keep_working (
    thread_id TEXT PRIMARY KEY,
    generation TEXT NOT NULL,
    run_id TEXT,
    status TEXT NOT NULL,
    detail TEXT NOT NULL,
    due_ms INTEGER,
    attempts INTEGER NOT NULL,
    last_action TEXT NOT NULL,
    repeats INTEGER NOT NULL,
    wait_started_ms INTEGER
  )`;
  yield* sql`CREATE INDEX ultra_keep_working_due ON ultra_keep_working(due_ms) WHERE due_ms IS NOT NULL`;
});
