import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Counts a standalone task's delivery choice as a trigger edit. The column arrived after the
 * revision trigger, and Bot triggers always queue, so only tasks without a Bot compare it.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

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
