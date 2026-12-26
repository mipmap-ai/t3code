import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Records the exact model a Bot run was requested with, so a redelivered request repeats it. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE ultra_bot_runs ADD COLUMN model_choice TEXT`;
});
