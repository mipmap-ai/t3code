import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../src/persistence/Migrations.ts";
import * as ServerOwnership from "../src/serverOwnership.ts";
import {
  markPending,
  ReadVolume,
  resolveTarget,
  restoreUltraDatabase,
  type UltraUpgradeTarget,
  upgradeUltraDatabase,
} from "./migrate-ultra-db.ts";

const TIME = "2026-12-20T10:00:00.000Z";

const seedUltraRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects ${sql.insert({
    project_id: "project",
    title: "Project",
    workspace_root: "/repo",
    scripts_json: "[]",
    created_at: TIME,
    updated_at: TIME,
    pinned_at: TIME,
  })}`;
  yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
    thread_id: "bot-thread",
    project_id: "project",
    title: "Bot",
    default_provider: "claude",
    runtime_mode: "full-access",
    interaction_mode: "default",
    created_at: TIME,
    updated_at: TIME,
    payload_json: `{"tags":["bot"],"favorite":true}`,
  })}`;
  yield* sql`INSERT INTO orchestration_v2_projection_messages ${sql.insert({
    message_id: "message",
    thread_id: "bot-thread",
    role: "user",
    streaming: 0,
    created_at: TIME,
    updated_at: TIME,
    payload_json: `{"text":"数据库升级","bookmarked":true}`,
    search_text: "数据库升级",
  })}`;
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert({
    turn_item_id: "widget",
    thread_id: "bot-thread",
    ordinal: 1,
    type: "dynamic_tool",
    status: "completed",
    updated_at: TIME,
    payload_json: `{"toolName":"mcp__t3-code__t3_widget_set"}`,
    inline_work_output: 0,
  })}`;
  yield* sql`INSERT INTO ultra_bots ${sql.insert({
    id: "bot",
    definition: `{"name":"Night watch"}`,
    thread_id: "bot-thread",
  })}`;
  yield* sql`INSERT INTO ultra_bot_runs ${sql.insert({
    message_id: "message",
    bot_id: "bot",
    thread_id: "bot-thread",
    run_id: "run",
    assignment: "Check the build",
    requested_at: TIME,
    mode: "background",
  })}`;
  yield* sql`INSERT INTO ultra_bot_mutation_receipts ${sql.insert({
    operation_id: "operation",
    request_digest: "digest",
    result_json: "{}",
    applied_at: TIME,
  })}`;
  yield* Effect.forEach(
    ["bot-task", "plain-task"],
    (taskId) =>
      sql`INSERT INTO scheduled_tasks ${sql.insert({
        task_id: taskId,
        title: taskId,
        prompt: "Check",
        enabled: 1,
        schedule_json: "{}",
        project_id: "project",
        workspace_strategy_json: "{}",
        model_selection_json: "{}",
        runtime_mode: "full-access",
        interaction_mode: "default",
        created_by: "user",
        creation_source: "web",
        created_at: TIME,
        updated_at: TIME,
        last_run_status: "never",
        run_count: 0,
        bot_id: taskId === "bot-task" ? "bot" : null,
      })}`,
  );
});

const withDatabase = <A, E, R>(
  filename: string,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => Effect.scoped(Effect.provide(effect, NodeSqliteClient.layer({ filename })));

/** A T3 home at 145 whose Ultra rows are still in the log, as after a crash. */
const makeHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ultra-upgrade-" });
  const target = yield* resolveTarget({ baseDir });
  const seed = path.join(baseDir, "seed.sqlite");
  yield* fs.makeDirectory(target.stateDir, { recursive: true });
  yield* withDatabase(
    seed,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* runMigrations({ toMigrationInclusive: 145 });
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      yield* seedUltraRows;
      yield* fs.copyFile(seed, target.database);
      yield* fs.copyFile(`${seed}-wal`, `${target.database}-wal`);
    }),
  );
  return target;
});

const ultraRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return {
    bots: yield* sql`SELECT * FROM ultra_bots`,
    runs: yield* sql`SELECT message_id, bot_id, run_id, assignment FROM ultra_bot_runs`,
    receipts: yield* sql`SELECT * FROM ultra_bot_mutation_receipts`,
    revisions: yield* sql`SELECT * FROM scheduled_task_revisions ORDER BY task_id`,
    tasks: yield* sql`SELECT task_id, bot_id, prompt FROM scheduled_tasks ORDER BY task_id`,
    threads: yield* sql`SELECT thread_id, payload_json FROM orchestration_v2_projection_threads`,
    messages: yield* sql`SELECT message_id, payload_json FROM orchestration_v2_projection_messages`,
    projects: yield* sql`SELECT project_id, pinned_at FROM projection_projects`,
  };
});

const head = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly head: number }>`
    SELECT MAX(migration_id) AS head FROM effect_sql_migrations`;
  return rows[0]?.head;
});

const inspect = (target: UltraUpgradeTarget) =>
  withDatabase(target.database, Effect.all({ head, rows: ultraRows }));

const seededRows = {
  bots: [{ id: "bot", definition: `{"name":"Night watch"}`, thread_id: "bot-thread" }],
  runs: [{ message_id: "message", bot_id: "bot", run_id: "run", assignment: "Check the build" }],
  receipts: [
    { operation_id: "operation", request_digest: "digest", result_json: "{}", applied_at: TIME },
  ],
  revisions: [
    { task_id: "bot-task", revision: 1 },
    { task_id: "plain-task", revision: 1 },
  ],
  tasks: [
    { task_id: "bot-task", bot_id: "bot", prompt: "Check" },
    { task_id: "plain-task", bot_id: null, prompt: "Check" },
  ],
  threads: [{ thread_id: "bot-thread", payload_json: `{"tags":["bot"],"favorite":true}` }],
  messages: [{ message_id: "message", payload_json: `{"text":"数据库升级","bookmarked":true}` }],
  projects: [{ project_id: "project", pinned_at: TIME }],
};

const reasonOf = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flip(effect).pipe(
    Effect.map((error) => (error as { readonly reason?: unknown }).reason ?? error),
  );

const apply = (target: UltraUpgradeTarget) => upgradeUltraDatabase(target, { apply: true });

const applied = Effect.fnUntraced(function* (target: UltraUpgradeTarget) {
  const result = yield* apply(target);
  assert(result.outcome === "upgraded");
  return result.run;
});

it.layer(NodeServices.layer)("migrate-ultra-db", (it) => {
  it.effect("rehearses on a copy, upgrades keeping every Ultra row, and can go back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const target = yield* makeHome;

      assert.strictEqual(
        (yield* upgradeUltraDatabase(target, { apply: false })).outcome,
        "rehearsed",
      );
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
      assert.deepStrictEqual(yield* fs.readDirectory(target.backupRoot), []);

      const run = yield* applied(target);
      assert.deepStrictEqual(yield* inspect(target), { head: 175, rows: seededRows });
      assert.deepStrictEqual((yield* fs.readDirectory(run.runDir)).toSorted(), [
        "backup.sqlite",
        "upgrade.json",
      ]);
      assert.strictEqual((yield* fs.stat(run.runDir)).mode & 0o777, 0o700);
      assert.strictEqual((yield* fs.stat(run.backup)).mode & 0o777, 0o600);
      yield* withDatabase(
        target.database,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          assert.deepStrictEqual(
            yield* sql`SELECT DISTINCT send_mode, last_run_queued FROM scheduled_tasks`,
            [{ send_mode: "queue", last_run_queued: 0 }],
          );
          assert.deepStrictEqual(
            yield* sql`SELECT inline_work_output FROM orchestration_v2_projection_turn_items`,
            [{ inline_work_output: 1 }],
          );
        }),
      );
      assert.deepStrictEqual(yield* apply(target), { outcome: "current" });

      yield* restoreUltraDatabase(target, { runDir: run.runDir });
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
    }),
  );

  it.effect("changes nothing while a server or another program has the database", () =>
    Effect.gen(function* () {
      const target = yield* makeHome;
      yield* Effect.scoped(
        ServerOwnership.holdServerOwnershipLock(target.runtimeState).pipe(
          Effect.andThen(reasonOf(apply(target))),
          Effect.map((reason) => assert.strictEqual(reason, "in-use")),
        ),
      );
      yield* withDatabase(
        target.database,
        Effect.gen(function* () {
          yield* ultraRows;
          assert.strictEqual(yield* reasonOf(apply(target)), "in-use");
        }),
      );
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
    }),
  );

  it.effect("refuses a full disk, another history and a missing database before any backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const target = yield* makeHome;
      assert.strictEqual(
        yield* reasonOf(apply(target)).pipe(
          Effect.provideService(ReadVolume, () => Effect.succeed({ dev: 1n, freeBytes: 1024 })),
        ),
        "space",
      );
      yield* withDatabase(
        target.database,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE effect_sql_migrations SET name = 'StockName' WHERE migration_id = 145`;
        }),
      );
      assert.strictEqual(yield* reasonOf(apply(target)), "history");
      yield* withDatabase(
        target.database,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE effect_sql_migrations SET name = 'UltraBotMutations' WHERE migration_id = 145`;
          yield* runMigrations({ toMigrationInclusive: 150 });
        }),
      );
      assert.strictEqual(yield* reasonOf(apply(target)), "history");
      assert.deepStrictEqual(yield* fs.readDirectory(target.backupRoot), []);

      yield* fs.rename(target.database, `${target.stateDir}/state.sqlite`);
      assert.strictEqual(yield* reasonOf(apply(target)), "path");
    }),
  );

  it.effect("leaves the database alone when the upgrade fails on the copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const target = yield* makeHome;
      yield* withDatabase(
        target.database,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_ordinal_buckets (id TEXT)`;
        }),
      );
      yield* Effect.flip(apply(target));
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
      assert.isFalse(yield* fs.exists(target.pendingFile));
      assert.deepStrictEqual(yield* fs.readDirectory(target.backupRoot), []);
    }),
  );

  it.effect("puts the database back when a live step fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const target = yield* makeHome;
      const reason = yield* reasonOf(
        upgradeUltraDatabase(target, {
          apply: true,
          migrate: () =>
            runMigrations({ toMigrationInclusive: 160 }).pipe(
              Effect.andThen(Effect.die(new Error("disk went away"))),
            ),
        }),
      );
      assert.strictEqual(reason, "failed");
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
      assert.isFalse(yield* fs.exists(target.pendingFile));
      const failed = (yield* fs.readDirectory(target.stateDir)).filter((name) =>
        /\.replaced-.*-\d$/.test(name),
      );
      assert.lengthOf(failed, 1);
      assert.strictEqual(yield* withDatabase(`${target.stateDir}/${failed[0]}`, head), 160);
      yield* applied(target);
    }),
  );

  it.effect("recovers when the computer stops during the upgrade or during the restore", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const target = yield* makeHome;
      const run = yield* applied(target);
      yield* restoreUltraDatabase(target, { runDir: run.runDir });

      yield* markPending(target, run, "upgrading");
      yield* withDatabase(target.database, runMigrations({ toMigrationInclusive: 150 }));
      assert.strictEqual(yield* reasonOf(apply(target)), "pending");
      yield* restoreUltraDatabase(target, { runDir: run.runDir });
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });

      yield* markPending(target, run, "restoring");
      yield* fs.remove(target.database);
      yield* fs.writeFileString(`${target.database}.restore-${run.manifest.id}`, "half a copy");
      assert.strictEqual(yield* reasonOf(apply(target)), "path");
      yield* restoreUltraDatabase(target, { runDir: run.runDir });
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
      assert.isFalse(yield* fs.exists(target.pendingFile));
    }),
  );

  it.effect("keeps the upgraded database when the backup is damaged or work came after it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const target = yield* makeHome;
      const run = yield* applied(target);
      yield* withDatabase(
        target.database,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE ultra_bots SET definition = '{"name":"Renamed"}'`;
        }),
      );
      const restore = restoreUltraDatabase(target, { runDir: run.runDir });
      assert.strictEqual(yield* reasonOf(restore), "later-writes");

      const good = yield* fs.readFile(run.backup);
      const bad = Uint8Array.from(good);
      bad[bad.length - 1]! ^= 1;
      yield* fs.writeFile(run.backup, bad);
      const discard = restoreUltraDatabase(target, {
        runDir: run.runDir,
        discardLaterWrites: true,
      });
      assert.strictEqual(yield* reasonOf(discard), "backup");
      assert.strictEqual((yield* inspect(target)).head, 175);

      yield* fs.writeFile(run.backup, good);
      const { kept } = yield* discard;
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
      const replaced = yield* Effect.exit(withDatabase(kept!, ultraRows));
      assert(Exit.isSuccess(replaced));
      assert.deepStrictEqual(replaced.value.bots, [
        { id: "bot", definition: '{"name":"Renamed"}', thread_id: "bot-thread" },
      ]);
    }),
  );
});
