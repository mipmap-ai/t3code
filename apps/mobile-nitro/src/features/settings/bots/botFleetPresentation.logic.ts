import { needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import type { BotFleetHost, BotFleetView } from "@t3tools/client-runtime/bot-fleet";
import type {
  BotCoverageGap,
  BotFleetTimeline,
  BotHealthIssue,
  BotHealthState,
  BotInstallationHealth,
  LogicalBotHealth,
} from "@t3tools/client-runtime/bot-fleet-health";
import type {
  BotFleetBucket,
  BotFleetRunEvidence,
  BotFleetWindow,
  EnvironmentId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../../i18n/messages.ts";

/** Paused sits beside health; `loading` stands in for a missing-runs gap while a host's reads land. */
export type BotRowState = BotHealthState | "paused" | "loading";

export const BOT_ROW_STATES = [
  "healthy",
  "degraded",
  "blocked",
  "unknown",
  "paused",
] as const satisfies readonly BotRowState[];

export const BOT_FLEET_WINDOWS = ["24h", "7d", "30d"] as const satisfies readonly BotFleetWindow[];

const SEVERITY: Record<BotHealthState, number> = {
  healthy: 0,
  unknown: 1,
  degraded: 2,
  blocked: 3,
};

export interface BotFleetEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  /** The host's projects in the Settings project filter; omitted when no project is chosen. */
  readonly projectIds?: readonly string[];
}

/** The Settings project filter's member projects across hosts. */
export interface BotFleetProjectScope {
  readonly members: readonly {
    readonly project: { readonly environmentId: EnvironmentId; readonly id: string };
  }[];
}

/**
 * Applies the Settings project filter to Fleet hosts: each keeps its own member project ids and a
 * host with none drops out. `null` is no chosen project; `undefined` is a chosen project whose
 * group is gone, which matches nothing.
 */
export function scopeBotFleetEnvironments<T extends BotFleetEnvironment>(
  environments: readonly T[],
  project: BotFleetProjectScope | null | undefined,
): readonly T[] {
  if (project === null) return environments;
  return environments.flatMap((entry) => {
    const projectIds = (project?.members ?? [])
      .filter((member) => member.project.environmentId === entry.environmentId)
      .map((member) => member.project.id);
    return projectIds.length === 0 ? [] : [{ ...entry, projectIds }];
  });
}

/** Settings targets that can take a new Bot: only connected hosts among the scoped Fleet environments. */
export function scopeBotFleetTargets<T extends { readonly environmentId: EnvironmentId }>(
  targets: readonly T[],
  environments: readonly BotFleetEnvironment[],
): readonly T[] {
  const connected = new Set(
    environments.filter((entry) => entry.connected).map((entry) => entry.environmentId),
  );
  return targets.filter((target) => connected.has(target.environmentId));
}

export interface BotCommandAccessSources {
  readonly botCommand: {
    readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  };
}

/**
 * The hosts, among a comma-joined list of environment ids, that let this client send Bot
 * commands. It follows each host's live grant, so New Bot appears and disappears with it.
 */
export const createBotCommandAccessAtom = (server: BotCommandAccessSources) =>
  Atom.family((key: string) =>
    Atom.make(
      (get): ReadonlySet<EnvironmentId> =>
        new Set(
          (key.split(",").filter(Boolean) as EnvironmentId[]).filter((environmentId) =>
            get(server.botCommand.permissionAtom(environmentId)),
          ),
        ),
    ).pipe(Atom.withLabel(`nitro:bot-command-access:${key}`)),
  );

/** Scoped connected targets that can take a new Bot now: current enough and open to Bot commands. */
export function newBotTargets<
  T extends {
    readonly environmentId: EnvironmentId;
    readonly serverConfig: {
      readonly environment: { readonly databaseMigration?: number | undefined };
    };
  },
>(targets: readonly T[], canCommand: ReadonlySet<EnvironmentId>): readonly T[] {
  return targets.filter(
    (target) =>
      canCommand.has(target.environmentId) &&
      !needsBotHostUpdate(target.serverConfig.environment.databaseMigration),
  );
}

/** Hosts whose first or window-switch reads are in flight; their missing-runs gaps are not yet warnings. */
export function loadingBotFleetHosts(view: BotFleetView): ReadonlySet<EnvironmentId> {
  return new Set(view.hosts.filter((host) => host.loading).map((host) => host.environmentId));
}

export interface BotFleetRow {
  readonly logicalBotId: string;
  readonly name: string;
  readonly state: BotRowState;
  /** Issues worst first, leaving out missing-runs gaps from hosts still loading. */
  readonly issues: readonly BotHealthIssue[];
  /** One per installation host, in label order. */
  readonly environmentIds: readonly EnvironmentId[];
  readonly enabledCount: number;
  readonly installationCount: number;
  readonly active: number;
  readonly latest: (BotFleetRunEvidence & { readonly environmentId: EnvironmentId }) | null;
  readonly health: LogicalBotHealth;
}

/** Only the missing-runs gap waits on a loading host; catalog-confirmed problems stay visible. */
function isPendingGap(issue: BotHealthIssue, loading: ReadonlySet<EnvironmentId>): boolean {
  return issue.cause === "data_unreported" && loading.has(issue.environmentId);
}

function rowState(
  paused: boolean,
  allIssues: readonly BotHealthIssue[],
  pending: boolean,
  loading: ReadonlySet<EnvironmentId>,
): { readonly state: BotRowState; readonly issues: readonly BotHealthIssue[] } {
  const issues = allIssues
    .filter((issue) => !isPendingGap(issue, loading))
    .toSorted((left, right) => SEVERITY[right.state] - SEVERITY[left.state]);
  if (paused) return { state: "paused", issues };
  const worst = issues[0]?.state;
  if (worst !== undefined) return { state: worst, issues };
  return { state: pending ? "loading" : "healthy", issues };
}

export function botRowState(
  bot: LogicalBotHealth,
  loading: ReadonlySet<EnvironmentId>,
): { readonly state: BotRowState; readonly issues: readonly BotHealthIssue[] } {
  const pending = bot.installations.some((entry) => loading.has(entry.environmentId));
  return rowState(bot.paused, bot.issues, pending, loading);
}

export function installationRowState(
  installation: BotInstallationHealth,
  loading: ReadonlySet<EnvironmentId>,
): BotRowState {
  const pending = loading.has(installation.environmentId);
  return rowState(installation.paused, installation.issues, pending, loading).state;
}

export function buildBotFleetRows(
  view: BotFleetView,
  environments: readonly BotFleetEnvironment[],
  locale?: string,
): readonly BotFleetRow[] {
  const loading = loadingBotFleetHosts(view);
  const labelOf = environmentLabelLookup(environments);
  return view.bots
    .map((health): BotFleetRow => {
      const { state, issues } = botRowState(health, loading);
      const environmentIds = [
        ...new Set(health.installations.map((entry) => entry.environmentId)),
      ].toSorted((left, right) => labelOf(left).localeCompare(labelOf(right), locale));
      const named =
        health.installations.find((entry) => !entry.paused) ?? health.installations[0] ?? null;
      return {
        logicalBotId: health.logicalBotId,
        name: named?.bot.name ?? health.logicalBotId,
        state,
        issues,
        environmentIds,
        enabledCount: health.installations.filter((entry) => !entry.paused).length,
        installationCount: health.installations.length,
        active: health.runs.active,
        latest: health.evidence.latest,
        health,
      };
    })
    .toSorted(
      (left, right) =>
        left.name.localeCompare(right.name, locale) ||
        (left.logicalBotId < right.logicalBotId ? -1 : 1),
    );
}

export function countBotRowStates(
  rows: readonly BotFleetRow[],
): Readonly<Record<BotRowState, number>> {
  const counts: Record<BotRowState, number> = {
    healthy: 0,
    degraded: 0,
    blocked: 0,
    unknown: 0,
    paused: 0,
    loading: 0,
  };
  for (const row of rows) counts[row.state]++;
  return counts;
}

/** A run waiting on the user first, then blocked, then degraded: the rows a person can act on. */
export function botsNeedingAttention(
  rows: readonly BotFleetRow[],
  filter: BotRowState | null,
): readonly BotFleetRow[] {
  if (filter !== null) return rows.filter((row) => row.state === filter);
  const waiting = (row: BotFleetRow) => row.health.runs.awaitingInput > 0;
  return [
    ...rows.filter(waiting),
    ...rows.filter((row) => !waiting(row) && row.state === "blocked"),
    ...rows.filter((row) => !waiting(row) && row.state === "degraded"),
  ];
}

export function filterBotRows(
  rows: readonly BotFleetRow[],
  input: {
    readonly query: string;
    readonly state: BotRowState | null;
    readonly environmentId: EnvironmentId | null;
  },
  environments: readonly BotFleetEnvironment[],
): readonly BotFleetRow[] {
  const query = input.query.trim().toLocaleLowerCase();
  const labelOf = environmentLabelLookup(environments);
  return rows.filter(
    (row) =>
      (input.state === null || row.state === input.state) &&
      (input.environmentId === null || row.environmentIds.includes(input.environmentId)) &&
      (query === "" ||
        [
          ...row.health.installations.map((entry) => entry.bot.name),
          ...row.environmentIds.map(labelOf),
        ].some((text) => text.toLocaleLowerCase().includes(query))),
  );
}

/** Manage's empty list: still loading while any host's reads are in flight, so never a false "none". */
export function botManageEmptyText(
  rowCount: number,
  loading: ReadonlySet<EnvironmentId>,
  resolve: MessageResolver,
): string {
  if (loading.size > 0) return resolve(msg("Loading Bots…"));
  return rowCount === 0 ? resolve(msg("No Bots yet.")) : resolve(msg("No matching Bots."));
}

/**
 * Overview's reliability lines. While any host in scope is loading it may still report runs or a
 * mirror of this Bot, so the counts say they are updating instead of claiming none or listing gaps.
 */
export function botReliabilityText(
  runs: LogicalBotHealth["runs"],
  loading: ReadonlySet<EnvironmentId>,
  resolve: MessageResolver,
): { readonly summary: string; readonly coverage: string | null } {
  const pending = loading.size > 0;
  const updating = resolve(msg("Updating run activity…"));
  const gaps = runs.complete
    ? null
    : runs.gaps.map((gap) => botCoverageGapText(gap, resolve)).join(" ");
  const decided = runs.completed + runs.failed + runs.timedOut;
  if (decided === 0) {
    return {
      summary: pending ? updating : resolve(msg("No finished runs in this window")),
      coverage: pending ? null : gaps,
    };
  }
  return {
    summary: resolve(msg`${{ completed: runs.completed }} of ${{ total: decided }} runs completed`),
    coverage: pending ? updating : gaps,
  };
}

export function environmentLabelLookup(environments: readonly BotFleetEnvironment[]) {
  const labels = new Map(environments.map((entry) => [entry.environmentId, entry.label]));
  return (environmentId: EnvironmentId) => labels.get(environmentId) ?? environmentId;
}

export interface BotChartBar {
  readonly index: number;
  readonly start: string;
  readonly completed: number;
  /** Failed, timed out or never started. */
  readonly problems: number;
  /** Interrupted or cancelled. */
  readonly stopped: number;
  readonly total: number;
}

/** One bar per timeline bucket, zero-filled; the Fleet read sends only buckets with counts. */
export function botChartBars(
  timeline: BotFleetTimeline | null,
  buckets: readonly BotFleetBucket[],
): readonly BotChartBar[] {
  if (timeline === null) return [];
  const byIndex = new Map(buckets.map((bucket) => [bucket.index, bucket]));
  return timeline.bucketStarts.map((start, index) => {
    const bucket = byIndex.get(index);
    const completed = bucket?.completed ?? 0;
    const problems = (bucket?.failed ?? 0) + (bucket?.timedOut ?? 0) + (bucket?.neverStarted ?? 0);
    const stopped = (bucket?.interrupted ?? 0) + (bucket?.cancelled ?? 0);
    return { index, start, completed, problems, stopped, total: completed + problems + stopped };
  });
}

/** First, middle and last bucket labels; hourly windows show hours, day windows show dates. */
export function botChartAxisLabels(
  timeline: BotFleetTimeline | null,
  locale?: string,
): readonly { readonly index: number; readonly label: string }[] {
  if (timeline === null || timeline.bucketStarts.length === 0) return [];
  const starts = timeline.bucketStarts;
  const picks = [...new Set([0, Math.floor((starts.length - 1) / 2), starts.length - 1])];
  const format = new Intl.DateTimeFormat(
    locale,
    timeline.window === "24h"
      ? { hour: "numeric", timeZone: timeline.timeZone }
      : timeline.window === "7d"
        ? { weekday: "short", timeZone: timeline.timeZone }
        : { month: "short", day: "numeric", timeZone: timeline.timeZone },
  );
  return picks.map((index) => ({ index, label: format.format(new Date(starts[index]!)) }));
}

export function botFleetWindowLabel(window: BotFleetWindow, resolve: MessageResolver): string {
  switch (window) {
    case "24h":
      return resolve(msg({ context: "Bot Fleet time window" })`24 hours`);
    case "7d":
      return resolve(msg({ context: "Bot Fleet time window" })`7 days`);
    case "30d":
      return resolve(msg({ context: "Bot Fleet time window" })`30 days`);
  }
}

export function botRowStateLabel(state: BotRowState, resolve: MessageResolver): string {
  switch (state) {
    case "healthy":
      return resolve(msg({ context: "Bot health" })`Healthy`);
    case "degraded":
      return resolve(msg({ context: "Bot health" })`Degraded`);
    case "blocked":
      return resolve(msg({ context: "Bot health" })`Blocked`);
    case "unknown":
      return resolve(msg({ context: "Bot health" })`Unknown`);
    case "paused":
      return resolve(msg({ context: "Bot health" })`Paused`);
    case "loading":
      return resolve(msg({ context: "Bot health" })`Loading`);
  }
}

/** Manage's second line: the top issue, else how many hosts run it and what it did last. */
export function botRowSummary(
  row: BotFleetRow,
  labelOf: (environmentId: EnvironmentId) => string,
  resolve: MessageResolver,
): string {
  const issue = row.issues[0];
  if (issue !== undefined) return botIssueReason(issue, labelOf(issue.environmentId), resolve);
  const hosts =
    row.installationCount > 1
      ? resolve(
          msg`${{ enabled: row.enabledCount }} of ${{ total: row.installationCount }} enabled`,
        )
      : labelOf(row.environmentIds[0]!);
  const activity =
    row.active > 0
      ? resolve(msg`${{ count: row.active }} running`)
      : row.latest !== null
        ? resolve(
            msg`Last run ${{ outcome: botRunOutcomeLabel(row.latest.outcome, resolve).toLocaleLowerCase() }}`,
          )
        : resolve(msg("No runs yet"));
  return `${hosts} · ${activity}`;
}

/** One environment's line under a group: whether its editor can open, and why or what it runs. */
export function botInstallationSummary(
  installation: BotInstallationHealth,
  host: {
    /** The entry's name, so the line repeats the Bot's own only when it differs. */
    readonly name: string;
    readonly label: string;
    readonly connected: boolean;
    readonly databaseMigration: number | undefined;
    readonly canCommand: boolean;
  },
  resolve: MessageResolver,
): { readonly editable: boolean; readonly detail: string } {
  const blocked = !host.connected
    ? resolve(msg("Not connected"))
    : needsBotHostUpdate(host.databaseMigration)
      ? resolve(msg("Update this environment to edit its Bots."))
      : !host.canCommand
        ? resolve(msg("View only"))
        : null;
  const issue = installation.issues[0];
  const about =
    blocked ??
    (issue === undefined
      ? installation.bot.modelSelection.model
      : botIssueReason(issue, host.label, resolve));
  return {
    editable: blocked === null,
    detail: installation.bot.name === host.name ? about : `${installation.bot.name} · ${about}`,
  };
}

export function botIssueReason(
  issue: BotHealthIssue,
  host: string,
  resolve: MessageResolver,
): string {
  const text = (() => {
    switch (issue.cause) {
      case "policy_blocked":
        return issue.detail
          ? resolve(msg`${{ reason: issue.detail }} on ${{ host }}`)
          : resolve(msg`Blocked by policy on ${{ host }}`);
      case "dispatch_failed":
        return resolve(msg`A trigger could not start on ${{ host }}`);
      case "run_failed":
        return issue.detail === "timed_out"
          ? resolve(msg`Last run timed out on ${{ host }}`)
          : issue.detail === "never_started"
            ? resolve(msg`Last run never started on ${{ host }}`)
            : resolve(msg`Last run failed on ${{ host }}`);
      case "host_offline":
        return resolve(msg`${{ host }} is offline`);
      case "host_stale":
        return resolve(msg`${{ host }} is not connected · last known data`);
      case "host_denied":
        return resolve(msg`No access to ${{ host }}`);
      case "host_unseen":
        return resolve(msg`${{ host }} has not loaded`);
      case "data_unreported":
        return issue.detail === "unsupported"
          ? resolve(msg`Update ${{ host }} to see run health`)
          : issue.detail === "truncated"
            ? resolve(msg`${{ host }} has more Bots than one read carries`)
            : resolve(msg`${{ host }} has not reported runs`);
    }
  })();
  return issue.outdated ? resolve(msg`${{ reason: text }} · before the last edit`) : text;
}

export function botCoverageGapText(gap: BotCoverageGap, resolve: MessageResolver): string {
  switch (gap) {
    case "retention":
      return resolve(msg("Older runs are past retention."));
    case "pending_records":
      return resolve(msg("Some finished runs are still being recorded."));
    case "truncated":
      return resolve(msg("A host has more Bots than one read carries."));
    case "host_hidden":
      return resolve(msg("Some environments are not connected."));
    case "unsupported":
      return resolve(msg("Some environments need an update to report runs."));
    case "unavailable":
      return resolve(msg("Some environments did not answer."));
    case "unreported":
      return resolve(msg("Some Bots have not reported runs."));
    case "misaligned":
      return resolve(msg("Some environments use another time zone."));
    case "other":
      return resolve(msg("Some runs may be missing."));
  }
}

/** Why a host's Bots or runs are missing from the Fleet, or null when it is fully counted. */
export function botFleetHostGap(
  host: BotFleetHost,
  label: string,
  resolve: MessageResolver,
): string | null {
  if (host.loading) return null;
  switch (host.reach) {
    case "denied":
      return resolve(msg`No access to Bots on ${{ host: label }}.`);
    case "stale":
      return resolve(msg`${{ host: label }} is not connected. Showing its last known Bots.`);
    case "offline":
      return resolve(msg`${{ host: label }} is offline.`);
    case "unseen":
      return resolve(msg`Connect ${{ host: label }} to include its Bots.`);
    case "live":
      return host.fleetVersion === null
        ? resolve(msg`Update ${{ host: label }} to include its run activity.`)
        : null;
  }
}

export function botRunOutcomeLabel(
  outcome: BotFleetRunEvidence["outcome"],
  resolve: MessageResolver,
): string {
  switch (outcome) {
    case "completed":
      return resolve(msg({ context: "Bot run outcome" })`Completed`);
    case "failed":
      return resolve(msg({ context: "Bot run outcome" })`Failed`);
    case "timed_out":
      return resolve(msg({ context: "Bot run outcome" })`Timed out`);
    case "interrupted":
      return resolve(msg({ context: "Bot run outcome" })`Interrupted`);
    case "cancelled":
      return resolve(msg({ context: "Bot run outcome" })`Cancelled`);
    case "rolled_back":
      return resolve(msg({ context: "Bot run outcome" })`Rolled back`);
    case "never_started":
      return resolve(msg({ context: "Bot run outcome" })`Never started`);
  }
}

/** Today shows a time; older evidence shows a short date and time. */
export function formatBotEvidenceTime(iso: string, nowMs: number, locale?: string): string {
  const at = new Date(iso);
  const now = new Date(nowMs);
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  return new Intl.DateTimeFormat(
    locale,
    sameDay
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  ).format(at);
}
