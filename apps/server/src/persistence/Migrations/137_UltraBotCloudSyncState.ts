import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Durable cloud Bot sync journal and monotonic revision counter.
 *
 * Triggers maintain pending delete/unlink/recreate/rotation/secret-change intents
 * atomically inside the same SQLite transaction as local `ultra_bots` and
 * `scheduled_tasks` mutations — never storing raw webhook tokens or secrets.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE ultra_bot_cloud_sync_meta (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      revision INTEGER NOT NULL DEFAULT 0,
      synced_revision INTEGER NOT NULL DEFAULT 0,
      last_synced_time_zone TEXT
    )
  `;

  yield* sql`
    INSERT INTO ultra_bot_cloud_sync_meta (singleton, revision, synced_revision, last_synced_time_zone)
    VALUES (
      1,
      CASE WHEN EXISTS (
        SELECT 1 FROM ultra_bots WHERE json_extract(definition, '$.cloudMode') IS NOT NULL
      ) THEN 1 ELSE 0 END,
      0,
      NULL
    )
  `;

  yield* sql`
    CREATE TABLE ultra_bot_cloud_sync_intents (
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      intent TEXT NOT NULL,
      revision INTEGER NOT NULL,
      PRIMARY KEY (entity_type, entity_id, intent)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TRIGGER ultra_bot_cloud_sync_bot_insert
    AFTER INSERT ON ultra_bots
    WHEN json_extract(new.definition, '$.cloudMode') IS NOT NULL
    BEGIN
      UPDATE ultra_bot_cloud_sync_meta SET revision = revision + 1 WHERE singleton = 1;
      DELETE FROM ultra_bot_cloud_sync_intents
      WHERE entity_type = 'bot' AND entity_id = new.id AND intent IN ('delete', 'unlink');
      INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
      VALUES ('bot', new.id, 'recreate', (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1))
      ON CONFLICT (entity_type, entity_id, intent) DO UPDATE SET revision = excluded.revision;
    END
  `;

  yield* sql`
    CREATE TRIGGER ultra_bot_cloud_sync_bot_update_unlink
    AFTER UPDATE OF definition ON ultra_bots
    WHEN json_extract(old.definition, '$.cloudMode') IS NOT NULL
      AND json_extract(new.definition, '$.cloudMode') IS NULL
    BEGIN
      UPDATE ultra_bot_cloud_sync_meta SET revision = revision + 1 WHERE singleton = 1;
      DELETE FROM ultra_bot_cloud_sync_intents
      WHERE entity_type = 'bot' AND entity_id = new.id AND intent = 'recreate';
      DELETE FROM ultra_bot_cloud_sync_intents
      WHERE entity_type = 'task'
        AND entity_id IN (SELECT task_id FROM scheduled_tasks WHERE bot_id = new.id)
        AND intent IN ('recreate', 'rotate_token', 'secret_changed');
      INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
      VALUES ('bot', new.id, 'unlink', (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1))
      ON CONFLICT (entity_type, entity_id, intent) DO UPDATE SET revision = excluded.revision;
    END
  `;

  yield* sql`
    CREATE TRIGGER ultra_bot_cloud_sync_bot_update_relink
    AFTER UPDATE OF definition ON ultra_bots
    WHEN json_extract(old.definition, '$.cloudMode') IS NULL
      AND json_extract(new.definition, '$.cloudMode') IS NOT NULL
    BEGIN
      UPDATE ultra_bot_cloud_sync_meta SET revision = revision + 1 WHERE singleton = 1;
      DELETE FROM ultra_bot_cloud_sync_intents
      WHERE entity_type = 'bot' AND entity_id = new.id AND intent IN ('delete', 'unlink');
      INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
      VALUES ('bot', new.id, 'recreate', (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1))
      ON CONFLICT (entity_type, entity_id, intent) DO UPDATE SET revision = excluded.revision;
      DELETE FROM ultra_bot_cloud_sync_intents
      WHERE entity_type = 'task'
        AND entity_id IN (SELECT task_id FROM scheduled_tasks WHERE bot_id = new.id)
        AND intent = 'delete';
      INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
      SELECT 'task', task_id, 'recreate', (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1)
      FROM scheduled_tasks
      WHERE bot_id = new.id
      ON CONFLICT (entity_type, entity_id, intent) DO UPDATE SET revision = excluded.revision;
    END
  `;

  yield* sql`
    CREATE TRIGGER ultra_bot_cloud_sync_bot_update_cloud
    AFTER UPDATE OF definition ON ultra_bots
    WHEN json_extract(old.definition, '$.cloudMode') IS NOT NULL
      AND json_extract(new.definition, '$.cloudMode') IS NOT NULL
      AND old.definition IS NOT new.definition
    BEGIN
      UPDATE ultra_bot_cloud_sync_meta SET revision = revision + 1 WHERE singleton = 1;
      DELETE FROM ultra_bot_cloud_sync_intents
      WHERE entity_type = 'bot' AND entity_id = new.id AND intent IN ('delete', 'unlink');
    END
  `;

  yield* sql`
    CREATE TRIGGER ultra_bot_cloud_sync_bot_delete
    AFTER DELETE ON ultra_bots
    WHEN json_extract(old.definition, '$.cloudMode') IS NOT NULL
    BEGIN
      UPDATE ultra_bot_cloud_sync_meta SET revision = revision + 1 WHERE singleton = 1;
      DELETE FROM ultra_bot_cloud_sync_intents
      WHERE entity_type = 'bot' AND entity_id = old.id AND intent IN ('unlink', 'recreate');
      INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
      VALUES ('bot', old.id, 'delete', (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1))
      ON CONFLICT (entity_type, entity_id, intent) DO UPDATE SET revision = excluded.revision;
    END
  `;

  yield* sql`
    CREATE TRIGGER ultra_bot_cloud_sync_task_insert
    AFTER INSERT ON scheduled_tasks
    WHEN new.bot_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ultra_bots
        WHERE id = new.bot_id AND json_extract(definition, '$.cloudMode') IS NOT NULL
      )
    BEGIN
      UPDATE ultra_bot_cloud_sync_meta SET revision = revision + 1 WHERE singleton = 1;
      DELETE FROM ultra_bot_cloud_sync_intents
      WHERE entity_type = 'task' AND entity_id = new.task_id AND intent = 'delete';
      INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
      VALUES ('task', new.task_id, 'recreate', (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1))
      ON CONFLICT (entity_type, entity_id, intent) DO UPDATE SET revision = excluded.revision;
      INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
      SELECT 'task', new.task_id, 'secret_changed', (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1)
      WHERE new.webhook_secret IS NOT NULL
      ON CONFLICT (entity_type, entity_id, intent) DO UPDATE SET revision = excluded.revision;
    END
  `;

  yield* sql`
    CREATE TRIGGER ultra_bot_cloud_sync_task_update
    AFTER UPDATE OF title, enabled, schedule_json, webhook_token, webhook_secret ON scheduled_tasks
    WHEN new.bot_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ultra_bots
        WHERE id = new.bot_id AND json_extract(definition, '$.cloudMode') IS NOT NULL
      )
      AND (
        old.title IS NOT new.title
        OR old.enabled IS NOT new.enabled
        OR old.schedule_json IS NOT new.schedule_json
        OR old.webhook_token IS NOT new.webhook_token
        OR old.webhook_secret IS NOT new.webhook_secret
      )
    BEGIN
      UPDATE ultra_bot_cloud_sync_meta SET revision = revision + 1 WHERE singleton = 1;
      INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
      SELECT 'task', new.task_id, 'rotate_token', (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1)
      WHERE old.webhook_token IS NOT NULL
        AND new.webhook_token IS NOT NULL
        AND old.webhook_token != new.webhook_token
      ON CONFLICT (entity_type, entity_id, intent) DO UPDATE SET revision = excluded.revision;
      INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
      SELECT 'task', new.task_id, 'secret_changed', (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1)
      WHERE old.webhook_secret IS NOT new.webhook_secret
      ON CONFLICT (entity_type, entity_id, intent) DO UPDATE SET revision = excluded.revision;
    END
  `;

  yield* sql`
    CREATE TRIGGER ultra_bot_cloud_sync_task_delete
    AFTER DELETE ON scheduled_tasks
    WHEN old.bot_id IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ultra_bots
        WHERE id = old.bot_id AND json_extract(definition, '$.cloudMode') IS NOT NULL
      )
    BEGIN
      UPDATE ultra_bot_cloud_sync_meta SET revision = revision + 1 WHERE singleton = 1;
      DELETE FROM ultra_bot_cloud_sync_intents
      WHERE entity_type = 'task'
        AND entity_id = old.task_id
        AND intent IN ('recreate', 'rotate_token', 'secret_changed');
      INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
      VALUES ('task', old.task_id, 'delete', (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1))
      ON CONFLICT (entity_type, entity_id, intent) DO UPDATE SET revision = excluded.revision;
    END
  `;
});
