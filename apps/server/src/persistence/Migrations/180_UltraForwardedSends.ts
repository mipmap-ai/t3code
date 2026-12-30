import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE ultra_forwarded_sends (
    id TEXT PRIMARY KEY,
    client_session_id TEXT NOT NULL,
    client_label TEXT NOT NULL,
    client_request_id TEXT,
    thread_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    message TEXT NOT NULL,
    mode TEXT NOT NULL,
    fresh_context INTEGER NOT NULL,
    runtime_mode TEXT NOT NULL,
    interaction_mode TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL
  )`;
  yield* sql`CREATE UNIQUE INDEX idx_ultra_forwarded_sends_request
    ON ultra_forwarded_sends (client_session_id, client_request_id)
    WHERE client_request_id IS NOT NULL`;
  yield* sql`CREATE INDEX idx_ultra_forwarded_sends_status
    ON ultra_forwarded_sends (status, client_session_id)`;
});
