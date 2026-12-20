import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Per-field link groups, durable configuration patch receipts, and the index the Fleet read uses
 * for each Bot's latest evidence.
 *
 * Links live beside the definition, not inside it, so a full save from an older client keeps
 * them. A Bot deleted (or recreated under the same id) starts with no links.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE ultra_bot_field_links (
      bot_id TEXT NOT NULL,
      field TEXT NOT NULL,
      link_group_id TEXT NOT NULL,
      PRIMARY KEY (bot_id, field)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX ultra_bot_field_links_group ON ultra_bot_field_links(link_group_id)`;
  yield* sql`
    CREATE TRIGGER ultra_bot_field_links_delete AFTER DELETE ON ultra_bots
    BEGIN
      DELETE FROM ultra_bot_field_links WHERE bot_id = old.id;
    END
  `;

  // Only applied patches leave a receipt; a conflict or refusal can be retried as a new request.
  yield* sql`
    CREATE TABLE ultra_bot_patch_receipts (
      operation_id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      request_digest TEXT NOT NULL,
      result_json TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX ultra_bot_patch_receipts_applied ON ultra_bot_patch_receipts(applied_at)`;

  yield* sql`
    CREATE INDEX ultra_bot_telemetry_by_bot_kind
    ON ultra_bot_telemetry_events(bot_id, kind, occurred_at)
  `;
});
