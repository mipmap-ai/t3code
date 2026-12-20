import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Trigger revisions and durable mutation receipts. Triggers raise revisions in every write path's
 * own transaction; rows outlive a delete so a recreated id never repeats one. Run state and a Bot
 * trigger's Bot-derived project, model and modes are not owned by the trigger.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE scheduled_task_revisions (
      task_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1)
    ) WITHOUT ROWID
  `;
  // `task_id` is a nullable rowid-table key; a corrupt row has no revision.
  yield* sql`
    INSERT INTO scheduled_task_revisions (task_id)
    SELECT task_id FROM scheduled_tasks WHERE task_id IS NOT NULL
  `;
  yield* sql`
    CREATE TRIGGER scheduled_task_revisions_insert AFTER INSERT ON scheduled_tasks
    WHEN new.task_id IS NOT NULL
    BEGIN
      INSERT INTO scheduled_task_revisions (task_id) VALUES (new.task_id)
      ON CONFLICT (task_id) DO UPDATE SET revision = revision + 1;
    END
  `;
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
        OR old.project_id IS NOT new.project_id
        OR old.workspace_strategy_json IS NOT new.workspace_strategy_json
        OR old.model_selection_json IS NOT new.model_selection_json
        OR old.runtime_mode IS NOT new.runtime_mode
        OR old.interaction_mode IS NOT new.interaction_mode))
    BEGIN
      UPDATE scheduled_task_revisions SET revision = revision + 1 WHERE task_id = new.task_id;
    END
  `;

  // Only applied steps leave a receipt; a conflict or refusal can be retried as a new request.
  // Results carry ids, revisions and times only, never secret values.
  yield* sql`
    CREATE TABLE ultra_bot_mutation_receipts (
      operation_id TEXT PRIMARY KEY,
      request_digest TEXT NOT NULL,
      result_json TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;
  yield* sql`CREATE INDEX ultra_bot_mutation_receipts_applied ON ultra_bot_mutation_receipts(applied_at)`;
});
