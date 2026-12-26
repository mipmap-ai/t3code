import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE ultra_keep_working_revisions (
    thread_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL
  )`;
  yield* sql`INSERT OR IGNORE INTO ultra_keep_working_revisions (thread_id, revision)
    SELECT thread_id, 1 FROM ultra_keep_working`;
});
