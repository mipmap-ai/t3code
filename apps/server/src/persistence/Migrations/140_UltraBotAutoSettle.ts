import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE ultra_bot_runs ADD COLUMN auto_settle INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE INDEX ultra_bot_auto_settle ON ultra_bot_runs(auto_settle) WHERE auto_settle = 1`;
});
