import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // A queued execution must receive the exact instructions accepted at dispatch.
  yield* sql`ALTER TABLE ultra_bot_runs ADD COLUMN private_context TEXT`;
  yield* sql`
    CREATE TABLE ultra_bot_chats (
      thread_id TEXT PRIMARY KEY,
      bot_id TEXT REFERENCES ultra_bots(id) ON DELETE SET NULL,
      source TEXT
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX ultra_bot_chats_owner ON ultra_bot_chats(bot_id)`;
  yield* sql`
    CREATE TRIGGER ultra_bot_chats_detach BEFORE DELETE ON ultra_bots
    BEGIN
      UPDATE ultra_bot_chats SET bot_id = NULL, source = NULL WHERE bot_id = old.id;
    END
  `;
  yield* sql`
    CREATE TRIGGER ultra_bot_chats_delete AFTER DELETE ON orchestration_v2_projection_threads
    BEGIN
      DELETE FROM ultra_bot_chats WHERE thread_id = old.thread_id;
    END
  `;
});
