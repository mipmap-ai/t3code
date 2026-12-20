import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Stable Bot identity, configuration revisions, and a host-local execution telemetry outbox.
 *
 * A Bot's logical identity defaults to its own id, so `cloudMode: "any"` mirrors that reuse an
 * id on several hosts share one logical Bot. Different ids are never linked by name; only an
 * explicit write may point `logical_bot_id` elsewhere.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE ultra_bot_identities (
      bot_id TEXT PRIMARY KEY,
      logical_bot_id TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX ultra_bot_identities_logical ON ultra_bot_identities(logical_bot_id)`;
  yield* sql`INSERT INTO ultra_bot_identities (bot_id, logical_bot_id) SELECT id, id FROM ultra_bots`;

  // Triggers keep identity in the same transaction as every write, including older code paths.
  // Rows outlive a delete so a Bot recreated under the same id (a re-mirror) never reuses a
  // revision; recreating resets any explicit link.
  yield* sql`
    CREATE TRIGGER ultra_bot_identities_insert AFTER INSERT ON ultra_bots
    BEGIN
      INSERT INTO ultra_bot_identities (bot_id, logical_bot_id) VALUES (new.id, new.id)
      ON CONFLICT (bot_id) DO UPDATE SET logical_bot_id = new.id, revision = revision + 1;
    END
  `;
  yield* sql`
    CREATE TRIGGER ultra_bot_identities_revise AFTER UPDATE OF definition ON ultra_bots
    WHEN old.definition IS NOT new.definition
    BEGIN
      UPDATE ultra_bot_identities SET revision = revision + 1 WHERE bot_id = new.id;
    END
  `;

  // Events carry ids, closed enums and measurements only: never prompts, output or error text.
  yield* sql`
    CREATE TABLE ultra_bot_telemetry_events (
      event_id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL,
      kind TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      logical_bot_id TEXT NOT NULL,
      config_revision INTEGER,
      trigger_id TEXT,
      occurrence_id TEXT,
      execution_id TEXT,
      run_id TEXT,
      attempt_id TEXT,
      payload_json TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX ultra_bot_telemetry_by_bot ON ultra_bot_telemetry_events(logical_bot_id, occurred_at)`;
  yield* sql`CREATE INDEX ultra_bot_telemetry_by_time ON ultra_bot_telemetry_events(occurred_at)`;
  yield* sql`CREATE INDEX ultra_bot_telemetry_by_execution ON ultra_bot_telemetry_events(execution_id)`;

  // Terminal facts are observed after the fact; this marks runs already recorded.
  yield* sql`ALTER TABLE ultra_bot_runs ADD COLUMN terminal_recorded_at TEXT`;
  // Identity and revision captured with the request, so later facts describe the configuration
  // that ran rather than a later edit. Older runs keep NULL: their revision is unknown.
  yield* sql`ALTER TABLE ultra_bot_runs ADD COLUMN logical_bot_id TEXT`;
  yield* sql`ALTER TABLE ultra_bot_runs ADD COLUMN config_revision INTEGER`;
  // How the run was requested (manual, composer, mcp, trigger). NULL for older runs.
  yield* sql`ALTER TABLE ultra_bot_runs ADD COLUMN origin TEXT`;
  yield* sql`CREATE INDEX ultra_bot_runs_terminal_pending ON ultra_bot_runs(requested_at) WHERE terminal_recorded_at IS NULL`;
});
