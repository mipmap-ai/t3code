import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("145_UltraBotMutations", (it) => {
  it.effect("starts existing tasks at revision 1 and ignores run-state writes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 144 });
      yield* sql`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json,
        project_id, workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
        created_by, creation_source, created_at, updated_at, last_run_status, run_count)
        VALUES ('t', 'T', 'P', 1, '{}', 'p', '{}', '{}', 'full-access', 'default', 'user', 'web',
          '2026-01-01', '2026-01-01', 'never', 0)`;
      yield* sql`INSERT INTO scheduled_tasks (task_id, title, prompt, enabled, schedule_json,
        project_id, workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
        created_by, creation_source, created_at, updated_at, last_run_status, run_count)
        VALUES (NULL, 'Corrupt', 'P', 1, '{}', 'p', '{}', '{}', 'full-access', 'default', 'user',
          'web', '2026-01-01', '2026-01-01', 'never', 0)`;

      yield* runMigrations({ toMigrationInclusive: 145 });

      assert.deepStrictEqual(yield* sql`SELECT task_id FROM scheduled_task_revisions`, [
        { task_id: "t" },
      ]);
      const revision = sql<{ revision: number }>`
        SELECT revision FROM scheduled_task_revisions WHERE task_id = 't'`;
      assert.deepStrictEqual(yield* revision, [{ revision: 1 }]);
      yield* sql`UPDATE scheduled_tasks SET last_run_status = 'running', run_count = 1,
        next_run_at = '2026-01-02', updated_at = '2026-01-02' WHERE task_id = 't'`;
      assert.deepStrictEqual(yield* revision, [{ revision: 1 }]);
      yield* sql`UPDATE scheduled_tasks SET enabled = 0 WHERE task_id = 't'`;
      assert.deepStrictEqual(yield* revision, [{ revision: 2 }]);

      yield* runMigrations();
      yield* sql`UPDATE scheduled_tasks SET send_mode = 'steer' WHERE task_id = 't'`;
      assert.deepStrictEqual(yield* revision, [{ revision: 3 }]);
      yield* sql`UPDATE scheduled_tasks SET run_count = 2 WHERE task_id = 't'`;
      assert.deepStrictEqual(yield* revision, [{ revision: 3 }]);
    }),
  );
});
