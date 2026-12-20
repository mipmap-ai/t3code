import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN pending_cloud_event TEXT`;
  yield* sql`
    CREATE TRIGGER clear_obsolete_cloud_event
    AFTER UPDATE OF schedule_json, project_id, enabled, bot_id ON scheduled_tasks
    WHEN old.pending_cloud_event IS NOT NULL AND (
      old.schedule_json IS NOT new.schedule_json OR old.project_id IS NOT new.project_id
      OR old.bot_id IS NOT new.bot_id OR new.enabled = 0
    )
    BEGIN
      UPDATE scheduled_tasks SET pending_cloud_event = NULL WHERE task_id = new.task_id;
    END
  `;
  yield* sql`
    CREATE TRIGGER clear_disabled_bot_events
    AFTER UPDATE OF definition ON ultra_bots
    WHEN json_extract(new.definition, '$.enabled') = 0
      OR json_extract(old.definition, '$.cloudMode') IS NOT json_extract(new.definition, '$.cloudMode')
    BEGIN
      UPDATE scheduled_tasks SET pending_cloud_event = NULL
      WHERE bot_id = new.id AND pending_cloud_event IS NOT NULL;
    END
  `;
});
