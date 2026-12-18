import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Private SQLite cache for AI-generated Bot search profiles keyed by Bot ID and
 * a deterministic job fingerprint. Completely separate from UltraBot RPC and cloud sync.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE ultra_bot_search_profiles (
      bot_id TEXT PRIMARY KEY REFERENCES ultra_bots(id) ON DELETE CASCADE,
      job_fingerprint TEXT NOT NULL,
      summary TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TRIGGER ultra_bot_search_profiles_bot_delete
    AFTER DELETE ON ultra_bots
    BEGIN
      DELETE FROM ultra_bot_search_profiles WHERE bot_id = old.id;
    END
  `;
});
