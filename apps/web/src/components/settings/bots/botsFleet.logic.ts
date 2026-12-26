import type { BotMutationDestination } from "@t3tools/client-runtime/bot-mutations";
import { BOT_MUTATION_VERSION } from "@t3tools/contracts/botFleet";
import type { BotFleetHost, BotFleetView } from "@t3tools/client-runtime/bot-fleet";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type {
  BotCoverageGap,
  BotFleetTimeline,
  BotHealthIssue,
  BotHealthState,
  BotInstallationHealth,
  BotRunStats,
  LogicalBotHealth,
} from "@t3tools/client-runtime/bot-fleet-health";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  BotFleetCounts,
  BotFleetRunOutcome,
  BotFleetWindow,
} from "@t3tools/contracts/botFleet";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { mSource, msg, type Msg } from "gt-react";

import type { MessageResolver } from "../../../i18n/messages";

/** The Bots page: the Fleet, the Manage list, one logical Bot's Overview, or its Configure page. */
export type BotsView =
  | { readonly kind: "fleet" }
  | { readonly kind: "manage" }
  | { readonly kind: "bot" | "configure"; readonly logicalBotId: string };

export function resolveBotsView(search: {
  readonly view?: "manage" | "bot" | "configure" | undefined;
  readonly logicalBotId?: string | undefined;
}): BotsView {
  if ((search.view === "bot" || search.view === "configure") && search.logicalBotId !== undefined)
    return { kind: search.view, logicalBotId: search.logicalBotId };
  if (search.view === "manage") return { kind: "manage" };
  return { kind: "fleet" };
}

/** Health beside intent: paused is chosen, and `checking` is a host whose first answer is pending. */
export type BotStatus = BotHealthState | "paused" | "checking";

export const BOT_STATUS_ORDER = [
  "blocked",
  "degraded",
  "unknown",
  "checking",
  "healthy",
  "paused",
] as const satisfies readonly BotStatus[];

export const BOT_STATUS_LABELS: Record<BotStatus, string | Msg> = {
  healthy: msg({ context: "Bot health" })`Healthy`,
  degraded: msg({ context: "Bot health" })`Degraded`,
  blocked: msg({ context: "Bot health" })`Blocked`,
  unknown: msg({ context: "Bot health" })`Unknown`,
  paused: msg({ context: "Bot health" })`Paused`,
  checking: msg({ context: "Bot health" })`Checking`,
};

/** Theme tokens, so every Supernova palette and light mode keep their own contrast. */
export const BOT_STATUS_TONE: Record<BotStatus, { readonly text: string; readonly fill: string }> =
  {
    healthy: { text: "text-success-foreground", fill: "var(--success)" },
    degraded: { text: "text-warning-foreground", fill: "var(--warning)" },
    blocked: { text: "text-destructive-foreground", fill: "var(--destructive)" },
    unknown: { text: "text-muted-foreground", fill: "var(--muted-foreground)" },
    checking: { text: "text-muted-foreground", fill: "var(--border)" },
    paused: { text: "text-info-foreground", fill: "var(--info)" },
  };

export function isHostLoading(host: BotFleetHost): boolean {
  return host.loading;
}

export function loadingHostIds(view: Pick<BotFleetView, "hosts">): ReadonlySet<EnvironmentId> {
  return new Set(view.hosts.filter((host) => host.loading).map((host) => host.environmentId));
}

/** A zero while a host's first answer is pending is not a count yet. */
export function settledCount(count: number, loading: boolean): number | null {
  return loading && count === 0 ? null : count;
}

/** Run counts read as partial only once no host still owes its first answer. */
export function runsPartial(
  summary: Pick<RunSummary, "complete" | "total">,
  botCount: number,
  loading: boolean,
): boolean {
  return !loading && !summary.complete && summary.total + botCount > 0;
}

/** Only a live host proves its version; a disconnected or unseen one says nothing about updates. */
export function fleetNeedsUpdate(
  hosts: readonly Pick<BotFleetHost, "reach" | "fleetVersion">[],
): boolean {
  const live = hosts.filter((host) => host.reach === "live");
  return live.length > 0 && live.every((host) => host.fleetVersion === null);
}

/**
 * How this client reaches a host. `connecting` is a first attempt that will answer soon;
 * `reconnecting` retries after a failure and may not; `settled` is disabled, offline or refused.
 */
export type BotsHostLink = "ready" | "connecting" | "reconnecting" | "settled";

export function botsHostLink(environment: {
  readonly entry: { readonly enabled: boolean };
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: unknown;
}): BotsHostLink {
  if (!environment.entry.enabled) return "settled";
  switch (environment.connection.phase) {
    case "connected":
      return environment.serverConfig === null ? "connecting" : "ready";
    case "connecting":
      return "connecting";
    case "reconnecting":
      return "reconnecting";
    default:
      return "settled";
  }
}

/**
 * The catalog reports ready before desktop discovers its own primary environment, so until then
 * it cannot prove a Bot, host or the whole list absent. Hosted and local-disabled clients never
 * discover one. Pass the global catalog: a scope filter may leave the primary out on purpose.
 */
export function botsEnvironmentsSettled(input: {
  readonly catalogReady: boolean;
  readonly expectsPrimary: boolean;
  readonly environments: ReadonlyArray<{
    readonly entry: { readonly target: { readonly _tag: string } };
  }>;
}): boolean {
  if (!input.catalogReady) return false;
  return (
    !input.expectsPrimary ||
    input.environments.some((entry) => entry.entry.target._tag === "PrimaryConnectionTarget")
  );
}

/**
 * An Overview whose Bot is not in the rows waits while the environment list, a connection or a
 * first read is still starting. A host retrying after a failure may hold the Bot, so it gets a
 * neutral notice rather than an endless spinner; only settled hosts make the Bot unavailable.
 */
export function overviewFallback(
  view: Pick<BotFleetView, "hosts">,
  links: readonly BotsHostLink[],
  environmentsReady: boolean,
): "loading" | "reconnecting" | "unavailable" {
  if (!environmentsReady || links.includes("connecting") || view.hosts.some((host) => host.loading))
    return "loading";
  return links.includes("reconnecting") ? "reconnecting" : "unavailable";
}

function botStatus(
  bot: Pick<LogicalBotHealth, "paused" | "state" | "issues">,
  loading: ReadonlySet<EnvironmentId>,
): BotStatus {
  if (bot.paused) return "paused";
  // A pending first read is not missing evidence; say so instead of warning.
  if (
    bot.state === "unknown" &&
    bot.issues.some((issue) => loading.has(issue.environmentId)) &&
    bot.issues.every((issue) => issue.state !== "unknown" || loading.has(issue.environmentId))
  )
    return "checking";
  return bot.state;
}

const SEVERITY: Record<BotHealthIssue["state"], number> = { unknown: 1, degraded: 2, blocked: 3 };

/** The issue to lead with: the most severe, preferring one recorded under the current settings. */
export function primaryIssue(
  issues: readonly BotHealthIssue[],
  loading: ReadonlySet<EnvironmentId> = new Set(),
): BotHealthIssue | null {
  let best: BotHealthIssue | null = null;
  for (const issue of issues) {
    if (issue.state === "unknown" && loading.has(issue.environmentId)) continue;
    if (
      best === null ||
      SEVERITY[issue.state] > SEVERITY[best.state] ||
      (SEVERITY[issue.state] === SEVERITY[best.state] && best.outdated && !issue.outdated)
    )
      best = issue;
  }
  return best;
}

const RUN_OUTCOME_LABELS: Record<BotFleetRunOutcome, string | Msg> = {
  completed: msg({ context: "Bot run outcome" })`Completed`,
  failed: msg({ context: "Bot run outcome" })`Failed`,
  timed_out: msg({ context: "Bot run outcome" })`Timed out`,
  interrupted: msg({ context: "Bot run outcome" })`Interrupted`,
  cancelled: msg({ context: "Bot run outcome" })`Cancelled`,
  rolled_back: msg({ context: "Bot run outcome" })`Rolled back`,
  never_started: msg({ context: "Bot run outcome" })`Never started`,
};

export function runOutcomeLabel(outcome: string, resolve: MessageResolver = mSource): string {
  const label = RUN_OUTCOME_LABELS[outcome as BotFleetRunOutcome];
  return label === undefined ? outcome : resolve(label);
}

function gapReason(gap: string | null, host: string, resolve: MessageResolver): string {
  switch (gap as BotCoverageGap | null) {
    case "unsupported":
      return resolve(msg`${{ host }} needs an update to report runs`);
    case "truncated":
      return resolve(msg`${{ host }} has more Bots than one report carries`);
    case "unreported":
      return resolve(msg`${{ host }} has not reported runs for this Bot yet`);
    case "unavailable":
      return resolve(msg`${{ host }} did not answer the run report`);
    case "retention":
      return resolve(msg`${{ host }} no longer keeps runs this old`);
    case "pending_records":
      return resolve(msg`${{ host }} is still recording finished runs`);
    case "misaligned":
      return resolve(msg`${{ host }} reports runs on another timeline`);
    default:
      return resolve(msg`Run data from ${{ host }} is incomplete`);
  }
}

/** One plain sentence for an issue; `detail` from the host (policy text, outcome) stays as sent. */
export function issueSummary(
  issue: BotHealthIssue,
  host: string,
  resolve: MessageResolver = mSource,
): string {
  switch (issue.cause) {
    case "policy_blocked":
      return issue.detail
        ? resolve(msg`Blocked by policy on ${{ host }}: ${{ detail: issue.detail }}`)
        : resolve(msg`Blocked by policy on ${{ host }}`);
    case "dispatch_failed":
      return resolve(msg`A trigger could not start a run on ${{ host }}`);
    case "run_failed": {
      const outcome = runOutcomeLabel(issue.detail ?? "failed", resolve).toLowerCase();
      return issue.outdated
        ? resolve(msg`Last run ${{ outcome }} on ${{ host }}, before the latest edit`)
        : resolve(msg`Last run ${{ outcome }} on ${{ host }}`);
    }
    case "host_offline":
      return resolve(msg`${{ host }} is offline`);
    case "host_stale":
      return resolve(msg`${{ host }} is disconnected · showing last-known settings`);
    case "host_unseen":
      return resolve(msg`No data from ${{ host }} yet`);
    case "host_denied":
      return resolve(msg`You do not have access to ${{ host }}`);
    case "data_unreported":
      return gapReason(issue.detail, host, resolve);
  }
}

/**
 * Bots that need a decision: a run waiting for approval first, then blocked, then degraded;
 * unknown stays in the health filter.
 */
export function attentionBots<
  T extends {
    readonly status: BotStatus;
    readonly name: string;
    readonly health: { readonly runs: Pick<BotRunStats, "awaitingInput"> };
  },
>(rows: readonly T[]): T[] {
  const awaiting = (row: T) => row.health.runs.awaitingInput > 0;
  return rows
    .filter((row) => awaiting(row) || row.status === "blocked" || row.status === "degraded")
    .toSorted(
      (left, right) =>
        Number(awaiting(right)) - Number(awaiting(left)) ||
        BOT_STATUS_ORDER.indexOf(left.status) - BOT_STATUS_ORDER.indexOf(right.status) ||
        left.name.localeCompare(right.name),
    );
}

export function statusCounts(statuses: readonly BotStatus[]): Record<BotStatus, number> {
  const counts: Record<BotStatus, number> = {
    healthy: 0,
    degraded: 0,
    blocked: 0,
    unknown: 0,
    paused: 0,
    checking: 0,
  };
  for (const status of statuses) counts[status] += 1;
  return counts;
}

const COUNT_KEYS = [
  "completed",
  "failed",
  "timedOut",
  "interrupted",
  "cancelled",
  "neverStarted",
  "refused",
  "dispatchFailed",
] as const satisfies readonly (keyof BotFleetCounts)[];

export interface RunSummary {
  readonly total: number;
  readonly completed: number;
  readonly problems: number;
  readonly active: number;
  /** Indexed like the timeline's `bucketStarts`. */
  readonly buckets: readonly BotFleetCounts[];
  readonly gaps: readonly BotCoverageGap[];
  readonly complete: boolean;
  readonly completionRate: number | null;
}

const executions = (counts: BotFleetCounts) =>
  counts.completed +
  counts.failed +
  counts.timedOut +
  counts.interrupted +
  counts.cancelled +
  counts.neverStarted;
export const problemRuns = (counts: BotFleetCounts) =>
  counts.failed + counts.timedOut + counts.neverStarted;
export const runsIn = executions;

/**
 * Sums the runs of the Bots on screen. Host-wide gaps always carry over, so a narrowed view never
 * reads as complete when the Fleet behind it is not.
 */
export function summarizeRuns(
  runs: readonly BotRunStats[],
  timeline: BotFleetTimeline | null,
  fleetGaps: readonly BotCoverageGap[],
): RunSummary {
  const size = timeline?.bucketStarts.length ?? 0;
  const buckets = Array.from({ length: size }, () => {
    const counts: { -readonly [K in keyof BotFleetCounts]: number } = {
      completed: 0,
      failed: 0,
      timedOut: 0,
      interrupted: 0,
      cancelled: 0,
      neverStarted: 0,
      refused: 0,
      dispatchFailed: 0,
    };
    return counts;
  });
  let total = 0;
  let completed = 0;
  let decided = 0;
  let problems = 0;
  let active = 0;
  const gaps = new Set<BotCoverageGap>(fleetGaps);
  for (const entry of runs) {
    total += entry.total;
    completed += entry.completed;
    decided += entry.completed + entry.failed + entry.timedOut;
    problems += problemRuns(entry);
    active += entry.active;
    for (const gap of entry.gaps) gaps.add(gap);
    for (const bucket of entry.buckets) {
      const into = buckets[bucket.index];
      if (into === undefined) continue;
      for (const key of COUNT_KEYS) into[key] += bucket[key];
    }
  }
  const complete = gaps.size === 0;
  return {
    total,
    completed,
    problems,
    active,
    buckets,
    gaps: [...gaps].toSorted(),
    complete,
    completionRate: complete && decided > 0 ? completed / decided : null,
  };
}

/** Labels for the chart's buckets, in the zone the host bucketed them in. */
export function bucketLabels(
  timeline: Pick<BotFleetTimeline, "bucketStarts" | "timeZone" | "window">,
  locale: string,
): { readonly short: string; readonly long: string }[] {
  const zone = { timeZone: timeline.timeZone };
  const short = new Intl.DateTimeFormat(
    locale,
    timeline.window === "24h"
      ? { hour: "numeric", ...zone }
      : timeline.window === "7d"
        ? { weekday: "short", ...zone }
        : { month: "short", day: "numeric", ...zone },
  );
  const long = new Intl.DateTimeFormat(
    locale,
    timeline.window === "24h"
      ? { month: "short", day: "numeric", hour: "numeric", ...zone }
      : { weekday: "short", month: "short", day: "numeric", ...zone },
  );
  return timeline.bucketStarts.map((start) => {
    const date = new Date(start);
    return { short: short.format(date), long: long.format(date) };
  });
}

/** Which bucket labels fit under the axis without colliding. */
export function axisLabelVisible(index: number, count: number): boolean {
  if (count <= 8) return true;
  const step = Math.ceil(count / 6);
  return index % step === 0 || index === count - 1;
}

/** A tick step so four gridlines cover the peak: 1, 2, 5, 10, 20, 50… */
export function chartTick(peak: number): number {
  const target = Math.max(1, peak) / 4;
  for (let base = 1; ; base *= 10)
    for (const factor of [1, 2, 5]) if (base * factor >= target) return base * factor;
}

export const FLEET_WINDOWS = ["24h", "7d", "30d"] as const satisfies readonly BotFleetWindow[];

export const FLEET_WINDOW_LABELS: Record<BotFleetWindow, string> = {
  "24h": msg("Last 24 hours"),
  "7d": msg("Last 7 days"),
  "30d": msg("Last 30 days"),
};

/** The logical Bot's name as its primary host knows it; names never merge installations. */
function representativeInstallation(
  bot: Pick<LogicalBotHealth, "installations">,
  primaryEnvironmentId: EnvironmentId | null | undefined,
): BotInstallationHealth {
  return (
    bot.installations.find((entry) => entry.environmentId === primaryEnvironmentId) ??
    bot.installations[0]!
  );
}

export interface UpcomingRun {
  readonly logicalBotId: string;
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask;
  readonly at: string;
}

/**
 * Enabled triggers of enabled installations with a known next run, soonest first. A trigger a
 * mirror shares (same id, same time) is listed once.
 */
export function upcomingRuns(
  bots: readonly LogicalBotHealth[],
  triggersFor: (
    environmentId: EnvironmentId,
    botId: string,
  ) => readonly ScheduledTask[] | undefined,
): UpcomingRun[] {
  const seen = new Set<string>();
  const runs: UpcomingRun[] = [];
  for (const bot of bots) {
    for (const installation of bot.installations) {
      if (!installation.bot.enabled) continue;
      for (const task of triggersFor(installation.environmentId, installation.botId) ?? []) {
        if (!task.enabled || task.nextRunAt === null || task.blockedByPolicy !== undefined)
          continue;
        const key = JSON.stringify([bot.logicalBotId, task.id, task.nextRunAt]);
        if (seen.has(key)) continue;
        seen.add(key);
        runs.push({
          logicalBotId: bot.logicalBotId,
          environmentId: installation.environmentId,
          task,
          at: task.nextRunAt,
        });
      }
    }
  }
  return runs.toSorted((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

/** Installations with a run in progress or waiting to start, per logical Bot. */
export function runningInstallations(bot: LogicalBotHealth): BotInstallationHealth[] {
  return bot.installations.filter((entry) => entry.runs.active > 0 || entry.runs.queued > 0);
}

/** Installations with a run held by a pending approval or question. */
export function awaitingInstallations(bot: LogicalBotHealth): BotInstallationHealth[] {
  return bot.installations.filter((entry) => entry.runs.awaitingInput > 0);
}

export interface ManageFilter {
  readonly query: string;
  readonly status: BotStatus | "all";
  readonly environmentId: EnvironmentId | null;
}

export const EMPTY_MANAGE_FILTER: ManageFilter = { query: "", status: "all", environmentId: null };

/**
 * The filter as shown: an environment that left the scope, or the only one left (whose picker is
 * hidden), filters nothing, so the visible controls and the rows always agree.
 */
export function effectiveManageFilter(
  filter: ManageFilter,
  hosts: readonly Pick<BotsHost, "environmentId">[],
): ManageFilter {
  if (filter.environmentId === null) return filter;
  return hosts.length > 1 && hosts.some((host) => host.environmentId === filter.environmentId)
    ? filter
    : { ...filter, environmentId: null };
}

export function isManageFilterActive(filter: ManageFilter): boolean {
  return filter.query.trim() !== "" || filter.status !== "all" || filter.environmentId !== null;
}

/** Search reads every installation's name, its hosts and its trigger titles. */
export function matchesManageFilter(
  row: {
    readonly status: BotStatus;
    readonly installations: readonly {
      readonly health: { readonly environmentId: EnvironmentId };
    }[];
    readonly searchText: string;
  },
  filter: ManageFilter,
): boolean {
  if (filter.status !== "all" && row.status !== filter.status) return false;
  if (
    filter.environmentId !== null &&
    !row.installations.some((entry) => entry.health.environmentId === filter.environmentId)
  )
    return false;
  const query = filter.query.trim().toLocaleLowerCase();
  return query === "" || row.searchText.toLocaleLowerCase().includes(query);
}

export interface BotsHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  /** Predates Bots and cannot hold or edit them. */
  readonly outdated: boolean;
  readonly machine: EnvironmentMachineKind;
}

export interface BotsHostCatalog {
  readonly tasks: readonly ScheduledTask[];
  readonly timeZone?: string | undefined;
}

export interface BotRowInstallation {
  readonly health: BotInstallationHealth;
  readonly host: BotsHost | undefined;
  readonly label: string;
  /** Undefined when this client holds no current catalog for the host. */
  readonly triggers: readonly ScheduledTask[] | undefined;
  readonly timeZone: string | undefined;
  /** Connected, current, and this client may operate Bots there. */
  readonly writable: boolean;
}

export interface BotRow {
  readonly logicalBotId: string;
  readonly health: LogicalBotHealth;
  readonly status: BotStatus;
  readonly name: string;
  readonly representative: BotRowInstallation;
  readonly installations: readonly BotRowInstallation[];
  readonly searchText: string;
}

/** One row per logical Bot from the Fleet's identity grouping; never merged by name. */
export function buildBotRows(input: {
  readonly view: BotFleetView;
  readonly hosts: readonly BotsHost[];
  readonly catalogs: ReadonlyMap<EnvironmentId, BotsHostCatalog>;
  readonly writable: (environmentId: EnvironmentId) => boolean;
  readonly primaryEnvironmentId: EnvironmentId | null | undefined;
  readonly unknownHostLabel: string;
}): BotRow[] {
  const loading = loadingHostIds(input.view);
  const hostsById = new Map(input.hosts.map((host) => [host.environmentId, host]));
  const rows: BotRow[] = [];
  for (const bot of input.view.bots) {
    const installations = bot.installations.map((health): BotRowInstallation => {
      const host = hostsById.get(health.environmentId);
      const catalog = host?.connected ? input.catalogs.get(health.environmentId) : undefined;
      return {
        health,
        host,
        label: host?.label ?? input.unknownHostLabel,
        triggers: catalog?.tasks.filter((task) => task.botId === health.botId),
        timeZone: catalog?.timeZone,
        writable:
          host !== undefined &&
          host.connected &&
          !host.outdated &&
          input.writable(health.environmentId),
      };
    });
    const primary = representativeInstallation(bot, input.primaryEnvironmentId);
    const representative =
      installations.find((entry) => entry.health === primary) ?? installations[0]!;
    rows.push({
      logicalBotId: bot.logicalBotId,
      health: bot,
      status: botStatus(bot, loading),
      name: representative.health.bot.name,
      representative,
      installations,
      searchText: [
        ...new Set(installations.map((entry) => entry.health.bot.name)),
        ...installations.map((entry) => entry.label),
        ...installations.flatMap((entry) => (entry.triggers ?? []).map((task) => task.title)),
      ].join("\n"),
    });
  }
  return rows.toSorted(
    (left, right) =>
      left.name.localeCompare(right.name) || left.logicalBotId.localeCompare(right.logicalBotId),
  );
}

/** The exact installation a Run once assignment is addressed to. */
export interface BotRunTarget {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}

/** Installations that can take a run now: writable (connected, current, permitted) and enabled. */
export function botRunTargets(installations: readonly BotRowInstallation[]): BotRowInstallation[] {
  return installations.filter((entry) => entry.writable && entry.health.bot.enabled);
}

/** The pinned installation while it can still run; never another host or a replaced Bot id. */
export function botRunTarget(
  runnable: readonly BotRowInstallation[],
  pinned: BotRunTarget | null,
): BotRowInstallation | undefined {
  if (pinned === null) return undefined;
  return runnable.find(
    (entry) =>
      entry.health.environmentId === pinned.environmentId && entry.health.botId === pinned.botId,
  );
}

/**
 * The pin when Run once opens. A pin that can still run stays, and so does one with a typed
 * assignment, so a reopen asks to choose again instead of sending it somewhere new.
 */
export function botRunPinOnOpen(
  runnable: readonly BotRowInstallation[],
  pinned: BotRunTarget | null,
  assignment: string,
): BotRunTarget | null {
  if (pinned !== null && (botRunTarget(runnable, pinned) || assignment.trim() !== ""))
    return pinned;
  const first = runnable[0];
  return first ? { environmentId: first.health.environmentId, botId: first.health.botId } : null;
}

/** Removal scope is always chosen explicitly: one exact installation, or every one you can edit. */
export function removalChoices(row: BotRow, destinations: readonly BotMutationDestination[]) {
  const writable = row.installations.filter((entry) => {
    const host = destinations.find((item) => item.environmentId === entry.health.environmentId);
    return (
      entry.writable &&
      entry.health.runs.active === 0 &&
      host?.connected &&
      (host.legacy ||
        (host.canMutate &&
          (host.mutationVersion ?? 0) >= BOT_MUTATION_VERSION &&
          entry.health.revision !== null))
    );
  });
  const kept = row.installations.filter((entry) => !writable.includes(entry));
  return { writable, kept };
}
