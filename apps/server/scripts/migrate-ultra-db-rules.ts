import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  cjkSearchPairs,
  indexedMessageCondition,
  readableSearchText,
} from "../src/orchestration-v2/messageSearchIndex.ts";
import type { migrationManifest } from "../src/persistence/Migrations.ts";

/** Some derived fields depend on TypeScript parsers that SQL alone cannot reproduce. */
export interface TextRewrite {
  readonly select: string;
  readonly predict: (
    row: Readonly<Record<string, unknown>>,
  ) => Readonly<Record<string, string | null>> | undefined;
}

/** What a migration does beyond leaving existing rows alone and new tables empty. */
export interface MigrationRule {
  /** By table and column, the SQL that gives a rewritten column's new value from the old row. */
  readonly rewrites?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly textRewrites?: Readonly<Record<string, TextRewrite>>;
  /** New tables it fills from other rows. */
  readonly fills?: ReadonlyArray<string>;
  /** Runs on the upgraded copy, must leave it as it was, and describes what is wrong, if anything. */
  readonly check?: Effect.Effect<string | undefined, SqlError.SqlError, SqlClient.SqlClient>;
}

const PAGE_ROWS = 100;
const TURN_ITEMS = "orchestration_v2_projection_turn_items";
// The rows HomeWidgetInlineWorkOutput flags; keep in step with it.
const WIDGET_OUTPUT_HIDDEN = `(inline_work_output = 0 AND updated_at >= '2026-12-15'
  AND type = 'dynamic_tool' AND payload_json LIKE '%"toolName":"%t3_widget_set"%')`;

const count = Effect.fnUntraced(function* (query: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql.unsafe<{ readonly count: number }>(query);
  return row?.count ?? 0;
});

/**
 * ThreadMessageCjkSearch stores the letter pairs of every settled message, and indexes those that search may
 * show: an archived or hidden thread has pairs and no index entries. The pairs are worked out again
 * here from the text. Without FTS5's newer options there is no index, and search scans instead.
 */
export const cjkIndexIsComplete = Effect.fn("migrateUltraDb.cjkIndexIsComplete")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const index = "orchestration_v2_message_cjk_search_docsize";
  if ((yield* sql`SELECT 1 FROM sqlite_schema WHERE name = ${index}`).length === 0) return true;
  let after = "-9223372036854775808";
  for (;;) {
    const page = yield* sql<{
      readonly cursor: string;
      readonly text: string | null;
      readonly pairs: string | null;
      readonly searchable: number | null;
      readonly entries: number;
    }>`
      SELECT CAST(messages.rowid AS TEXT) AS cursor, messages.cjk_bigrams AS pairs,
        CASE WHEN messages.streaming = 0 AND json_valid(messages.payload_json)
          AND json_type(messages.payload_json, '$.text') = 'text'
          AND length(CAST(COALESCE(messages.search_text, messages.payload_json) AS BLOB))
            > length(COALESCE(messages.search_text, messages.payload_json))
          THEN COALESCE(messages.search_text, json_extract(messages.payload_json, '$.text'))
        END AS text,
        (${indexedMessageCondition(sql)}) AS searchable,
        (SELECT COUNT(*) FROM ${sql.literal(index)} WHERE id = messages.rowid) AS entries
      FROM orchestration_v2_projection_messages AS messages
      WHERE messages.rowid > CAST(${after} AS INTEGER)
      ORDER BY messages.rowid LIMIT ${PAGE_ROWS}
    `;
    for (const row of page) {
      const pairs = row.text === null ? null : cjkSearchPairs(row.text);
      if (row.pairs !== pairs) return false;
      if (row.entries !== (pairs !== null && row.searchable === 1 ? 1 : 0)) return false;
    }
    const last = page.at(-1);
    if (last === undefined || page.length < PAGE_ROWS) break;
    after = last.cursor;
  }
  const strays = yield* count(`
    SELECT COUNT(*) AS count FROM ${index}
    WHERE id NOT IN (SELECT rowid FROM orchestration_v2_projection_messages)`);
  return strays === 0;
});

class RollBack extends Schema.TaggedError<RollBack>()("RollBack", {
  problem: Schema.optional(Schema.String),
}) {}

/** A delivery change is a revision of a standalone task, and never of a Bot's. */
const checkRevisions = Effect.gen(function* () {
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
      // A database that already had the column may hold either value.
      yield* sql`
        UPDATE scheduled_tasks SET send_mode = CASE send_mode WHEN 'auto' THEN 'queue' ELSE 'auto' END
        WHERE task_id = ${task.task_id}
      `;
      return (yield* revision) - before;
    }),
  );
  const follows = (moved[0] ?? 1) === 1 && (moved[1] ?? 0) === 0;
  return yield* new RollBack(
    follows ? {} : { problem: "Task revisions do not follow delivery changes" },
  );
}).pipe(
  (effect) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect)),
  Effect.catchTags({ RollBack: ({ problem }) => Effect.succeed(problem) }),
);

/** A `runs_on` change is a revision of a standalone task, and never of a Bot's. */
const checkRunsOnRevisions = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const nonDefault = yield* count(
    "SELECT COUNT(*) AS count FROM scheduled_tasks WHERE runs_on <> 'here'",
  );
  if (nonDefault > 0) {
    return yield* new RollBack({ problem: "Scheduled tasks did not default runs_on to here" });
  }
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
      yield* sql`
        UPDATE scheduled_tasks SET runs_on = CASE runs_on WHEN 'auto' THEN 'here' ELSE 'auto' END
        WHERE task_id = ${task.task_id}
      `;
      return (yield* revision) - before;
    }),
  );
  const follows = (moved[0] ?? 1) === 1 && (moved[1] ?? 0) === 0;
  return yield* new RollBack(
    follows ? {} : { problem: "Task revisions do not follow runs_on changes" },
  );
}).pipe(
  (effect) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(effect)),
  Effect.catchTags({ RollBack: ({ problem }) => Effect.succeed(problem) }),
);

/** Backfilled Keep working revisions must match all and only active threads at revision 1. */
export const checkKeepWorkingRevisions = Effect.gen(function* () {
  const mismatched = yield* count(`
    SELECT COUNT(*) AS count FROM (
      SELECT w.thread_id FROM ultra_keep_working w
      LEFT JOIN ultra_keep_working_revisions r ON r.thread_id = w.thread_id
      WHERE r.thread_id IS NULL OR r.revision <> 1
      UNION ALL
      SELECT r.thread_id FROM ultra_keep_working_revisions r
      LEFT JOIN ultra_keep_working w ON w.thread_id = r.thread_id
      WHERE w.thread_id IS NULL OR r.revision <> 1
    )
  `);
  return mismatched === 0
    ? undefined
    : "Keep working revisions do not match active Keep working threads";
});

/**
 * Keyed by name, because a number can change until it ships. A rule applies only when the upgrade
 * runs its migration: a database that starts after it may have been changed by its user since.
 */
export const MIGRATION_RULES: {
  readonly [Name in (typeof migrationManifest)[number][1]]?: MigrationRule;
} = {
  ScheduledTaskSendMode: {
    check: count(
      "SELECT COUNT(*) AS count FROM scheduled_tasks WHERE send_mode <> 'queue' OR last_run_queued <> 0",
    ).pipe(
      Effect.map((tasks) =>
        tasks > 0 ? "Scheduled tasks did not keep queued delivery" : undefined,
      ),
    ),
  },
  HomeWidgetInlineWorkOutput: {
    rewrites: {
      [TURN_ITEMS]: {
        inline_work_output: `CASE WHEN ${WIDGET_OUTPUT_HIDDEN} THEN 1 ELSE inline_work_output END`,
      },
    },
    check: count(`SELECT COUNT(*) AS count FROM ${TURN_ITEMS} WHERE ${WIDGET_OUTPUT_HIDDEN}`).pipe(
      Effect.map((items) =>
        items > 0 ? "Widget cards are still hidden from thread history" : undefined,
      ),
    ),
  },
  TimelineHistoryReadIndexes: {
    fills: ["orchestration_v2_projection_turn_item_ordinal_buckets"],
  },
  ThreadMessageCjkSearch: {
    check: Effect.suspend(cjkIndexIsComplete).pipe(
      Effect.map((complete) =>
        complete ? undefined : "The two-character search index does not match the messages",
      ),
    ),
  },
  UltraTaskRevisionSendMode: { check: checkRevisions },
  UltraScheduledTaskRunsOn: { check: checkRunsOnRevisions },
  RefreshEscapeSearchText: {
    textRewrites: {
      orchestration_v2_projection_messages: {
        select: `search_text AS old_search, CASE
          WHEN streaming = 0
            AND (search_text IS NOT NULL OR payload_json LIKE '%\\\\%' OR payload_json LIKE '%&#9%')
            AND json_valid(payload_json) AND json_type(payload_json, '$.text') = 'text'
          THEN json_extract(payload_json, '$.text') END AS message_text`,
        predict: ({ message_text, old_search }) => {
          if (typeof message_text !== "string") return;
          const search = readableSearchText(message_text);
          if (search === old_search) return;
          return { search_text: search, cjk_bigrams: cjkSearchPairs(search ?? message_text) };
        },
      },
    },
  },
  UltraKeepWorkingRevisions: {
    fills: ["ultra_keep_working_revisions"],
    check: checkKeepWorkingRevisions,
  },
};
