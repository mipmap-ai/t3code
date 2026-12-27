import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILD_MIGRATION_HEAD, runMigrations } from "../src/persistence/Migrations.ts";
import * as ServerOwnership from "../src/serverOwnership.ts";
import { checkKeepWorkingRevisions, cjkIndexIsComplete } from "./migrate-ultra-db-rules.ts";
import {
  digestFile,
  partialBackup,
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

const migrateTo = (target: UltraUpgradeTarget, toMigrationInclusive: number) =>
  withDatabase(target.database, runMigrations({ toMigrationInclusive }));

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

const edit = (target: UltraUpgradeTarget, statement: string) =>
  withDatabase(
    target.database,
    Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(statement)),
  );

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

/** Lets a test see each named file operation, or fail it with a message. */
const watchFiles =
  (watch: (operation: "sync" | "rename" | "chmod", path: string) => string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const check = (operation: "sync" | "rename" | "chmod", path: string) =>
        Effect.suspend(() => {
          const description = watch(operation, path);
          return description === undefined
            ? Effect.void
            : Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: operation,
                  pathOrDescriptor: path,
                  description,
                }),
              );
        });
      return yield* effect.pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          chmod: (path, mode) => Effect.andThen(check("chmod", path), fs.chmod(path, mode)),
          rename: (from, to) => Effect.andThen(check("rename", to), fs.rename(from, to)),
          open: (path, options) =>
            Effect.map(fs.open(path, options), (file) =>
              Object.defineProperty(file, "sync", {
                value: Effect.andThen(check("sync", path), file.sync),
              }),
            ),
        }),
      );
    });

it.layer(Layer.merge(NodeServices.layer, Digest.layerWebCrypto))("migrate-ultra-db", (it) => {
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
      assert.deepStrictEqual(yield* inspect(target), {
        head: BUILD_MIGRATION_HEAD,
        rows: seededRows,
      });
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

  it.effect("upgrades from any shipped migration, and goes back to that one", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const target = yield* makeHome;
      yield* migrateTo(target, 150);
      const run = yield* applied(target);
      assert.match(path.basename(run.runDir), new RegExp(`^150-to-${BUILD_MIGRATION_HEAD}-[^-]+$`));
      assert.deepStrictEqual(yield* inspect(target), {
        head: BUILD_MIGRATION_HEAD,
        rows: seededRows,
      });
      assert.deepStrictEqual(yield* apply(target), { outcome: "current" });
      yield* restoreUltraDatabase(target, { runDir: run.runDir });
      assert.deepStrictEqual(yield* inspect(target), { head: 150, rows: seededRows });

      // Between a run's two ends, a database cannot have come from that run.
      yield* migrateTo(target, 151);
      const discard = { runDir: run.runDir, discardLaterWrites: true };
      assert.strictEqual(yield* reasonOf(restoreUltraDatabase(target, discard)), "history");
    }),
  );

  it.effect("keeps what users changed since a migration that ran before the upgrade", () =>
    Effect.gen(function* () {
      const target = yield* makeHome;
      yield* migrateTo(target, 160);
      yield* edit(target, "UPDATE scheduled_tasks SET send_mode = 'auto', last_run_queued = 1");
      yield* edit(
        target,
        "UPDATE orchestration_v2_projection_turn_items SET inline_work_output = 0",
      );
      yield* applied(target);
      const kept = yield* withDatabase(
        target.database,
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`
            SELECT DISTINCT send_mode, last_run_queued, inline_work_output
            FROM scheduled_tasks, orchestration_v2_projection_turn_items`,
        ),
      );
      assert.deepStrictEqual(kept, [
        { send_mode: "auto", last_run_queued: 1, inline_work_output: 0 },
      ]);
    }),
  );

  it.effect("accepts the exact search refresh from 0.1.17 and rejects a wrong derived value", () =>
    Effect.gen(function* () {
      const target = yield* makeHome;
      yield* migrateTo(target, 177);
      const payload = JSON.stringify({ text: "\\[数据库升级\\]", bookmarked: true });
      yield* withDatabase(
        target.database,
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`UPDATE orchestration_v2_projection_messages
            SET payload_json = ${payload}, search_text = NULL`,
        ),
      );
      yield* edit(
        target,
        `CREATE TRIGGER corrupt_pairs AFTER UPDATE OF search_text
         ON orchestration_v2_projection_messages
         BEGIN UPDATE orchestration_v2_projection_messages SET cjk_bigrams = 'wrong'
           WHERE rowid = NEW.rowid; END`,
      );
      const error = yield* Effect.flip(apply(target));
      assert.deepInclude(error, { reason: "changed" });
      assert.include(error.message, "orchestration_v2_projection_messages");
      yield* edit(target, "DROP TRIGGER corrupt_pairs");
      yield* applied(target);
      const messages = yield* withDatabase(
        target.database,
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`SELECT payload_json, search_text, cjk_bigrams
            FROM orchestration_v2_projection_messages`,
        ),
      );
      assert.deepStrictEqual(messages, [
        { payload_json: payload, search_text: "[数据库升级]", cjk_bigrams: "数据 据库 库升 升级" },
      ]);
    }),
  );

  it.effect("asks for a rule when the upgrade changes rows that no rule covers", () =>
    Effect.gen(function* () {
      const target = yield* makeHome;
      yield* edit(
        target,
        `CREATE TRIGGER unexpected AFTER UPDATE OF inline_work_output
         ON orchestration_v2_projection_turn_items
         BEGIN UPDATE ultra_bots SET definition = '{}'; END`,
      );
      const error = yield* Effect.flip(apply(target));
      assert.deepInclude(error, { reason: "changed" });
      assert.include(error.message, "ultra_bots)");
      assert.include(error.message, "rule in migrate-ultra-db-rules.ts");
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
    }),
  );

  it.effect("restores a first-format backup after a later build added migrations", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const target = yield* makeHome;
      const run = yield* applied(target);
      const { from, ...first } = run.manifest;
      assert.strictEqual(from, 145);
      yield* fs.writeFileString(
        `${run.runDir}/upgrade.json`,
        JSON.stringify({ ...first, ledger: first.ledger.slice(0, -1) }),
      );
      yield* restoreUltraDatabase(target, { runDir: run.runDir, discardLaterWrites: true });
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
      yield* edit(
        target,
        "UPDATE effect_sql_migrations SET name = 'DropUnusedNodeAndTurnItemIndexes' WHERE migration_id = 136",
      );
      const mixed = yield* Effect.flip(apply(target));
      assert.include(mixed.message, "136_UltraBots");
      assert.notInclude(mixed.message, "Regular T3 Code");
      const stock = yield* makeHome;
      yield* edit(stock, "DELETE FROM effect_sql_migrations WHERE migration_id > 136");
      yield* edit(
        stock,
        "UPDATE effect_sql_migrations SET name = 'DropUnusedNodeAndTurnItemIndexes' WHERE migration_id = 136",
      );
      assert.include(
        (yield* Effect.flip(apply(stock))).message,
        "Regular T3 Code has used this database",
      );
      yield* withDatabase(
        target.database,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE effect_sql_migrations SET name = 'UltraBots' WHERE migration_id = 136`;
          yield* sql`UPDATE effect_sql_migrations SET name = 'UltraBotMutations' WHERE migration_id = 145`;
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 140`;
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
      yield* edit(
        target,
        "CREATE TABLE orchestration_v2_projection_turn_item_ordinal_buckets (id TEXT)",
      );
      const error = yield* Effect.flip(apply(target));
      assert(error._tag === "MigrationError");
      assert.include(error.message, "171_");
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
      assert.isFalse(yield* fs.exists(target.staged));
      assert.deepStrictEqual(yield* fs.readDirectory(target.backupRoot), []);
    }),
  );

  it.effect(
    "accepts archived and hidden messages, and notices missing pairs or index entries",
    () =>
      Effect.gen(function* () {
        const archived = yield* makeHome;
        yield* edit(
          archived,
          "UPDATE orchestration_v2_projection_threads SET archived_at = '2026-12-22'",
        );
        yield* applied(archived);

        const target = yield* makeHome;
        const setHidden = (hidden: boolean) =>
          edit(
            target,
            `UPDATE orchestration_v2_projection_threads
           SET payload_json = json_set(payload_json, '$.lineage.hidden', json('${hidden}'))`,
          );
        yield* setHidden(true);
        yield* applied(target);
        const complete = withDatabase(target.database, cjkIndexIsComplete());
        assert.isTrue(yield* complete);
        yield* setHidden(false);
        assert.isTrue(yield* complete);
        yield* edit(target, "DELETE FROM orchestration_v2_message_cjk_search");
        assert.isFalse(yield* complete);
        yield* edit(target, "UPDATE orchestration_v2_projection_messages SET cjk_bigrams = NULL");
        assert.isFalse(yield* complete);
      }),
  );

  it.effect("never restores over a database in use or over another database", () =>
    Effect.gen(function* () {
      const target = yield* makeHome;
      const run = yield* applied(target);
      const discard = restoreUltraDatabase(target, {
        runDir: run.runDir,
        discardLaterWrites: true,
      });
      yield* withDatabase(
        target.database,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`BEGIN IMMEDIATE`;
          yield* sql`UPDATE ultra_bots SET definition = '{"name":"Renamed"}'`;
          assert.strictEqual(yield* reasonOf(discard), "in-use");
          yield* sql`COMMIT`;
        }),
      );
      const [{ definition }] = (yield* inspect(target)).rows.bots as [{ definition: string }];
      assert.strictEqual(definition, '{"name":"Renamed"}');

      yield* edit(
        target,
        "UPDATE effect_sql_migrations SET created_at = '2020-01-01 00:00:00' WHERE migration_id = 136",
      );
      assert.strictEqual(yield* reasonOf(discard), "history");
      yield* edit(
        target,
        "UPDATE effect_sql_migrations SET name = 'Other' WHERE migration_id = 136",
      );
      assert.strictEqual(yield* reasonOf(discard), "history");
      assert.strictEqual((yield* inspect(target)).head, BUILD_MIGRATION_HEAD);
    }),
  );

  it.effect("keeps work done after a restore that stopped part way", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const target = yield* makeHome;
      const run = yield* applied(target);
      const restore = restoreUltraDatabase(target, { runDir: run.runDir });
      yield* fs.makeDirectory(`${target.staged}/blocked`, { recursive: true });
      assert.strictEqual(yield* reasonOf(restore), "failed");
      yield* fs.remove(target.staged, { recursive: true });

      yield* edit(target, `UPDATE ultra_bots SET definition = '{"name":"Renamed"}'`);
      assert.strictEqual(yield* reasonOf(restore), "later-writes");
      const discard = restoreUltraDatabase(target, {
        runDir: run.runDir,
        discardLaterWrites: true,
      });
      for (const [operation, last] of [
        ["chmod", target.staged],
        ["sync", run.runDir],
        ["rename", target.database],
      ] as const) {
        assert.strictEqual(
          yield* reasonOf(discard).pipe(
            watchFiles((name, path) => (name === operation && path === last ? "full" : undefined)),
          ),
          "failed",
        );
        assert.deepStrictEqual((yield* fs.readDirectory(run.runDir)).toSorted(), [
          "backup.sqlite",
          "upgrade.json",
        ]);
      }
      assert.strictEqual((yield* inspect(target)).head, BUILD_MIGRATION_HEAD);

      // Once the database is replaced, the copy is the only one with the later work.
      let swapped = false;
      const unsaved = discard.pipe(
        watchFiles((name, path) => {
          swapped ||= name === "rename" && path === target.database;
          return swapped && name === "sync" && path === target.stateDir ? "full" : undefined;
        }),
      );
      assert.strictEqual(yield* reasonOf(unsaved), "failed");
      assert.strictEqual((yield* inspect(target)).head, 145);
      assert.isTrue(yield* fs.exists(`${run.runDir}/replaced-1.sqlite`));
    }),
  );

  it.effect(
    "clears what its own stopped run left, and nothing else, before it asks for space",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const target = yield* makeHome;
        const withLeftover = <A, E, R>(leftover: string, effect: Effect.Effect<A, E, R>) =>
          fs.writeFileString(leftover, "half a copy").pipe(
            Effect.andThen(effect),
            Effect.provideService(ReadVolume, () =>
              fs.exists(leftover).pipe(
                Effect.orDie,
                Effect.map((full) => ({ dev: 1n, freeBytes: full ? 1024 : 1024 ** 4 })),
              ),
            ),
          );
        const unfinished = (database: UltraUpgradeTarget) =>
          fs
            .lstat(database.database)
            .pipe(
              Effect.flatMap((info) =>
                partialBackup(
                  { ...database, backupRoot: target.backupRoot },
                  { ino: Option.getOrUndefined(info.ino) },
                ),
              ),
            );
        const others = [
          `${target.backupRoot}/145-to-175-manual/notes.txt`,
          `${target.backupRoot}/145-to-175-abcdef/replaced-1.sqlite`,
          yield* unfinished(yield* makeHome),
        ];
        for (const other of others) {
          yield* fs.makeDirectory(other.slice(0, other.lastIndexOf("/")), { recursive: true });
          yield* fs.writeFileString(other, "someone's work");
        }
        const run = yield* withLeftover(yield* unfinished(target), applied(target));
        yield* withLeftover(target.staged, restoreUltraDatabase(target, { runDir: run.runDir }));
        assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
        assert.isTrue(yield* fs.exists(run.backup));
        for (const other of others) {
          assert.strictEqual(yield* fs.readFileString(other), "someone's work");
        }
      }),
  );

  it.effect("saves the folder of a new backup root before it replaces the database", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = yield* makeHome;
      const parent = path.dirname(home.backupRoot);
      const target = { ...home, backupRoot: path.join(parent, "backups", "ultra") };
      for (const directory of [parent, path.join(parent, "backups"), target.backupRoot]) {
        const refused = apply(target).pipe(
          watchFiles((name, at) => (name === "sync" && at === directory ? "EPERM" : undefined)),
        );
        // The second attempt finds the folder that the first one made but could not save.
        for (const attempt of ["first", "second"]) {
          assert.strictEqual(yield* reasonOf(refused), "failed", `${attempt} at ${directory}`);
          assert.strictEqual((yield* inspect(target)).head, 145);
        }
      }
      const done: Array<string> = [];
      yield* apply({ ...home, backupRoot: path.join(parent, "fresh", "ultra") }).pipe(
        watchFiles((name, at) => void done.push(`${name} ${path.relative(parent, at)}`)),
      );
      const replaced = done.indexOf(`rename ${path.relative(parent, target.database)}`);
      assert.isAbove(replaced, 0);
      assert.includeMembers(done.slice(0, replaced), ["sync ", "sync fresh", "sync fresh/ultra"]);
    }),
  );

  it.effect("keeps the upgraded database when the backup is damaged or work came after it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const target = yield* makeHome;
      const run = yield* applied(target);
      const restore = restoreUltraDatabase(target, { runDir: run.runDir });
      const setHidden = (hidden: 0 | 1) =>
        edit(
          target,
          `UPDATE orchestration_v2_projection_turn_items SET inline_work_output = ${1 - hidden}`,
        );
      yield* setHidden(1);
      assert.strictEqual(yield* reasonOf(restore), "later-writes");
      yield* setHidden(0);
      yield* edit(target, "UPDATE scheduled_tasks SET last_run_queued = 1");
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
      assert.strictEqual((yield* inspect(target)).head, BUILD_MIGRATION_HEAD);

      // A record that was made to match the wrong file.
      const recordFile = `${run.runDir}/upgrade.json`;
      const record = yield* fs.readFileString(recordFile);
      const change = (statement: string) =>
        fs
          .writeFile(run.backup, good)
          .pipe(Effect.andThen(edit({ ...target, database: run.backup }, statement)));
      for (const [detail, replace] of [
        ["empty", fs.writeFileString(run.backup, "")],
        ["rows", change("UPDATE ultra_bots SET definition = '{}'")],
        [
          "136_UltraBots",
          change(
            "UPDATE effect_sql_migrations SET name = 'DropUnusedNodeAndTurnItemIndexes' WHERE migration_id = 136",
          ),
        ],
        ["history", fs.copyFile(target.database, run.backup)],
      ] as const) {
        yield* replace;
        const sha256 = yield* digestFile(run.backup);
        const { size } = yield* fs.stat(run.backup);
        yield* fs.writeFileString(
          recordFile,
          record
            .replace(`"bytes":${run.manifest.bytes}`, `"bytes":${size}`)
            .replace(run.manifest.sha256, sha256),
        );
        const refused = yield* Effect.flip(discard);
        assert.deepInclude(refused, { reason: "backup" });
        assert.include(refused.message, detail);
        assert.strictEqual((yield* inspect(target)).head, BUILD_MIGRATION_HEAD);
      }

      yield* fs.writeFile(run.backup, good);
      const bots = run.manifest.tables.find(({ name }) => name === "ultra_bots")!;
      const counted = (rows: number) => `"rows":${rows},"sha256":"${bots.sha256}"`;
      yield* fs.writeFileString(recordFile, record.replace(counted(1), counted(1_000_001)));
      assert.include((yield* Effect.flip(discard)).message, "rows are not the recorded ones");
      assert.strictEqual((yield* inspect(target)).head, BUILD_MIGRATION_HEAD);

      yield* fs.writeFileString(recordFile, record);
      const { kept } = yield* discard;
      assert.deepStrictEqual(yield* inspect(target), { head: 145, rows: seededRows });
      const replaced = yield* withDatabase(
        kept!,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql`SELECT DISTINCT last_run_queued FROM scheduled_tasks`;
        }),
      );
      assert.deepStrictEqual(replaced, [{ last_run_queued: 1 }]);
      yield* setHidden(0);
      assert.strictEqual(yield* reasonOf(restore), "later-writes");
    }),
  );

  it.effect(
    "backfills and verifies ultra_keep_working_revisions when upgrading a nonempty ultra_keep_working table",
    () =>
      Effect.gen(function* () {
        const target = yield* makeHome;
        yield* migrateTo(target, 178);
        yield* edit(
          target,
          `INSERT INTO ultra_keep_working VALUES
            ('bot-thread', 'gen-1', NULL, 'queued', '', 0, 0, '', 0, NULL),
            ('second-thread', 'gen-2', NULL, 'waiting', 'Build 42', 1000, 0, 'WAIT', 0, 500)`,
        );
        const run = yield* applied(target);
        const revisions = yield* withDatabase(
          target.database,
          Effect.flatMap(
            SqlClient.SqlClient,
            (sql) =>
              sql`SELECT thread_id, revision FROM ultra_keep_working_revisions ORDER BY thread_id`,
          ),
        );
        assert.deepStrictEqual(revisions, [
          { thread_id: "bot-thread", revision: 1 },
          { thread_id: "second-thread", revision: 1 },
        ]);

        const verify = withDatabase(target.database, checkKeepWorkingRevisions);
        assert.isUndefined(yield* verify);

        yield* edit(
          target,
          "UPDATE ultra_keep_working_revisions SET revision = 2 WHERE thread_id = 'bot-thread'",
        );
        assert.isDefined(yield* verify);
        yield* edit(
          target,
          "UPDATE ultra_keep_working_revisions SET revision = 1 WHERE thread_id = 'bot-thread'",
        );
        yield* edit(target, "INSERT INTO ultra_keep_working_revisions VALUES ('stray-thread', 1)");
        assert.isDefined(yield* verify);
        yield* edit(
          target,
          "DELETE FROM ultra_keep_working_revisions WHERE thread_id IN ('stray-thread', 'second-thread')",
        );
        assert.isDefined(yield* verify);

        yield* restoreUltraDatabase(target, { runDir: run.runDir, discardLaterWrites: true });
        assert.strictEqual((yield* inspect(target)).head, 178);
      }),
  );
});
