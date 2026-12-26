#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { deriveServerPaths } from "../src/config.ts";
import * as DatabaseMaintenance from "../src/persistence/DatabaseMaintenance.ts";
import {
  BUILD_MIGRATION_HEAD,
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
  syncFile,
} from "../src/serviceLauncher.ts";
import { MIGRATION_RULES, type MigrationRule, type TextRewrite } from "./migrate-ultra-db-rules.ts";

const MiB = 1024 ** 2;
const MANIFEST_FILE = "upgrade.json";
const BACKUP_FILE = "backup.sqlite";
// The copy a restore is making of the database it is about to replace.
const REPLACED_PARTIAL = "replaced.sqlite.partial";
const SIDECARS = ["-wal", "-shm", "-journal"] as const;

export class UltraUpgradeError extends Schema.TaggedError<UltraUpgradeError>()(
  "UltraUpgradeError",
  {
    reason: Schema.Literals([
      "path",
      "in-use",
      "history",
      "damaged",
      "space",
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

/** `effect_sql_migrations` rows. Their times tell one database's history from another's. */
const Ledger = Schema.Array(
  Schema.Struct({ id: Schema.Int, name: Schema.String, at: Schema.String }),
);
type Ledger = typeof Ledger.Type;

const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  /** The last migration in the backup. The first backups lack it, and all of them were at 145. */
  from: Schema.optional(Schema.Int),
  database: Schema.String,
  bytes: Schema.Int,
  sha256: Schema.String,
  /** The database before the upgrade, which the backup holds. */
  tables: Schema.Array(TableDigest),
  /** The same database just after it. */
  upgraded: Schema.Array(TableDigest),
  ledger: Ledger,
});
export type UltraUpgradeManifest = typeof Manifest.Type;

/** The migrations a run started from and ended at, whatever this build's last one is. */
const runRange = ({ from = 145, ledger }: UltraUpgradeManifest) => ({
  from,
  to: ledger.at(-1)?.id ?? 0,
});

const ManifestJson = Schema.fromJsonString(Manifest);
const decodeManifest = Schema.decodeUnknownEffect(ManifestJson);
const encodeManifest = Schema.encodeEffect(ManifestJson);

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

/** A launcher helper that works on plain paths. */
const files = <A>(description: string, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => upgradeError("failed", `Could not ${description}.`, cause),
  }).pipe(Effect.uninterruptible);

const orFail =
  (description: string) =>
  <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
    Effect.mapError(effect, (cause) => upgradeError("failed", `Could not ${description}.`, cause));

/** The path itself, never what a link points at. Reading it opens nothing. */
const statOf = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.lstat(path).pipe(
    Effect.map((info) => ({
      isFile: info.type === "File",
      dev: info.dev,
      ino: Option.getOrUndefined(info.ino),
      links: Option.getOrElse(info.nlink, () => 1n),
      mode: info.mode & 0o777,
      bytes: Number(info.size),
    })),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    orFail(`read ${path}`),
  );
});
type FileFacts = NonNullable<Effect.Success<ReturnType<typeof statOf>>>;

const fileBytes = (path: string) => Effect.map(statOf(path), (info) => info?.bytes ?? 0);

/** Makes the names in a directory durable. Any failure stops the run. */
const syncFolder = (directory: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* (yield* fs.open(directory, { flag: "r" })).sync;
    }),
  ).pipe(orFail(`save ${directory}`));

/** Creates a directory and any missing parents, each saved in the one above it. */
const makeDurableDirectory = Effect.fn("migrateUltraDb.makeDurableDirectory")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { dirname } = yield* Path.Path;
  const missing: Array<string> = [];
  let existing = directory;
  for (; (yield* statOf(existing)) === undefined; existing = dirname(existing)) {
    missing.unshift(existing);
  }
  // A run that stopped right after creating this one never saved it.
  yield* syncFolder(dirname(existing));
  for (const next of missing) {
    yield* fs.makeDirectory(next, { mode: 0o700 }).pipe(orFail("create the backup folder"));
    yield* syncFolder(dirname(next));
  }
});

/** Replaces a small file so a crash leaves the old or the new one, never part of either. */
const writeDurably = Effect.fnUntraced(function* (path: string, text: string) {
  const fs = yield* FileSystem.FileSystem;
  const { dirname } = yield* Path.Path;
  const staged = `${path}.tmp`;
  const failed = orFail(`write ${path}`);
  yield* fs.writeFileString(staged, text, { mode: 0o600 }).pipe(failed);
  yield* files(`write ${path}`, () => syncFile(staged));
  yield* fs.rename(staged, path).pipe(failed);
  yield* syncFolder(dirname(path));
});

const joinBytes = (parts: ReadonlyArray<Uint8Array>) => {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

/** SHA-256 over blocks: each digest covers the one before it, so no more than a block is in memory. */
const chainedDigest = Effect.map(Digest.Digest, (service) => {
  let state = new Uint8Array();
  return {
    add: (block: Uint8Array) =>
      Effect.map(service.digest(Digest.sha256, joinBytes([state, block])), (next) => {
        state = Uint8Array.from(next);
      }),
    hex: () => Buffer.from(state).toString("hex"),
  };
});

export const digestFile = (path: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* fs.open(path, { flag: "r" });
      const digest = yield* chainedDigest;
      const block = new Uint8Array(MiB);
      for (;;) {
        let filled = 0;
        while (filled < block.length) {
          const read = Number(yield* file.read(block.subarray(filled)));
          if (read === 0) break;
          filled += read;
        }
        if (filled === 0) break;
        yield* digest.add(block.subarray(0, filled));
      }
      return digest.hex();
    }),
  ).pipe(orFail(`read ${path}`));

export interface UltraUpgradeTarget {
  readonly stateDir: string;
  readonly database: string;
  readonly runtimeState: string;
  /** Where the file that will replace the database is built. Only this script uses the name. */
  readonly staged: string;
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
  const info = yield* statOf(paths.dbPath);
  if (info !== undefined && (!info.isFile || info.links !== 1n)) {
    return yield* upgradeError(
      "path",
      `${paths.dbPath} is a link or shares its file with another path. Pass the directory that holds the real database.`,
    );
  }
  return {
    stateDir: paths.stateDir,
    database: paths.dbPath,
    runtimeState: paths.serverRuntimeStatePath,
    staged: `${paths.dbPath}.ultra-staged`,
    backupRoot: path.resolve(input.backupRoot ?? path.join(baseDir, "ultra-upgrades")),
  } satisfies UltraUpgradeTarget;
});

const requireDatabase = Effect.fn("migrateUltraDb.requireDatabase")(function* (
  target: UltraUpgradeTarget,
) {
  const path = yield* Path.Path;
  if ((yield* statOf(target.database)) !== undefined) return;
  const legacy = yield* statOf(path.join(target.stateDir, "state.sqlite"));
  return yield* upgradeError(
    "path",
    legacy === undefined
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

const readLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<Ledger[number]>`
    SELECT migration_id AS id, name, CAST(created_at AS TEXT) AS at
    FROM effect_sql_migrations ORDER BY migration_id
  `;
});

const foldWal = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [result] = yield* sql<{ readonly busy: number }>`PRAGMA wal_checkpoint(TRUNCATE)`;
  if (result?.busy !== 0) {
    return yield* upgradeError("failed", "SQLite could not write its log into the database.");
  }
});

const sameLedger = (a: Ledger, b: Ledger) =>
  a.length === b.length &&
  a.every(({ id, name, at }, index) => {
    const other = b[index]!;
    return other.id === id && other.name === name && other.at === at;
  });

const manifestThrough = (id: number) => migrationManifest.filter(([entry]) => entry <= id);

/** The last recorded migration. Any history but an exact start of this build's Ultra one is refused. */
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
  // Every migration that only Ultra has is named Ultra….
  if (exact && recorded.some(({ name }) => name.startsWith("Ultra"))) return head;
  return yield* upgradeError(
    "history",
    checkMigrationHistory(recorded).reason ??
      `This database's migration history (${recorded.length} steps, last ${head}) is not one that Ultra wrote. Nothing was changed.`,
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
const cellSql = (value: string, index: number) => {
  return `typeof(${value}) AS t${index}, CASE typeof(${value})
    WHEN 'integer' THEN CAST(${value} AS TEXT)
    WHEN 'real' THEN format('%!.17g', ${value})
    WHEN 'text' THEN CAST(${value} AS BLOB)
    ELSE ${value} END AS v${index}`;
};

const DIGEST_PAGE_ROWS = 100;

/**
 * Hashes every row of the table in key order. Row contents never leave this function. `replaced`
 * gives the SQL to read in place of a column.
 */
const digestTable = Effect.fn("migrateUltraDb.digestTable")(function* (
  table: Pick<TableDigest, "name" | "columns" | "keys">,
  replaced: Readonly<Record<string, string>> = {},
  textRewrites: ReadonlyArray<TextRewrite> = [],
) {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* chainedDigest;
  const byRowid = table.keys.length === 0;
  const order = byRowid ? "rowid" : table.keys.map(quoted).join(", ");
  const cursorColumns = byRowid
    ? "CAST(rowid AS TEXT) AS k0"
    : table.keys.map((key, index) => `${quoted(key)} AS k${index}`).join(", ");
  const after = byRowid
    ? "rowid > CAST(? AS INTEGER)"
    : `(${order}) > (${table.keys.map(() => "?").join(", ")})`;
  const cells = table.columns
    .map((column, index) => cellSql(replaced[column] ?? quoted(column), index))
    .concat(textRewrites.map((rule) => rule.select))
    .join(", ");
  let cursor: ReadonlyArray<unknown> | undefined;
  let rows = 0;
  for (;;) {
    const page: ReadonlyArray<Record<string, unknown>> = yield* sql.unsafe<Record<string, unknown>>(
      `SELECT ${cursorColumns}, ${cells} FROM ${quoted(table.name)}
       ${cursor === undefined ? "" : `WHERE ${after}`} ORDER BY ${order} LIMIT ${DIGEST_PAGE_ROWS}`,
      cursor,
    );
    const parts: Array<Uint8Array> = [];
    for (const row of page) {
      for (const rule of textRewrites) {
        const values = rule.predict(row);
        if (values === undefined) continue;
        for (const [column, value] of Object.entries(values)) {
          const index = table.columns.indexOf(column);
          // A previous migration in this upgrade may add a column the original did not have.
          if (index < 0) continue;
          row[`t${index}`] = value === null ? "null" : "text";
          row[`v${index}`] = value;
        }
      }
      if (byRowid) parts.push(Buffer.from(`#${String(row.k0)}`));
      for (let index = 0; index < table.columns.length; index += 1) {
        const value = row[`v${index}`];
        const bytes = value instanceof Uint8Array ? value : Buffer.from(String(value));
        parts.push(Buffer.from(`|${String(row[`t${index}`])}:${bytes.length}:`), bytes);
      }
    }
    yield* digest.add(joinBytes(parts));
    rows += page.length;
    const last = page.at(-1);
    if (last === undefined || page.length < DIGEST_PAGE_ROWS) break;
    cursor = byRowid ? [last.k0] : table.keys.map((_, index) => last[`k${index}`]);
  }
  const { name, columns, keys } = table;
  return { name, columns, keys, rows, sha256: digest.hex() } satisfies TableDigest;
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
  return yield* Effect.forEach(yield* listTables(), (table) => digestTable(table));
});

/** The rules of the migrations that an upgrade from `from` applies. */
const rulesAfter = (from: number): ReadonlyArray<MigrationRule> =>
  migrationManifest.flatMap(([id, name]) => (id > from ? (MIGRATION_RULES[name] ?? []) : []));

/** What the original columns should hold after the upgrade. Only a rule may rewrite any. */
const expectAfterUpgrade = Effect.fn("migrateUltraDb.expectAfterUpgrade")(function* (
  before: ReadonlyArray<TableDigest>,
  rules: ReadonlyArray<MigrationRule>,
) {
  return yield* Effect.forEach(before, (table) => {
    const rewrites = rules.flatMap((rule) => {
      const columns = rule.rewrites?.[table.name];
      return columns === undefined ? [] : [columns];
    });
    const textRewrites = rules.flatMap((rule) => rule.textRewrites?.[table.name] ?? []);
    return rewrites.length === 0 && textRewrites.length === 0
      ? Effect.succeed(table)
      : digestTable(table, Object.assign({}, ...rewrites), textRewrites);
  });
});

/** The tables whose original columns do not hold what `expected` says. */
const changedTables = Effect.fn("migrateUltraDb.changedTables")(function* (
  expected: ReadonlyArray<TableDigest>,
) {
  const present = new Map((yield* listTables()).map((table) => [table.name, table]));
  const changed: Array<string> = [];
  for (const table of expected) {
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

/** Every table that differs in any column, or that only one side has. */
const differingTables = Effect.fn("migrateUltraDb.differingTables")(function* (
  expected: ReadonlyArray<TableDigest>,
) {
  const now = new Map((yield* digestDatabase()).map((table) => [table.name, table]));
  const recorded = new Map(expected.map((table) => [table.name, table]));
  return [...new Set([...recorded.keys(), ...now.keys()])].filter((name) => {
    const [a, b] = [recorded.get(name), now.get(name)];
    return (
      a?.sha256 !== b?.sha256 || a?.rows !== b?.rows || a?.columns.join() !== b?.columns.join()
    );
  });
});

/** Tables the upgrade added that hold rows no rule accounts for. */
const writtenNewTables = Effect.fn("migrateUltraDb.writtenNewTables")(function* (
  before: ReadonlyArray<TableDigest>,
  rules: ReadonlyArray<MigrationRule>,
) {
  const sql = yield* SqlClient.SqlClient;
  const known = new Set([
    ...before.map((table) => table.name),
    ...rules.flatMap((rule) => rule.fills ?? []),
  ]);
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

/** Everything the applied steps should have done, and nothing else. */
const verifyUpgraded = Effect.fn("migrateUltraDb.verifyUpgraded")(function* (
  expected: ReadonlyArray<TableDigest>,
  rules: ReadonlyArray<MigrationRule>,
  label: string,
) {
  const wrong = (detail: string) => upgradeError("changed", `${detail} in ${label}.`);
  const needsRule = (detail: string, tables: ReadonlyArray<string>) =>
    upgradeError(
      "changed",
      `${detail} in ${label} (${tables.join(", ")}). If a migration is meant to do this, it needs a rule in migrate-ultra-db-rules.ts.`,
    );
  if ((yield* readHistory()) !== BUILD_MIGRATION_HEAD) {
    return yield* wrong(`The history does not end at ${BUILD_MIGRATION_HEAD}`);
  }
  yield* checkIntegrity(label);
  const changed = yield* changedTables(expected);
  if (changed.length > 0) {
    return yield* needsRule("The upgrade changed existing data it should not have", changed);
  }
  const written = yield* writtenNewTables(expected, rules);
  if (written.length > 0) return yield* needsRule("New tables already hold rows", written);
  for (const { check } of rules) {
    const problem = check === undefined ? undefined : yield* check;
    if (problem !== undefined) return yield* wrong(problem);
  }
});

const migrateAndVerify = Effect.fn("migrateUltraDb.migrateAndVerify")(function* (
  from: number,
  expected: ReadonlyArray<TableDigest>,
  rules: ReadonlyArray<MigrationRule>,
  label: string,
) {
  yield* migrationPragmas;
  const steps = yield* runMigrations();
  const expectedSteps = migrationManifest.filter(([id]) => id > from);
  const exact =
    steps.length === expectedSteps.length &&
    steps.every(([id, name], index) => {
      const step = expectedSteps[index]!;
      return step[0] === id && step[1] === name;
    });
  if (!exact) {
    return yield* upgradeError(
      "changed",
      `Expected steps ${from + 1} to ${BUILD_MIGRATION_HEAD} in ${label}, but ${steps.length} ran.`,
    );
  }
  if ((yield* runMigrations()).length > 0) {
    return yield* upgradeError("changed", `A second upgrade of ${label} found more to do.`);
  }
  yield* foldWal;
  yield* verifyUpgraded(expected, rules, label);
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

const readRun = Effect.fn("migrateUltraDb.readRun")(function* (
  target: UltraUpgradeTarget,
  runDir: string,
) {
  const path = yield* Path.Path;
  const backup = path.join(runDir, BACKUP_FILE);
  const bad = (detail: string, cause?: unknown) =>
    upgradeError("backup", `${detail} The database was not touched.`, cause);
  const fs = yield* FileSystem.FileSystem;
  const manifest = yield* fs.readFileString(path.join(runDir, MANIFEST_FILE)).pipe(
    Effect.flatMap(decodeManifest),
    Effect.mapError((cause) => bad(`${runDir} is not a finished backup.`, cause)),
  );
  const info = yield* statOf(backup);
  const live = yield* statOf(target.database);
  const { from, to } = runRange(manifest);
  if (from >= to || manifest.ledger.length !== manifestThrough(to).length) {
    return yield* bad(`The record in ${runDir} is incomplete or from a newer build.`);
  }
  if (manifest.database !== target.database) {
    return yield* bad(`The backup in ${runDir} is of ${manifest.database}.`);
  }
  if (
    info === undefined ||
    !info.isFile ||
    (live !== undefined && info.dev === live.dev && info.ino === live.ino)
  ) {
    return yield* bad(`The backup in ${runDir} is missing or is the database itself.`);
  }
  if (info.bytes !== manifest.bytes || (yield* digestFile(backup)) !== manifest.sha256) {
    return yield* bad(`The backup in ${runDir} is damaged: its checksum does not match.`);
  }
  return { runDir, backup, manifest } satisfies UltraUpgradeRun;
});

const withSidecars = (path: string) => ["", ...SIDECARS].map((suffix) => `${path}${suffix}`);

const removeFiles = Effect.fnUntraced(function* (paths: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.forEach(paths, (path) => fs.remove(path, { force: true }), { discard: true }).pipe(
    orFail("remove temporary files"),
  );
});

/**
 * Where a backup is written until it is complete. Other databases may share the folder, so the name
 * is this one's alone: a later run finds what a stopped one left, and touches nothing else there.
 */
export const partialBackup = Effect.fnUntraced(function* (
  target: UltraUpgradeTarget,
  locked: Pick<FileFacts, "ino">,
) {
  const path = yield* Path.Path;
  const digest = yield* chainedDigest;
  yield* digest.add(Buffer.from(`${target.database}\n${locked.ino}`));
  return path.join(target.backupRoot, `unfinished-${digest.hex().slice(0, 16)}.sqlite`);
});

/** Copies the locked database and its log into one file. `cp` runs in a child process, because closing a descriptor here would drop the lock. */
const copyLocked = Effect.fnUntraced(function* (target: UltraUpgradeTarget, destination: string) {
  const fs = yield* FileSystem.FileSystem;
  const suffixes = (yield* fileBytes(`${target.database}-wal`)) > 0 ? ["", "-wal"] : [""];
  yield* files("copy the database", async () => {
    for (const suffix of suffixes) {
      await copyDatabaseFile(
        `${target.database}${suffix}`,
        `${destination}${suffix}`,
        undefined,
        copyWithoutOpening,
      );
    }
    await applyStagedWal(destination);
  });
  yield* fs.chmod(destination, 0o600).pipe(orFail(`protect ${destination}`));
  yield* files("save the copy", () => syncFile(destination));
});

/**
 * Opens a file and proves it is the original database: sound, at exactly the recorded history, and
 * with every recorded row.
 */
const verifyOriginal = Effect.fn("migrateUltraDb.verifyOriginal")(function* (
  file: string,
  label: string,
  tables: ReadonlyArray<TableDigest>,
  ledger: Ledger,
) {
  const wrong = (detail: string, cause?: unknown) =>
    upgradeError(
      "backup",
      `${label} is not the original database. ${detail} The database was not touched.`,
      cause,
    );
  if ((yield* fileBytes(file)) === 0) return yield* wrong("It is empty.");
  yield* withConnection(
    file,
    true,
    Effect.gen(function* () {
      yield* checkIntegrity("the backup");
      yield* readHistory();
      if (!sameLedger(yield* readLedger, ledger)) {
        return yield* wrong(`Its history is not the one recorded at ${ledger.at(-1)?.id}.`);
      }
      const changed = yield* differingTables(tables);
      if (changed.length > 0) {
        return yield* wrong(`Its rows are not the recorded ones (${changed.join(", ")}).`);
      }
    }),
  ).pipe(
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(wrong("SQLite cannot read it.", cause)),
      UltraUpgradeError: (cause) =>
        Effect.fail(cause.reason === "backup" ? cause : wrong(cause.detail, cause)),
    }),
  );
  // A read-only connection leaves an empty log and its index behind.
  yield* removeFiles(SIDECARS.map((suffix) => `${file}${suffix}`));
});

/** Builds the file that will replace the database from a verified backup. */
const stage = Effect.fnUntraced(function* (
  target: UltraUpgradeTarget,
  backup: string,
  sha256: string,
  mode: number,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* files("stage a copy of the backup", () => copyDatabaseFile(backup, target.staged));
  yield* fs.chmod(target.staged, mode).pipe(orFail(`protect ${target.staged}`));
  yield* files("save the staged copy", () => syncFile(target.staged));
  if ((yield* digestFile(target.staged)) !== sha256) {
    return yield* upgradeError("backup", "The staged copy of the backup is damaged.");
  }
});

/**
 * Renames the staged file over the database, inside `withLiveDatabase`. A crash leaves the old
 * database or the new one, never neither. The old log must be gone from the disk first, because
 * SQLite would replay it into the new file.
 */
const swapIn = Effect.fn("migrateUltraDb.swapIn")(function* (
  target: UltraUpgradeTarget,
  locked: FileFacts,
) {
  const sql = yield* SqlClient.SqlClient;
  const [mode] = yield* sql<{ readonly journal_mode: string }>`PRAGMA journal_mode = DELETE`;
  if (mode?.journal_mode !== "delete") return yield* inUse(mode);
  const now = yield* statOf(target.database);
  if (now?.dev !== locked.dev || now.ino !== locked.ino) {
    return yield* upgradeError("changed", "Another file took the database's place meanwhile.");
  }
  const fs = yield* FileSystem.FileSystem;
  yield* removeFiles(SIDECARS.map((suffix) => `${target.database}${suffix}`)).pipe(
    Effect.andThen(syncFolder(target.stateDir)),
    Effect.andThen(fs.rename(target.staged, target.database).pipe(orFail("replace the database"))),
    Effect.andThen(syncFolder(target.stateDir)),
    Effect.uninterruptible,
  );
});

const lockedFile = Effect.fnUntraced(function* (target: UltraUpgradeTarget) {
  const info = yield* statOf(target.database);
  return info ?? (yield* upgradeError("path", `There is no database at ${target.database}.`));
});

export interface RestoreInput {
  readonly runDir: string;
  readonly discardLaterWrites?: boolean | undefined;
}

/** Returns the database to what it was before the upgrade in `runDir`. Refuses to drop work done since the backup. */
export const restoreUltraDatabase = Effect.fn("migrateUltraDb.restore")(function* (
  target: UltraUpgradeTarget,
  input: RestoreInput,
) {
  const path = yield* Path.Path;
  const runDir = path.resolve(input.runDir);
  yield* requireDatabase(target);
  const restore = Effect.gen(function* () {
    yield* removeFiles(withSidecars(target.staged));
    const run = yield* readRun(target, runDir);
    const partial = path.join(runDir, REPLACED_PARTIAL);
    yield* removeFiles(withSidecars(partial));
    const { manifest } = run;
    const { from, to } = runRange(manifest);
    const original = manifest.ledger.filter(({ id }) => id <= from);
    const swap = Effect.gen(function* () {
      const locked = yield* lockedFile(target);
      const head = yield* readHistory();
      const ledger = yield* readLedger;
      if (
        // The upgrade replaces the file whole, so it never leaves a database between the two.
        (head !== from && head < to) ||
        !sameLedger(
          ledger.slice(0, manifest.ledger.length),
          manifest.ledger.slice(0, ledger.length),
        )
      ) {
        return yield* upgradeError(
          "history",
          `${target.database} is not the database that ${runDir} is a backup of. Nothing was changed.`,
        );
      }
      const later = yield* differingTables(head === from ? manifest.tables : manifest.upgraded);
      if (later.length === 0 && head === from) {
        yield* checkIntegrity("the database");
        return { replaced: false, kept: undefined };
      }
      if (later.length > 0 && input.discardLaterWrites !== true) {
        return yield* upgradeError(
          "later-writes",
          `The database was used after this backup (${later.join(", ")}). Restoring would lose that work. Pass --discard-later-writes to do it anyway; a copy of the current database is kept beside the backup.`,
        );
      }
      const keep = later.length > 0;
      const live = locked.bytes + (yield* fileBytes(`${target.database}-wal`));
      yield* requireSpace([
        { directory: target.stateDir, bytes: manifest.bytes },
        ...(keep ? [{ directory: runDir, bytes: live }] : []),
      ]);
      yield* stage(target, run.backup, manifest.sha256, locked.mode);
      yield* verifyOriginal(target.staged, `The backup in ${runDir}`, manifest.tables, original);
      if (!keep) {
        yield* swapIn(target, locked);
        return { replaced: true, kept: undefined };
      }
      yield* copyLocked(target, partial);
      const kept = yield* freeReplacedName(runDir);
      const fs = yield* FileSystem.FileSystem;
      yield* fs.rename(partial, kept).pipe(
        orFail(`keep ${kept}`),
        Effect.andThen(syncFolder(runDir)),
        Effect.andThen(swapIn(target, locked)),
        Effect.onError(() =>
          Effect.ignore(Effect.when(removeFiles([kept]), untouched(target, locked))),
        ),
      );
      return { replaced: true, kept };
    }).pipe(Effect.ensuring(Effect.ignore(removeFiles(withSidecars(partial)))));
    return { run, ...(yield* withLiveDatabase(target, swap)) };
  });
  return yield* withOwnership(
    target,
    restore.pipe(Effect.ensuring(Effect.ignore(removeFiles(withSidecars(target.staged))))),
  );
});

/** The first name in `runDir` for a database that a restore replaced. */
const freeReplacedName = Effect.fnUntraced(function* (runDir: string) {
  const path = yield* Path.Path;
  const name = (attempt: number) => path.join(runDir, `replaced-${attempt}.sqlite`);
  let attempt = 1;
  while ((yield* statOf(name(attempt))) !== undefined) attempt += 1;
  return name(attempt);
});

/** Whether the database is still the file that was locked. */
const untouched = (target: UltraUpgradeTarget, locked: FileFacts) =>
  Effect.map(statOf(target.database), (now) => now?.ino === locked.ino);

export interface UpgradeInput {
  readonly apply: boolean;
}

export const upgradeUltraDatabase = Effect.fn("migrateUltraDb.upgrade")(function* (
  target: UltraUpgradeTarget,
  input: UpgradeInput,
) {
  yield* requireDatabase(target);
  const upgrade = Effect.gen(function* () {
    const locked = yield* lockedFile(target);
    const from = yield* readHistory();
    if (from === BUILD_MIGRATION_HEAD) {
      yield* checkIntegrity("the database");
      return { outcome: "current" } as const;
    }

    const bytes = (yield* databaseBytes) + (yield* fileBytes(`${target.database}-wal`));
    // The added columns and indexes, once each in the new file, its log and SQLite's sort files.
    const added = Math.ceil(bytes / 2);
    yield* makeDurableDirectory(target.backupRoot);
    const partial = yield* partialBackup(target, locked);
    yield* removeFiles(withSidecars(partial));
    const attempt = Effect.gen(function* () {
      yield* requireSpace([
        { directory: target.backupRoot, bytes },
        { directory: target.stateDir, bytes: bytes + 2 * added },
        { directory: yield* DatabaseMaintenance.sqliteTempDirectory, bytes: added },
      ]);
      yield* checkIntegrity("the database");
      const tables = yield* digestDatabase();
      const rules = rulesAfter(from);
      const expected = yield* expectAfterUpgrade(tables, rules);
      yield* copyLocked(target, partial);
      yield* verifyOriginal(partial, "The backup", tables, yield* readLedger);
      const backupBytes = yield* fileBytes(partial);
      const sha256 = yield* digestFile(partial);
      yield* stage(target, partial, sha256, locked.mode);
      const upgraded = yield* withConnection(
        target.staged,
        false,
        Effect.gen(function* () {
          yield* migrateAndVerify(from, expected, rules, "the upgraded copy");
          const result = {
            upgraded: yield* digestDatabase(),
            ledger: yield* readLedger,
            bytes: yield* databaseBytes,
          };
          yield* foldWal;
          return result;
        }),
      );
      yield* files("save the upgraded copy", () => syncFile(target.staged));
      const manifest: UltraUpgradeManifest = {
        version: 1,
        from,
        database: target.database,
        bytes: backupBytes,
        sha256,
        tables,
        upgraded: upgraded.upgraded,
        ledger: upgraded.ledger,
      };
      const growthBytes = Math.max(0, upgraded.bytes - backupBytes);
      if (!input.apply) return { outcome: "rehearsed", manifest, growthBytes } as const;
      const run = yield* publishBackup(target, partial, manifest);
      yield* swapIn(target, locked).pipe(
        // Once the new file is in place, the backup is the only way back.
        Effect.onError(() => Effect.ignore(Effect.when(removeRun(run), untouched(target, locked)))),
      );
      return { outcome: "upgraded", run, manifest, growthBytes } as const;
    });
    return yield* attempt.pipe(Effect.ensuring(Effect.ignore(removeFiles(withSidecars(partial)))));
  });
  return yield* withOwnership(
    target,
    removeFiles(withSidecars(target.staged)).pipe(
      Effect.andThen(withLiveDatabase(target, upgrade)),
      Effect.ensuring(Effect.ignore(removeFiles(withSidecars(target.staged)))),
    ),
  );
});

/** Gives a complete backup a folder of its own, with its record, before the database is replaced. */
const publishBackup = Effect.fn("migrateUltraDb.publishBackup")(function* (
  target: UltraUpgradeTarget,
  partial: string,
  manifest: UltraUpgradeManifest,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const text = yield* encodeManifest(manifest).pipe(
    Effect.mapError((cause) => upgradeError("failed", "Could not record the backup.", cause)),
  );
  const { from, to } = runRange(manifest);
  const runDir = yield* fs
    .makeTempDirectory({ directory: target.backupRoot, prefix: `${from}-to-${to}-` })
    .pipe(orFail("create the backup folder"));
  const run = {
    runDir,
    backup: path.join(runDir, BACKUP_FILE),
    manifest,
  } satisfies UltraUpgradeRun;
  yield* fs.rename(partial, run.backup).pipe(
    orFail("keep the backup"),
    Effect.andThen(writeDurably(path.join(runDir, MANIFEST_FILE), text)),
    Effect.andThen(syncFolder(target.backupRoot)),
    Effect.onError(() => Effect.ignore(removeRun(run))),
  );
  return run;
});

/** Removes the backup this run made. The folder goes only if nothing else is in it. */
const removeRun = Effect.fnUntraced(function* ({ runDir, backup }: UltraUpgradeRun) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const record = path.join(runDir, MANIFEST_FILE);
  yield* removeFiles([backup, record, `${record}.tmp`]);
  yield* fs.remove(runDir).pipe(orFail(`remove ${runDir}`));
});

const describeRows = ({ tables }: UltraUpgradeManifest) =>
  `${tables.reduce((total, table) => total + table.rows, 0)} rows in ${tables.length} tables`;

const migrateUltraDbCommand = Command.make(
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
        const { run, replaced, kept } = yield* restoreUltraDatabase(target, {
          runDir: flags.restore.value,
          discardLaterWrites: flags.discardLaterWrites,
        });
        yield* Console.log(
          [
            replaced
              ? `Restored ${target.database} from ${run.runDir}.`
              : `${target.database} already matches the backup in ${run.runDir}. Nothing was changed.`,
            `  Checked: migration ${runRange(run.manifest).from} with the recorded history, SQLite's integrity check, and ${describeRows(run.manifest)} against the backup's record.`,
            ...(kept === undefined ? [] : [`  The database it replaced is ${kept}.`]),
            "  Start only the Ultra build from before this upgrade.",
          ].join("\n"),
        );
        return;
      }
      const result = yield* upgradeUltraDatabase(target, { apply: flags.apply });
      if (result.outcome === "current") {
        yield* Console.log(`${target.database} is already at migration ${BUILD_MIGRATION_HEAD}.`);
        return;
      }
      const { from, to } = runRange(result.manifest);
      yield* Console.log(
        [
          result.outcome === "upgraded"
            ? `Upgraded ${target.database} from ${from} to ${to}.`
            : `The upgrade works on a copy of ${target.database}. The database itself is unchanged; pass --apply to upgrade it.`,
          `  ${describeRows(result.manifest)} unchanged, ${DatabaseMaintenance.formatDatabaseBytes(result.growthBytes)} added`,
          ...(result.outcome === "upgraded"
            ? [`  Backup: ${result.run.runDir}`, `  To go back: --restore ${result.run.runDir}`]
            : []),
        ].join("\n"),
      );
    }),
).pipe(
  Command.withDescription(
    `Upgrade a stopped Ultra database to migration ${BUILD_MIGRATION_HEAD}, on a verified copy that then replaces it.`,
  ),
);

if (import.meta.main) {
  Command.run(migrateUltraDbCommand, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, Digest.layerWebCrypto]),
    NodeRuntime.runMain,
  );
}
