import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Adds per-schedule auto placement (`runs_on`), durable per-fireKey placement records so retries
 * and restarts never start two threads, and last-remote-run state for UI display and outcome
 * tracking across restarts.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN runs_on TEXT NOT NULL DEFAULT 'here'`;

  yield* sql`
    CREATE TABLE ultra_auto_launch_placements (
      request_key TEXT PRIMARY KEY,
      placement_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE ultra_scheduled_task_placements (
      fire_key TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      placement_json TEXT NOT NULL,
      environment_id TEXT,
      label TEXT,
      thread_id TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX idx_ultra_scheduled_task_placements_task_started
      ON ultra_scheduled_task_placements (task_id, started_at)
  `;

  yield* sql`
    CREATE TABLE ultra_scheduled_task_last_remote (
      task_id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      fire_key TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      label TEXT NOT NULL,
      thread_id TEXT,
      run_id TEXT,
      pending_outcome INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX idx_ultra_scheduled_task_last_remote_pending
      ON ultra_scheduled_task_last_remote (pending_outcome)
      WHERE pending_outcome = 1
  `;

  yield* sql`
    CREATE TRIGGER ultra_scheduled_task_runs_on_delete
    AFTER DELETE ON scheduled_tasks
    BEGIN
      DELETE FROM ultra_scheduled_task_placements WHERE task_id = old.task_id;
      DELETE FROM ultra_scheduled_task_last_remote WHERE task_id = old.task_id;
    END
  `;

  yield* sql`
    CREATE TRIGGER ultra_scheduled_task_last_remote_clear_on_run
    AFTER UPDATE OF last_run_status, last_run_at ON scheduled_tasks
    WHEN new.last_run_status = 'running'
    BEGIN
      DELETE FROM ultra_scheduled_task_last_remote WHERE task_id = new.task_id;
    END
  `;

  yield* sql`DROP TRIGGER scheduled_task_revisions_revise`;
  yield* sql`
    CREATE TRIGGER scheduled_task_revisions_revise AFTER UPDATE ON scheduled_tasks
    WHEN old.title IS NOT new.title
      OR old.prompt IS NOT new.prompt
      OR old.enabled IS NOT new.enabled
      OR old.schedule_json IS NOT new.schedule_json
      OR old.bot_id IS NOT new.bot_id
      OR old.gate_script IS NOT new.gate_script
      OR old.webhook_token IS NOT new.webhook_token
      OR old.webhook_secret IS NOT new.webhook_secret
      OR (new.bot_id IS NULL AND (
        old.thread_mode IS NOT new.thread_mode
        OR old.send_mode IS NOT new.send_mode
        OR old.runs_on IS NOT new.runs_on
        OR old.project_id IS NOT new.project_id
        OR old.workspace_strategy_json IS NOT new.workspace_strategy_json
        OR old.model_selection_json IS NOT new.model_selection_json
        OR old.runtime_mode IS NOT new.runtime_mode
        OR old.interaction_mode IS NOT new.interaction_mode))
    BEGIN
      UPDATE scheduled_task_revisions SET revision = revision + 1 WHERE task_id = new.task_id;
    END
  `;
});
