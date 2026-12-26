import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotRun } from "@t3tools/contracts/scheduledTask";

/** The server returns at most this many runs per history page. */
const BOT_HISTORY_PAGE_SIZE = 50;

/** One installation whose history this client may read: connected, current and permitted. */
export interface BotHistorySource {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly label: string;
}

export interface BotHistoryHost {
  /** Raw rows this host has returned so far; the next page starts here. */
  readonly offset: number;
  readonly exhausted: boolean;
  readonly error: string | null;
  readonly runs: readonly BotRun[];
}

/** Per-installation paging state, keyed by `historySourceKey`. */
export type BotHistoryState = ReadonlyMap<string, BotHistoryHost>;

export interface BotHistoryRequest {
  readonly source: BotHistorySource;
  readonly offset: number;
}

export type BotHistoryResponse = BotHistoryRequest &
  (
    | { readonly _tag: "Success"; readonly runs: readonly BotRun[] }
    | { readonly _tag: "Failure"; readonly error: string }
  );

export type BotHistoryRow = BotRun & {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly label: string;
};

const historySourceKey = (source: {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}) => JSON.stringify([source.environmentId, source.botId]);

export function historySources(
  installations: readonly {
    readonly health: { readonly environmentId: EnvironmentId; readonly botId: string };
    readonly label: string;
    readonly writable: boolean;
  }[],
): BotHistorySource[] {
  return installations
    .filter((entry) => entry.writable)
    .map((entry) => ({
      environmentId: entry.health.environmentId,
      botId: entry.health.botId,
      label: entry.label,
    }));
}

/**
 * Which pages to read. `refresh` restarts every source; `more` continues each source that is
 * neither exhausted nor failed (a source never read starts at 0); `retry` repeats failed reads.
 */
export function historyRequests(
  state: BotHistoryState | null,
  sources: readonly BotHistorySource[],
  mode: "refresh" | "more" | "retry",
): BotHistoryRequest[] {
  const requests: BotHistoryRequest[] = [];
  for (const source of sources) {
    const host = mode === "refresh" ? undefined : state?.get(historySourceKey(source));
    if (mode === "more" && host && (host.exhausted || host.error !== null)) continue;
    if (mode === "retry" && host?.error == null) continue;
    requests.push({ source, offset: host?.offset ?? 0 });
  }
  return requests;
}

/**
 * Folds one batch of responses in. A refresh replaces the state; a page whose offset no longer
 * matches its host's offset is stale and ignored. Runs are deduplicated per host, since new runs
 * shift later pages.
 */
export function applyHistoryResponses(
  state: BotHistoryState | null,
  mode: "refresh" | "more" | "retry",
  responses: readonly BotHistoryResponse[],
): BotHistoryState {
  const next = new Map(mode === "refresh" || state === null ? [] : state);
  for (const response of responses) {
    const key = historySourceKey(response.source);
    const host = next.get(key) ?? { offset: 0, exhausted: false, error: null, runs: [] };
    if (host.offset !== response.offset) continue;
    if (response._tag === "Failure") {
      next.set(key, { ...host, error: response.error });
      continue;
    }
    const seen = new Set(host.runs.map((run) => run.messageId));
    next.set(key, {
      offset: host.offset + response.runs.length,
      exhausted: response.runs.length < BOT_HISTORY_PAGE_SIZE,
      error: null,
      runs: [...host.runs, ...response.runs.filter((run) => !seen.has(run.messageId))],
    });
  }
  return next;
}

/**
 * Every loaded run of the row's current installations, newest first, labelled with its host.
 * Rows of an installation that has since disconnected stay; a replaced Bot id's rows do not.
 */
export function mergedHistory(
  state: BotHistoryState,
  installations: readonly {
    readonly health: { readonly environmentId: EnvironmentId; readonly botId: string };
    readonly label: string;
  }[],
): BotHistoryRow[] {
  const rows: BotHistoryRow[] = [];
  for (const entry of installations) {
    const source = { environmentId: entry.health.environmentId, botId: entry.health.botId };
    for (const run of state.get(historySourceKey(source))?.runs ?? [])
      rows.push({ ...run, ...source, label: entry.label });
  }
  return rows.sort(
    (left, right) =>
      Date.parse(right.requestedAt) - Date.parse(left.requestedAt) ||
      left.environmentId.localeCompare(right.environmentId) ||
      left.messageId.localeCompare(right.messageId),
  );
}

export function historyCanLoadMore(
  state: BotHistoryState | null,
  sources: readonly BotHistorySource[],
): boolean {
  return historyRequests(state, sources, "more").length > 0;
}

export function historyFailures(
  state: BotHistoryState | null,
  sources: readonly BotHistorySource[],
): BotHistorySource[] {
  return sources.filter((source) => state?.get(historySourceKey(source))?.error != null);
}
