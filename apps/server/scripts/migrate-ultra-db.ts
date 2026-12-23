#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- shares the launcher's fsync and copy helpers, which work on plain Node paths and never open the locked database

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { Command, Flag } from "effect/cli";

import { deriveServerPaths } from "../src/config.ts";
import * as DatabaseMaintenance from "../src/persistence/DatabaseMaintenance.ts";
import {
  checkDatabaseFile,
  checkMigrationHistory,
  migrationManifest,
  runMigrations,
} from "../src/persistence/Migrations.ts";
import * as ServerOwnership from "../src/serverOwnership.ts";
import {
  applyStagedWal,
  copyDatabaseFile,
  copyWithoutOpening,
  syncDirectory,
  syncFile,
} from "../src/serviceLauncher.ts";

/** Ultra's last migration on upstream 0.1.16 and on 0.1.17. A server runs any later ones itself. */
const FROM_MIGRATION = 145;
const TO_MIGRATION = 175;

const MiB = 1024 ** 2;
const PENDING_FILE = "ultra-upgrade-pending.json";
const MANIFEST_FILE = "upgrade.json";
const BACKUP_FILE = "backup.sqlite";
const SIDECARS = ["-wal", "-shm", "-journal"] as const;
const TURN_ITEMS = "orchestration_v2_projection_turn_items";
// Derived from other rows by migration 171, so rows in it are not user writes.
const ORDINAL_BUCKETS = "orchestration_v2_projection_turn_item_ordinal_buckets";
// The rows migration 159 flags; keep in step with it.
const WIDGET_OUTPUT_HIDDEN = `(inline_work_output = 0 AND updated_at >= '2026-12-15'
  AND type = 'dynamic_tool' AND payload_json LIKE '%"toolName":"%t3_widget_set"%')`;

export class UltraUpgradeError extends Schema.TaggedError<UltraUpgradeError>()(
  "UltraUpgradeError",
  {
    reason: Schema.Literals([
      "path",
      "in-use",
      "history",
      "damaged",
      "space",
      "pending",
      "backup",
      "changed",
      "later-writes",
      "failed",
    ]),
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const TableDigest = Schema.Struct({
  name: Schema.String,
  columns: Schema.Array(Schema.String),
  /** Empty for a table SQLite addresses by rowid. */
  keys: Schema.Array(Schema.String),
  rows: Schema.Int,
  sha256: Schema.String,
});
type TableDigest = typeof TableDigest.Type;

const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  id: Schema.String,
  database: Schema.String,
  bytes: Schema.Int,
  sha256: Schema.String,
  tables: Schema.Array(TableDigest),
});
export type UltraUpgradeManifest = typeof Manifest.Type;

const Pending = Schema.Struct({
  runDir: Schema.String,
  phase: Schema.Literals(["upgrading", "restoring"]),
});

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest));
const decodePending = Schema.decodeUnknownEffect(Schema.fromJsonString(Pending));

export interface UltraUpgradeRun {
  readonly runDir: string;
  readonly backup: string;
  readonly manifest: UltraUpgradeManifest;
}

/** Free space by volume, so a test can fill one. */
export const ReadVolume = Context.Reference<typeof DatabaseMaintenance.readVolume>(
  "t3/scripts/migrate-ultra-db/ReadVolume",
  { defaultValue: () => DatabaseMaintenance.readVolume },
);

const upgradeError = (
  reason: UltraUpgradeError["reason"],
  detail: string,
  cause?: unknown,
): UltraUpgradeError =>
  new UltraUpgradeError({ reason, detail, ...(cause === undefined ? {} : { cause }) });

const files = <A>(description: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => upgradeError("failed", `Could not ${description}.`, cause),
  });

const statOf = (path: string) => NodeFS.lstatSync(path, { throwIfNoEntry: false });

/** Replaces a small file so a crash leaves the old or the new one, never part of either. */
const writeDurably = (path: string, value: unknown) =>
  Effect.flatMap(Path.Path, ({ dirname }) =>
    files(`write ${path}`, async () => {
      const staged = `${path}.tmp`;
      await NodeFSP.writeFile(staged, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
      await syncFile(staged);
      await NodeFSP.rename(staged, path);
      await syncDirectory(dirname(path));
    }),
  );

const sha256File = (path: string) =>
  files(`read ${path}`, async () => {
    const hash = NodeCrypto.createHash("sha256");
    for await (const chunk of NodeFS.createReadStream(path)) hash.update(chunk as Buffer);
    return hash.digest("hex");
  });

export interface UltraUpgradeTarget {
  readonly stateDir: string;
  readonly database: string;
  readonly runtimeState: string;
  readonly pendingFile: string;
  readonly backupRoot: string;
}

export interface UltraUpgradeTargetInput {
  readonly baseDir?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly backupRoot?: string | undefined;
}

export const resolveTarget = Effect.fn("migrateUltraDb.resolveTarget")(function* (
  input: UltraUpgradeTargetInput,
) {
  const path = yield* Path.Path;
  if ((input.baseDir === undefined) === (input.stateDir === undefined)) {
    return yield* upgradeError("path", "Pass exactly one of --base-dir and --state-dir.");
  }
  const baseDir = path.resolve(input.baseDir ?? path.dirname(input.stateDir!));
  const devUrl =
    input.stateDir !== undefined && path.basename(path.resolve(input.stateDir)) === "dev"
      ? new URL("http://localhost")
      : undefined;
  const paths = yield* deriveServerPaths(baseDir, devUrl);
  if (input.stateDir !== undefined && paths.stateDir !== path.resolve(input.stateDir)) {
    return yield* upgradeError(
      "path",
      `${input.stateDir} is not a T3 state directory. It must be named userdata or dev.`,
    );
  }
  const info = statOf(paths.dbPath);
  if (info !== undefined && (!info.isFile() || info.nlink !== 1)) {
    return yield* upgradeError(
      "path",
      `${paths.dbPath} is a link or shares its file with another path. Pass the directory that holds the real database.`,
    );
  }
  return {
    stateDir: paths.stateDir,
    database: paths.dbPath,
    runtimeState: paths.serverRuntimeStatePath,
    pendingFile: path.join(paths.stateDir, PENDING_FILE),
    backupRoot: path.resolve(input.backupRoot ?? path.join(baseDir, "ultra-upgrades")),
  } satisfies UltraUpgradeTarget;
});

const requireDatabase = Effect.fn("migrateUltraDb.requireDatabase")(function* (
  target: UltraUpgradeTarget,
) {
  const path = yield* Path.Path;
  if (statOf(target.database) !== undefined) return;
  const legacy = path.join(target.stateDir, "state.sqlite");
  return yield* upgradeError(
    "path",
    statOf(legacy) === undefined
      ? `There is no database at ${target.database}.`
      : `There is no database at ${target.database}, only state.sqlite from before 0.1.0. This script upgrades Ultra's statev2.sqlite.`,
  );
});

const inUse = (cause: unknown) =>
  upgradeError(
    "in-use",
    "A T3 server or another program has this database open. Stop it, then run this again. Nothing was changed.",
    cause,
  );

/** Holds the lock every server takes before it opens this state directory. */
const withOwnership = <A, E, R>(target: UltraUpgradeTarget, effect: Effect.Effect<A, E, R>) =>
  Effect.scoped(
    ServerOwnership.holdServerOwnershipLock(target.runtimeState).pipe(
      Effect.mapError(inUse),
      Effect.andThen(effect),
    ),
  );

const connect = (filename: string, readonly = false) =>
  NodeSqliteClient.layer({ filename, readonly });

const withConnection = <A, E, R>(
  filename: string,
  readonly: boolean,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) => Effect.scoped(Effect.provide(effect, connect(filename, readonly)));

/**
 * One connection holds the live database for all of `effect`. Nothing else in this process may open
 * the file meanwhile: closing any descriptor on it drops SQLite's locks.
 */
const withLiveDatabase = <A, E, R>(
  target: UltraUpgradeTarget,
  effect: Effect.Effect<A, E, R | SqlClient.SqlClient>,
) =>
  checkDatabaseFile(target.database).pipe(
    Effect.andThen(
      withConnection(
        target.database,
        false,
        DatabaseMaintenance.lockExclusively(target.database).pipe(
          Effect.andThen(Effect.exit(effect)),
        ),
      ),
    ),
    Effect.catchTags({
      DatabaseInUseError: (cause) => Effect.fail(inUse(cause)),
      MigrationError: (cause) => Effect.fail(upgradeError("history", cause.message, cause)),
      SqlError: (cause) =>
        Effect.fail(
          cause.reason._tag === "LockTimeoutError"
            ? inUse(cause)
            : upgradeError("damaged", `SQLite cannot read ${target.database}.`, cause),
        ),
    }),
    Effect.flatten,
  );

/** The settings a server upgrades under (`persistence/Sqlite.ts`). */
const migrationPragmas = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = NORMAL`;
  yield* sql`PRAGMA checkpoint_fullfsync = ON`;
  yield* sql`PRAGMA temp_store = FILE`;
});

const foldWal = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [result] = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
  if (result?.busy !== 0) {
    return yield* upgradeError("failed", "SQLite could not write its log into the database.");
  }
});

const manifestThrough = (id: number) => migrationManifest.filter(([entry]) => entry <= id);

/** Which upgrade state the recorded history is. Anything but these exact histories is refused. */
const readHistory = Effect.fn("migrateUltraDb.readHistory")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const recorded = yield* sql<{ readonly id: number; readonly name: string }>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  const head = recorded.at(-1)?.id ?? 0;
  const expected = manifestThrough(head);
  const exact =
    recorded.length === expected.length &&
    recorded.every(({ id, name }, index) => {
      const entry = expected[index]!;
      return entry[0] === id && entry[1] === name;
    });
  if (exact && head === FROM_MIGRATION) return "ready" as const;
  if (exact && head >= TO_MIGRATION) return "current" as const;
  if (exact && head > FROM_MIGRATION && head < TO_MIGRATION) return "partial" as const;
  return yield* upgradeError(
    "history",
    checkMigrationHistory(recorded).reason ??
      `This database's migration history (${recorded.length} steps, last ${head}) is not Ultra's history through ${FROM_MIGRATION}. Nothing was changed.`,
  );
});

const checkIntegrity = Effect.fn("migrateUltraDb.checkIntegrity")(function* (label: string) {
  const sql = yield* SqlClient.SqlClient;
  const integrity = yield* sql<{ readonly integrity_check: string }>`PRAGMA integrity_check`;
  if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
    return yield* upgradeError("damaged", `SQLite's integrity check failed on ${label}.`);
  }
  const orphans = yield* sql`PRAGMA foreign_key_check`;
  if (orphans.length > 0) {
    return yield* upgradeError(
      "damaged",
      `${orphans.length} rows in ${label} point at rows that do not exist.`,
    );
  }
});

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Each value with its type, without the rounding a JavaScript number would add. */
const cellSql = (table: string, column: string, index: number) => {
  const value =
    table === TURN_ITEMS && column === "inline_work_output"
      ? `CASE WHEN ${WIDGET_OUTPUT_HIDDEN} THEN 1 ELSE inline_work_output END`
      : quoted(column);
  return `typeof(${value}) AS t${index}, CASE typeof(${value})
    WHEN 'integer' THEN CAST(${value} AS TEXT)
    WHEN 'real' THEN format('%!.17g', ${value})
    WHEN 'text' THEN CAST(${value} AS BLOB)
    ELSE ${value} END AS v${index}`;
};

const DIGEST_PAGE_ROWS = 100;

/** Hashes every row of the table in key order. Row contents never leave this function. */
const digestTable = Effect.fn("migrateUltraDb.digestTable")(function* (
  table: Pick<TableDigest, "name" | "columns" | "keys">,
) {
  const sql = yield* SqlClient.SqlClient;
  const hash = NodeCrypto.createHash("sha256");
  const byRowid = table.keys.length === 0;
  const order = byRowid ? "rowid" : table.keys.map(quoted).join(", ");
  const cursorColumns = byRowid
    ? "CAST(rowid AS TEXT) AS k0"
    : table.keys.map((key, index) => `${quoted(key)} AS k${index}`).join(", ");
  const after = byRowid
    ? "rowid > CAST(? AS INTEGER)"
    : `(${order}) > (${table.keys.map(() => "?").join(", ")})`;
  const cells = table.columns.map((column, index) => cellSql(table.name, column, index)).join(", ");
  let cursor: ReadonlyArray<unknown> | undefined;
  let rows = 0;
  for (;;) {
    const page: ReadonlyArray<Record<string, unknown>> = yield* sql.unsafe<Record<string, unknown>>(
      `SELECT ${cursorColumns}, ${cells} FROM ${quoted(table.name)}
       ${cursor === undefined ? "" : `WHERE ${after}`} ORDER BY ${order} LIMIT ${DIGEST_PAGE_ROWS}`,
      cursor,
    );
    for (const row of page) {
      if (byRowid) hash.update(`#${String(row.k0)}`);
      for (let index = 0; index < table.columns.length; index += 1) {
        const value = row[`v${index}`];
        const bytes = value instanceof Uint8Array ? value : String(value);
        hash.update(`|${String(row[`t${index}`])}:${bytes.length}:`).update(bytes);
      }
    }
    rows += page.length;
    const last = page.at(-1);
    if (last === undefined || page.length < DIGEST_PAGE_ROWS) break;
    cursor = byRowid ? [last.k0] : table.keys.map((_, index) => last[`k${index}`]);
  }
  return { ...table, rows, sha256: hash.digest("hex") } satisfies TableDigest;
});

/** Ordinary tables, less SQLite's own, FTS storage and the migration ledger. */
const listTables = Effect.fn("migrateUltraDb.listTables")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql<{ readonly name: string; readonly wr: number }>`
    SELECT name, wr FROM pragma_table_list
    WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite\_%' ESCAPE '\\'
      AND name <> 'effect_sql_migrations'
    ORDER BY name
  `;
  return yield* Effect.forEach(tables, ({ name, wr }) =>
    sql<{ readonly name: string; readonly pk: number }>`
      SELECT name, pk FROM pragma_table_info(${name}) ORDER BY cid
    `.pipe(
      Effect.map((columns) => ({
        name,
        columns: columns.map((column) => column.name),
        keys:
          wr === 0
            ? []
            : columns
                .filter((column) => column.pk > 0)
                .toSorted((a, b) => a.pk - b.pk)
                .map((column) => column.name),
      })),
    ),
  );
});

const digestDatabase = Effect.fn("migrateUltraDb.digestDatabase")(function* () {
  return yield* Effect.forEach(yield* listTables(), digestTable);
});

/** The tables whose original columns no longer hold what `before` recorded. */
const changedTables = Effect.fn("migrateUltraDb.changedTables")(function* (
  before: ReadonlyArray<TableDigest>,
) {
  const present = new Map((yield* listTables()).map((table) => [table.name, table]));
  const changed: Array<string> = [];
  for (const table of before) {
    const now = present.get(table.name);
    if (now === undefined || table.columns.some((column) => !now.columns.includes(column))) {
      changed.push(table.name);
      continue;
    }
    const digest = yield* digestTable(table);
    if (digest.rows !== table.rows || digest.sha256 !== table.sha256) changed.push(table.name);
  }
  return changed;
});

/** Tables the upgrade added that already hold rows it did not write. */
const writtenNewTables = Effect.fn("migrateUltraDb.writtenNewTables")(function* (
  before: ReadonlyArray<TableDigest>,
) {
  const sql = yield* SqlClient.SqlClient;
  const known = new Set([...before.map((table) => table.name), ORDINAL_BUCKETS]);
  const added = (yield* listTables()).filter((table) => !known.has(table.name));
  const written = yield* Effect.filter(added, ({ name }) =>
    sql.unsafe(`SELECT 1 FROM ${quoted(name)} LIMIT 1`).pipe(Effect.map((rows) => rows.length > 0)),
  );
  return written.map((table) => table.name);
});

const databaseBytes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [size] = yield* sql<{ readonly bytes: number }>`
    SELECT page_count * page_size AS bytes FROM pragma_page_count, pragma_page_size
  `;
  return size?.bytes ?? 0;
});

const EXPECTED_STEPS = manifestThrough(TO_MIGRATION).filter(([id]) => id > FROM_MIGRATION);

const count = Effect.fnUntraced(function* (query: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql.unsafe<{ readonly count: number }>(query);
  return row?.count ?? 0;
});

/** Everything the 30 steps should have done, and nothing else. */
const verifyUpgraded = Effect.fn("migrateUltraDb.verifyUpgraded")(function* (
  before: ReadonlyArray<TableDigest>,
  label: string,
) {
  const wrong = (detail: string) => upgradeError("changed", `${detail} in ${label}.`);
  if ((yield* readHistory()) !== "current") {
    return yield* wrong(`The history does not end at ${TO_MIGRATION}`);
  }
  yield* checkIntegrity(label);
  const changed = yield* changedTables(before);
  if (changed.length > 0) {
    return yield* wrong(
      `The upgrade changed existing data it should not have (${changed.join(", ")})`,
    );
  }
  const written = yield* writtenNewTables(before);
  if (written.length > 0)
    return yield* wrong(`New tables already hold rows (${written.join(", ")})`);
  if (
    (yield* count(`SELECT COUNT(*) AS count FROM ${TURN_ITEMS} WHERE ${WIDGET_OUTPUT_HIDDEN}`)) > 0
  ) {
    return yield* wrong("Widget cards are still hidden from thread history");
  }
  if (
    (yield* count(
      "SELECT COUNT(*) AS count FROM scheduled_tasks WHERE send_mode <> 'queue' OR last_run_queued <> 0",
    )) > 0
  ) {
    return yield* wrong("Scheduled tasks did not keep queued delivery");
  }
  // Without FTS5's newer options migration 173 adds no index, and search scans messages instead.
  const indexed = yield* count(
    "SELECT COUNT(*) AS count FROM sqlite_schema WHERE name = 'orchestration_v2_message_cjk_search_docsize'",
  );
  if (
    indexed > 0 &&
    (yield* count("SELECT COUNT(*) AS count FROM orchestration_v2_message_cjk_search_docsize")) !==
      (yield* count(
        "SELECT COUNT(*) AS count FROM orchestration_v2_projection_messages WHERE cjk_bigrams IS NOT NULL",
      ))
  ) {
    return yield* wrong("The two-character search index does not cover every message");
  }
});

class RollBack extends Schema.TaggedError<RollBack>()("RollBack", {}) {}

/** Migration 175: a delivery change is a revision of a standalone task, and never of a Bot's. */
const verifyRevisions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const moved = yield* Effect.forEach(["IS NULL", "IS NOT NULL"], (owner) =>
    Effect.gen(function* () {
      const [task] = yield* sql.unsafe<{ readonly task_id: string }>(
        `SELECT task_id FROM scheduled_tasks JOIN scheduled_task_revisions USING (task_id)
         WHERE bot_id ${owner} ORDER BY task_id LIMIT 1`,
      );
      if (task === undefined) return undefined;
      const revision = sql<{ readonly revision: number }>`
        SELECT revision FROM scheduled_task_revisions WHERE task_id = ${task.task_id}
      `.pipe(Effect.map((rows) => rows[0]?.revision ?? 0));
      const before = yield* revision;
      yield* sql`UPDATE scheduled_tasks SET send_mode = 'auto' WHERE task_id = ${task.task_id}`;
      return (yield* revision) - before;
    }),
  );
  if ((moved[0] ?? 1) !== 1 || (moved[1] ?? 0) !== 0) {
    return yield* upgradeError("changed", "Task revisions do not follow delivery changes.");
  }
  return yield* new RollBack();
}).pipe(
  (effect) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect)),
  Effect.catchTags({ RollBack: () => Effect.void }),
);

const migrateAndVerify = Effect.fn("migrateUltraDb.migrateAndVerify")(function* (
  before: ReadonlyArray<TableDigest>,
  label: string,
  migrate: typeof runMigrations = runMigrations,
) {
  yield* migrationPragmas;
  const steps = yield* migrate({ toMigrationInclusive: TO_MIGRATION });
  const exact =
    steps.length === EXPECTED_STEPS.length &&
    steps.every(([id, name], index) => {
      const step = EXPECTED_STEPS[index]!;
      return step[0] === id && step[1] === name;
    });
  if (!exact) {
    return yield* upgradeError(
      "changed",
      `Expected steps ${FROM_MIGRATION + 1} to ${TO_MIGRATION} in ${label}, but ${steps.length} ran.`,
    );
  }
  if ((yield* runMigrations({ toMigrationInclusive: TO_MIGRATION })).length > 0) {
    return yield* upgradeError("changed", `A second upgrade of ${label} found more to do.`);
  }
  yield* foldWal;
  yield* verifyUpgraded(before, label);
});

interface SpaceNeed {
  readonly directory: string;
  readonly bytes: number;
}

const requireSpace = Effect.fn("migrateUltraDb.requireSpace")(function* (
  needs: ReadonlyArray<SpaceNeed>,
) {
  const readVolume = yield* ReadVolume;
  const volumes = new Map<bigint, { directory: string; free: number; needed: number }>();
  for (const { directory, bytes } of needs) {
    const { dev, freeBytes } = yield* readVolume(directory).pipe(
      Effect.mapError((cause) => upgradeError("space", cause.message, cause)),
    );
    const volume = volumes.get(dev) ?? { directory, free: freeBytes, needed: 256 * MiB };
    volume.needed += bytes;
    volumes.set(dev, volume);
  }
  for (const { directory, free, needed } of volumes.values()) {
    if (free >= needed) continue;
    return yield* upgradeError(
      "space",
      `The disk that holds ${directory} has ${DatabaseMaintenance.formatDatabaseBytes(free)} free and this needs ${DatabaseMaintenance.formatDatabaseBytes(needed)}.`,
    );
  }
});

/** What the live upgrade writes, and the restore it must always leave room for. */
const liveNeeds = Effect.fnUntraced(function* (
  target: UltraUpgradeTarget,
  bytes: number,
  growth: number,
) {
  return [
    { directory: target.stateDir, bytes: bytes + 2 * growth },
    { directory: yield* DatabaseMaintenance.sqliteTempDirectory, bytes: growth },
  ] satisfies ReadonlyArray<SpaceNeed>;
});

const readRun = Effect.fn("migrateUltraDb.readRun")(function* (
  target: UltraUpgradeTarget,
  runDir: string,
) {
  const path = yield* Path.Path;
  const backup = path.join(runDir, BACKUP_FILE);
  const bad = (detail: string, cause?: unknown) =>
    upgradeError("backup", `${detail} The database was not touched.`, cause);
  const manifest = yield* files("read the backup's record", () =>
    NodeFSP.readFile(path.join(runDir, MANIFEST_FILE), "utf8"),
  ).pipe(
    Effect.flatMap(decodeManifest),
    Effect.mapError((cause) => bad(`${runDir} is not a finished backup.`, cause)),
  );
  const info = statOf(backup);
  const live = statOf(target.database);
  if (manifest.database !== target.database) {
    return yield* bad(`The backup in ${runDir} is of ${manifest.database}.`);
  }
  if (
    info === undefined ||
    !info.isFile() ||
    (live !== undefined && info.dev === live.dev && info.ino === live.ino)
  ) {
    return yield* bad(`The backup in ${runDir} is missing or is the database itself.`);
  }
  if (info.size !== manifest.bytes || (yield* sha256File(backup)) !== manifest.sha256) {
    return yield* bad(`The backup in ${runDir} is damaged: its checksum does not match.`);
  }
  return { runDir, backup, manifest } satisfies UltraUpgradeRun;
});

const removeFiles = (paths: ReadonlyArray<string>) =>
  files("remove temporary files", () =>
    Promise.all(paths.map((path) => NodeFSP.rm(path, { force: true }))),
  );

const removeRun = (runDir: string) =>
  files(`remove ${runDir}`, () => NodeFSP.rm(runDir, { recursive: true, force: true }));

/** Copies the locked database and its log, then proves the copy on a connection of its own. */
const takeBackup = Effect.fn("migrateUltraDb.takeBackup")(function* (
  target: UltraUpgradeTarget,
  tables: ReadonlyArray<TableDigest>,
) {
  const path = yield* Path.Path;
  const runDir = yield* files("create the backup folder", async () => {
    await NodeFSP.mkdir(target.backupRoot, { recursive: true, mode: 0o700 });
    return NodeFSP.mkdtemp(path.join(target.backupRoot, "145-to-175-"));
  });
  return yield* fillBackup(target, tables, runDir).pipe(
    Effect.onError(() => Effect.ignore(removeRun(runDir))),
  );
});

const fillBackup = Effect.fn("migrateUltraDb.fillBackup")(function* (
  target: UltraUpgradeTarget,
  tables: ReadonlyArray<TableDigest>,
  runDir: string,
) {
  const path = yield* Path.Path;
  const backup = path.join(runDir, BACKUP_FILE);
  yield* files("copy the database", async () => {
    // `cp` in a child process, because closing a descriptor here would drop the lock.
    await copyDatabaseFile(target.database, backup, undefined, copyWithoutOpening);
    if ((statOf(`${target.database}-wal`)?.size ?? 0) > 0) {
      await copyDatabaseFile(
        `${target.database}-wal`,
        `${backup}-wal`,
        undefined,
        copyWithoutOpening,
      );
    }
    await applyStagedWal(backup);
    await NodeFSP.chmod(backup, 0o600);
    await syncFile(backup);
  });
  yield* withConnection(
    backup,
    true,
    Effect.gen(function* () {
      if ((yield* readHistory()) !== "ready") {
        return yield* upgradeError("backup", "The backup does not hold the database's history.");
      }
      yield* checkIntegrity("the backup");
      const changed = yield* changedTables(tables);
      if (changed.length > 0) {
        return yield* upgradeError(
          "backup",
          `The backup differs from the database (${changed.join(", ")}).`,
        );
      }
    }),
  );
  // A read-only connection leaves an empty log and its index behind.
  yield* removeFiles(SIDECARS.map((suffix) => `${backup}${suffix}`));
  const manifest: UltraUpgradeManifest = {
    version: 1,
    id: path.basename(runDir),
    database: target.database,
    bytes: NodeFS.statSync(backup).size,
    sha256: yield* sha256File(backup),
    tables,
  };
  yield* writeDurably(path.join(runDir, MANIFEST_FILE), manifest);
  yield* files("save the backup", () => syncDirectory(target.backupRoot));
  return { runDir, backup, manifest } satisfies UltraUpgradeRun;
});

/** Runs the whole upgrade on a copy of the backup. Returns how much the database grew. */
const rehearse = Effect.fn("migrateUltraDb.rehearse")(function* (run: UltraUpgradeRun) {
  const path = yield* Path.Path;
  const copy = path.join(run.runDir, "rehearsal.sqlite");
  const bytes = yield* files("copy the backup", async () => {
    await copyDatabaseFile(run.backup, copy);
    await NodeFSP.chmod(copy, 0o600);
  }).pipe(
    Effect.andThen(
      withConnection(
        copy,
        false,
        Effect.gen(function* () {
          yield* migrateAndVerify(run.manifest.tables, "the rehearsal copy");
          yield* verifyRevisions;
          return yield* databaseBytes;
        }),
      ),
    ),
    Effect.ensuring(
      Effect.ignore(removeFiles(["", ...SIDECARS].map((suffix) => `${copy}${suffix}`))),
    ),
  );
  return Math.max(0, bytes - run.manifest.bytes);
});

const readPending = Effect.fn("migrateUltraDb.readPending")(function* (target: UltraUpgradeTarget) {
  if (statOf(target.pendingFile) === undefined) return undefined;
  return yield* files("read the marker", () => NodeFSP.readFile(target.pendingFile, "utf8")).pipe(
    Effect.flatMap(decodePending),
    Effect.mapError((cause) =>
      upgradeError("pending", `Could not read ${target.pendingFile}.`, cause),
    ),
  );
});

/** Until this is cleared, the live database may be between two versions. */
export const markPending = (
  target: UltraUpgradeTarget,
  run: UltraUpgradeRun,
  phase: (typeof Pending.Type)["phase"],
) => writeDurably(target.pendingFile, { runDir: run.runDir, phase });

const clearPending = (target: UltraUpgradeTarget) =>
  files("clear the recovery marker", async () => {
    await NodeFSP.rm(target.pendingFile, { force: true });
    await syncDirectory(target.stateDir);
  });

/** Puts the backup back under the ownership lock, and keeps what it replaces beside it. */
const putBackupBack = Effect.fn("migrateUltraDb.putBackupBack")(function* (
  target: UltraUpgradeTarget,
  run: UltraUpgradeRun,
) {
  yield* requireSpace([{ directory: target.stateDir, bytes: run.manifest.bytes }]);
  yield* markPending(target, run, "restoring");
  const staged = `${target.database}.restore-${run.manifest.id}`;
  yield* files("stage the backup", async () => {
    await NodeFSP.rm(staged, { force: true });
    await copyDatabaseFile(run.backup, staged);
    await NodeFSP.chmod(staged, (statOf(target.database)?.mode ?? 0o600) & 0o777);
    await syncFile(staged);
  });
  if ((yield* sha256File(staged)) !== run.manifest.sha256) {
    return yield* upgradeError("backup", "The staged copy of the backup is damaged.");
  }
  const kept = yield* files("swap in the backup", async () => {
    let attempt = 1;
    const name = () => `${target.database}.replaced-${run.manifest.id}-${attempt}`;
    // An interrupted swap may have moved only the log. Its database joins it under the same name.
    while (
      statOf(name()) !== undefined ||
      SIDECARS.some(
        (suffix) => statOf(`${name()}${suffix}`) && statOf(`${target.database}${suffix}`),
      )
    ) {
      attempt += 1;
    }
    let moved = false;
    // The log goes first: beside the restored file SQLite would replay it.
    for (const suffix of [...SIDECARS, ""]) {
      if (statOf(`${target.database}${suffix}`) === undefined) continue;
      await NodeFSP.rename(`${target.database}${suffix}`, `${name()}${suffix}`);
      moved = true;
    }
    await NodeFSP.rename(staged, target.database);
    await syncDirectory(target.stateDir);
    return moved ? name() : undefined;
  });
  yield* withLiveDatabase(
    target,
    Effect.gen(function* () {
      const changed = yield* changedTables(run.manifest.tables);
      if ((yield* readHistory()) !== "ready" || changed.length > 0) {
        return yield* upgradeError("failed", "The restored database does not match its backup.");
      }
      yield* checkIntegrity("the restored database");
    }),
  );
  yield* clearPending(target);
  return kept;
});

export interface RestoreInput {
  readonly runDir: string;
  readonly discardLaterWrites?: boolean | undefined;
}

/** Returns the database to 145 from `runDir`. Refuses to drop work done since the backup. */
export const restoreUltraDatabase = Effect.fn("migrateUltraDb.restore")(function* (
  target: UltraUpgradeTarget,
  input: RestoreInput,
) {
  const path = yield* Path.Path;
  const runDir = path.resolve(input.runDir);
  if (statOf(target.stateDir) === undefined) {
    return yield* upgradeError("path", `There is no state directory at ${target.stateDir}.`);
  }
  return yield* withOwnership(
    target,
    Effect.gen(function* () {
      const pending = yield* readPending(target);
      if (pending !== undefined && pending.runDir !== runDir) {
        return yield* upgradeError(
          "pending",
          `The unfinished upgrade of this database started from ${pending.runDir}. Restore from there.`,
        );
      }
      const run = yield* readRun(target, runDir);
      // A restore that stopped part way already made this decision, and may have moved the database.
      if (pending?.phase !== "restoring" && input.discardLaterWrites !== true) {
        yield* requireDatabase(target);
        const { history, later } = yield* withLiveDatabase(
          target,
          Effect.gen(function* () {
            return {
              history: yield* readHistory(),
              later: [
                ...(yield* changedTables(run.manifest.tables)),
                ...(yield* writtenNewTables(run.manifest.tables)),
              ],
            };
          }),
        );
        if (later.length > 0) {
          return yield* upgradeError(
            "later-writes",
            `The database was used after this backup (${later.join(", ")}). Restoring would lose that work. Pass --discard-later-writes to do it anyway; the current database is kept beside it.`,
          );
        }
        if (history === "ready") {
          yield* clearPending(target);
          return { run, kept: undefined };
        }
      }
      return { run, kept: yield* putBackupBack(target, run) };
    }).pipe(Effect.uninterruptible),
  );
});

export interface UpgradeInput {
  readonly apply: boolean;
  /** Runs the live steps. Tests stop it part way. */
  readonly migrate?: typeof runMigrations | undefined;
}

export type UpgradeResult =
  | { readonly outcome: "current" }
  | {
      readonly outcome: "rehearsed" | "upgraded";
      readonly run: UltraUpgradeRun;
      readonly growthBytes: number;
    };

export const upgradeUltraDatabase = Effect.fn("migrateUltraDb.upgrade")(function* (
  target: UltraUpgradeTarget,
  input: UpgradeInput,
) {
  yield* requireDatabase(target);
  return yield* withOwnership(
    target,
    Effect.gen(function* () {
      const pending = yield* readPending(target);
      if (pending !== undefined) {
        return yield* upgradeError(
          "pending",
          `An earlier upgrade of this database did not finish. Restore it first: --restore ${pending.runDir}`,
        );
      }
      const attempt = yield* withLiveDatabase(
        target,
        Effect.gen(function* () {
          const history = yield* readHistory();
          if (history === "partial") {
            return yield* upgradeError(
              "history",
              "This database is part way through an upgrade. Restore it from the backup that upgrade made (--restore), then start again.",
            );
          }
          if (history === "current") {
            yield* checkIntegrity("the database");
            return undefined;
          }

          const file = NodeFS.statSync(target.database);
          const bytes = (yield* databaseBytes) + (statOf(`${target.database}-wal`)?.size ?? 0);
          const guess = Math.ceil(bytes / 2);
          yield* files("create the backup folder", () =>
            NodeFSP.mkdir(target.backupRoot, { recursive: true, mode: 0o700 }),
          );
          yield* requireSpace([
            { directory: target.backupRoot, bytes: 2 * bytes + 2 * guess },
            ...(yield* liveNeeds(target, bytes, guess)),
          ]);
          yield* checkIntegrity("the database");
          const run = yield* Effect.interruptible(
            Effect.flatMap(digestDatabase(), (tables) => takeBackup(target, tables)),
          );
          const growthBytes = yield* Effect.interruptible(rehearse(run)).pipe(
            Effect.tap((growth) =>
              Effect.flatMap(liveNeeds(target, run.manifest.bytes, growth), requireSpace),
            ),
            Effect.onError(() => Effect.ignore(removeRun(run.runDir))),
          );
          if (!input.apply) return { run, growthBytes, exit: Exit.void };

          const now = NodeFS.statSync(target.database);
          if (now.dev !== file.dev || now.ino !== file.ino || (yield* readHistory()) !== "ready") {
            return yield* upgradeError("changed", "The database changed during the rehearsal.");
          }
          const exit = yield* markPending(target, run, "upgrading").pipe(
            Effect.andThen(
              migrateAndVerify(run.manifest.tables, "the upgraded database", input.migrate),
            ),
            Effect.exit,
            Effect.uninterruptible,
          );
          return { run, growthBytes, exit };
        }),
      );
      if (attempt === undefined) return { outcome: "current" } as const;
      const { run, growthBytes, exit } = attempt;
      if (!input.apply) {
        yield* removeRun(run.runDir);
        return { outcome: "rehearsed", run, growthBytes } as const;
      }
      if (Exit.isSuccess(exit)) {
        yield* clearPending(target);
        return { outcome: "upgraded", run, growthBytes } as const;
      }
      // The connection is closed. Nobody else could write, so nothing after the backup is lost.
      const restored = yield* Effect.exit(putBackupBack(target, run));
      const cause = Cause.squash(exit.cause);
      return yield* upgradeError(
        "failed",
        Exit.isSuccess(restored)
          ? `The upgrade failed and the database is back at ${FROM_MIGRATION}. The failed copy is ${restored.value ?? "gone"} and the backup is ${run.runDir}.`
          : `The upgrade failed and so did the restore. Keep T3 stopped, then run --restore ${run.runDir}. ${Cause.pretty(restored.cause)}`,
        cause,
      );
    }).pipe(Effect.uninterruptible),
  );
});

export const migrateUltraDbCommand = Command.make(
  "migrate-ultra-db",
  {
    baseDir: Flag.String("base-dir").pipe(
      Flag.optional,
      Flag.withDescription("T3 home whose userdata/statev2.sqlite to upgrade."),
    ),
    stateDir: Flag.String("state-dir").pipe(
      Flag.optional,
      Flag.withDescription("State directory instead of a T3 home, such as <home>/userdata."),
    ),
    backupRoot: Flag.String("backup-root").pipe(
      Flag.optional,
      Flag.withDescription("Where backups go. Defaults to <home>/ultra-upgrades."),
    ),
    apply: Flag.Boolean("apply").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Upgrade the database. Without this, only a copy is upgraded."),
    ),
    restore: Flag.String("restore").pipe(
      Flag.optional,
      Flag.withDescription("Put back the backup in this folder instead of upgrading."),
    ),
    discardLaterWrites: Flag.Boolean("discard-later-writes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("With --restore: go back even though T3 wrote after the backup."),
    ),
  },
  (flags) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.restore) && flags.apply) {
        return yield* upgradeError("path", "Pass --apply or --restore, not both.");
      }
      const target = yield* resolveTarget({
        baseDir: Option.getOrUndefined(flags.baseDir),
        stateDir: Option.getOrUndefined(flags.stateDir),
        backupRoot: Option.getOrUndefined(flags.backupRoot),
      });
      if (Option.isSome(flags.restore)) {
        const { kept } = yield* restoreUltraDatabase(target, {
          runDir: flags.restore.value,
          discardLaterWrites: flags.discardLaterWrites,
        });
        yield* Console.log(
          `Restored ${target.database} to migration ${FROM_MIGRATION}. Start only the Ultra build from before this upgrade.${kept === undefined ? "" : ` The database it replaced is ${kept}.`}`,
        );
        return;
      }
      const result = yield* upgradeUltraDatabase(target, { apply: flags.apply });
      if (result.outcome === "current") {
        yield* Console.log(`${target.database} is already at migration ${TO_MIGRATION}.`);
        return;
      }
      const { manifest, runDir } = result.run;
      const rows = manifest.tables.reduce((total, table) => total + table.rows, 0);
      yield* Console.log(
        [
          result.outcome === "upgraded"
            ? `Upgraded ${target.database} from ${FROM_MIGRATION} to ${TO_MIGRATION}.`
            : `The upgrade works on a copy of ${target.database}. The database itself is unchanged; pass --apply to upgrade it.`,
          `  ${rows} rows in ${manifest.tables.length} tables unchanged, ${DatabaseMaintenance.formatDatabaseBytes(result.growthBytes)} added`,
          ...(result.outcome === "upgraded"
            ? [`  Backup: ${runDir}`, `  To go back: --restore ${runDir}`]
            : []),
        ].join("\n"),
      );
    }),
).pipe(
  Command.withDescription(
    `Upgrade a stopped Ultra database from migration ${FROM_MIGRATION} to ${TO_MIGRATION}, with a verified backup and a rehearsal first.`,
  ),
);

if (import.meta.main) {
  Command.run(migrateUltraDbCommand, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
