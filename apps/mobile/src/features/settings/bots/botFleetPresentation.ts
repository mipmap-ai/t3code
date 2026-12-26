import type { BotFleetHost, BotFleetView } from "@t3tools/client-runtime/bot-fleet";
import type {
  BotHealthIssue,
  BotHealthState,
  BotInstallationHealth,
  LogicalBotHealth,
} from "@t3tools/client-runtime/bot-fleet-health";
import { groupManagedBots } from "@t3tools/client-runtime/bot-manage-groups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotFleetRunOutcome, BotFleetWindow } from "@t3tools/contracts/botFleet";
import type { ScheduledTask, ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-react-native";

import type { MessageResolver } from "../../../i18n/messages";

/**
 * What a Bot row shows. Health comes from the shared Fleet read; `paused` is shown beside it, and
 * `loading` replaces an unknown that only waits on a host's first read, so it never flashes a
 * warning.
 */
export type BotDisplayStatus = BotHealthState | "paused" | "loading";

export const BOT_DISPLAY_STATUSES = [
  "healthy",
  "degraded",
  "blocked",
  "unknown",
  "paused",
  "loading",
] as const satisfies readonly BotDisplayStatus[];

export const botDisplayStatusLabels: Record<BotDisplayStatus, string | Msg> = {
  healthy: msg({ context: "Bot health" })`Healthy`,
  degraded: msg({ context: "Bot health" })`Degraded`,
  blocked: msg({ context: "Bot health" })`Blocked`,
  unknown: msg({ context: "Bot health" })`Unknown`,
  paused: msg({ context: "Bot health" })`Paused`,
  loading: msg({ context: "Bot health, still loading" })`Checking`,
};

export const BOT_FLEET_WINDOWS = ["24h", "7d", "30d"] as const satisfies readonly BotFleetWindow[];

export const botFleetWindowLabels: Record<BotFleetWindow, string> = {
  "24h": msg("24 hours"),
  "7d": msg("7 days"),
  "30d": msg("30 days"),
};

export interface BotFleetEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly connected: boolean;
}

/** The Settings project filter's member projects across hosts. */
export interface BotFleetProjectScope {
  readonly members: readonly {
    readonly project: { readonly environmentId: EnvironmentId; readonly id: string };
  }[];
}

export interface BotFleetScopedEnvironment {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  /** The host's projects in the Settings project filter; omitted when no project is chosen. */
  readonly projectIds?: readonly string[];
}

/**
 * The hosts a Fleet view reads: every enabled saved host, or only those the Settings scope names.
 * A saved host this client cannot reach stays in, as stale, so its Bots show with an explicit gap.
 * A chosen project keeps only hosts holding one of its projects; `undefined` is a chosen project
 * whose group is gone, which matches nothing.
 */
export function botFleetEnvironments(
  environments: readonly BotFleetEnvironmentInput[],
  selectedIds: ReadonlySet<EnvironmentId> | null,
  project: BotFleetProjectScope | null | undefined,
): readonly BotFleetScopedEnvironment[] {
  return environments
    .filter(
      (entry) => entry.enabled && (selectedIds === null || selectedIds.has(entry.environmentId)),
    )
    .flatMap((entry): BotFleetScopedEnvironment[] => {
      const base = { environmentId: entry.environmentId, connected: entry.connected };
      if (project === null) return [base];
      const projectIds = (project?.members ?? [])
        .filter((member) => member.project.environmentId === entry.environmentId)
        .map((member) => member.project.id);
      return projectIds.length === 0 ? [] : [{ ...base, projectIds }];
    })
    .sort((left, right) => (left.environmentId < right.environmentId ? -1 : 1));
}

/**
 * Catalogs cut to the Fleet's project filter, so schedules and triggers read from them never
 * reach a Bot outside it. A Bot keeps all its triggers; hosts outside the Fleet drop out.
 */
export function scopeBotFleetCatalogs(
  catalogs: ReadonlyMap<EnvironmentId, ScheduledTaskListResult>,
  environments: readonly BotFleetScopedEnvironment[],
): ReadonlyMap<EnvironmentId, ScheduledTaskListResult> {
  if (environments.every((entry) => entry.projectIds === undefined)) return catalogs;
  const scoped = new Map<EnvironmentId, ScheduledTaskListResult>();
  for (const { environmentId, projectIds } of environments) {
    const catalog = catalogs.get(environmentId);
    if (catalog === undefined) continue;
    if (projectIds === undefined) {
      scoped.set(environmentId, catalog);
      continue;
    }
    const bots = catalog.bots?.filter((bot) => projectIds.includes(bot.projectId));
    const botIds = new Set(bots?.map((bot) => bot.id));
    scoped.set(environmentId, {
      ...catalog,
      ...(bots === undefined ? {} : { bots }),
      ...(catalog.botIdentities === undefined
        ? {}
        : {
            botIdentities: catalog.botIdentities.filter((identity) => botIds.has(identity.botId)),
          }),
      tasks: catalog.tasks.filter((task) =>
        task.botId ? botIds.has(task.botId) : projectIds.includes(task.projectId),
      ),
    });
  }
  return scoped;
}

/** Hosts a new Bot can be created on: connected, in the Fleet scope and open to Bot commands. */
export function botCreatableEnvironmentIds(
  environments: readonly BotFleetScopedEnvironment[],
  canCommand: ReadonlySet<EnvironmentId>,
): readonly EnvironmentId[] {
  return environments
    .filter((entry) => entry.connected && canCommand.has(entry.environmentId))
    .map((entry) => entry.environmentId);
}

export interface BotCommandAccessSources {
  readonly botCommand: {
    readonly permissionAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  };
}

/**
 * The hosts, among a comma-joined list of environment ids, that let this client send Bot
 * commands. It follows each host's live grant, so a scope change updates every Bots page.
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
    ).pipe(Atom.withLabel(`bot-fleet:bot-command-access:${key}`)),
  );

export interface BotInstallationAccess {
  readonly connected: boolean;
  readonly outdated: boolean;
  /** The host grants Bot commands: configure, pause, resume, remove and run. */
  readonly canCommand: boolean;
  /** The host grants trigger writes: add and edit triggers. */
  readonly canEditTriggers: boolean;
}

/**
 * What one installation's controls allow. Each kind of change needs its own grant on that exact
 * host; viewing the installation, its triggers and its History needs only a connection.
 */
export function botInstallationActions(access: BotInstallationAccess) {
  const writable = access.connected && !access.outdated;
  return {
    changeBot: writable && access.canCommand,
    editTriggers: writable && access.canEditTriggers,
    history: access.connected,
    notice: !access.connected
      ? ("offline" as const)
      : access.outdated
        ? ("outdated" as const)
        : !access.canCommand
          ? ("denied" as const)
          : null,
  };
}

/** Whether any installation's own editor can open; a group with none has nothing to edit together. */
export function botGroupEditable(
  installations: readonly Pick<BotInstallationHealth, "environmentId">[],
  access: BotRunTargetAccess,
): boolean {
  return installations.some(
    ({ environmentId }) =>
      botInstallationActions({
        connected: access.connected(environmentId),
        outdated: access.outdated(environmentId),
        canCommand: access.canCommand(environmentId),
        canEditTriggers: false,
      }).changeBot,
  );
}

/** One exact installation: the host and that host's Bot. */
export interface BotRunTarget {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}

type BotRunCandidate = Pick<BotInstallationHealth, "environmentId" | "botId" | "paused">;

export interface BotRunTargetAccess {
  readonly connected: (environmentId: EnvironmentId) => boolean;
  readonly outdated: (environmentId: EnvironmentId) => boolean;
  readonly canCommand: (environmentId: EnvironmentId) => boolean;
}

/** Installations Run once can start: not paused, on a connected, current host that grants Bot commands. */
export function botRunTargets<Installation extends BotRunCandidate>(
  installations: readonly Installation[],
  access: BotRunTargetAccess,
): readonly Installation[] {
  return installations.filter(
    (entry) =>
      !entry.paused &&
      access.connected(entry.environmentId) &&
      !access.outdated(entry.environmentId) &&
      access.canCommand(entry.environmentId),
  );
}

/**
 * The installation a pinned Run once target still names, matched exactly by host and Bot. When it
 * is gone there is no fallback: the caller shows it unavailable until the user picks again.
 */
export function botRunTarget<Installation extends BotRunCandidate>(
  targets: readonly Installation[],
  pinned: BotRunTarget | null,
): Installation | undefined {
  if (pinned === null) return undefined;
  return targets.find(
    (entry) => entry.environmentId === pinned.environmentId && entry.botId === pinned.botId,
  );
}

export function loadingHosts(view: BotFleetView): ReadonlySet<EnvironmentId> {
  return new Set(view.hosts.filter((host) => host.loading).map((host) => host.environmentId));
}

/** A host has not listed its Bots yet, so no Bots, or a missing Bot, is not settled. */
export function botCatalogsPending(view: Pick<BotFleetView, "hosts">): boolean {
  return view.hosts.some((host) => host.loading && host.reach === "unseen");
}

/**
 * A host still owes run counts for this window, so a zero or a gap would be premature. For one Bot,
 * only its own hosts and hosts that have not listed their Bots yet count.
 */
export function botRunsPending(
  view: Pick<BotFleetView, "hosts">,
  bot?: Pick<LogicalBotHealth, "installations">,
): boolean {
  const hosts = bot && new Set(bot.installations.map((entry) => entry.environmentId));
  return view.hosts.some(
    (host) =>
      host.loading &&
      (hosts === undefined || host.reach === "unseen" || hosts.has(host.environmentId)),
  );
}

export function botDisplayStatus(
  bot: Pick<LogicalBotHealth, "state" | "paused" | "issues">,
  loading: ReadonlySet<EnvironmentId>,
): BotDisplayStatus {
  if (bot.state === "blocked" || bot.state === "degraded") return bot.state;
  if (bot.paused) return "paused";
  if (
    bot.state === "unknown" &&
    bot.issues.every((issue) => issue.state !== "unknown" || loading.has(issue.environmentId))
  )
    return "loading";
  return bot.state;
}

/** The name a logical Bot shows: its first installation on a live host, else its first. */
export function botDisplayName(bot: LogicalBotHealth, view: Pick<BotFleetView, "hosts">): string {
  const live = new Set(
    view.hosts.filter((host) => host.reach === "live").map((host) => host.environmentId),
  );
  return (
    bot.installations.find((entry) => live.has(entry.environmentId))?.bot.name ??
    bot.installations[0]?.bot.name ??
    ""
  );
}

export function botStatusCounts(view: BotFleetView): Record<BotDisplayStatus, number> {
  const loading = loadingHosts(view);
  const counts: Record<BotDisplayStatus, number> = {
    healthy: 0,
    degraded: 0,
    blocked: 0,
    unknown: 0,
    paused: 0,
    loading: 0,
  };
  for (const bot of view.bots) counts[botDisplayStatus(bot, loading)]++;
  return counts;
}

const SEVERITY: Record<BotHealthIssue["state"], number> = { unknown: 1, degraded: 2, blocked: 3 };

/** The issue a row explains first: the most severe, skipping waits on a host still loading. */
export function primaryIssue(
  bot: Pick<LogicalBotHealth, "issues">,
  loading: ReadonlySet<EnvironmentId>,
): BotHealthIssue | null {
  let best: BotHealthIssue | null = null;
  for (const issue of bot.issues) {
    if (issue.state === "unknown" && loading.has(issue.environmentId)) continue;
    if (best === null || SEVERITY[issue.state] > SEVERITY[best.state]) best = issue;
  }
  return best;
}

/** Bots with a confirmed problem, blocked first; each logical Bot once. */
export function botsNeedingAttention(view: BotFleetView): readonly LogicalBotHealth[] {
  const loading = loadingHosts(view);
  const rank = (bot: LogicalBotHealth) => {
    if (bot.runs.awaitingInput > 0) return 0;
    const status = botDisplayStatus(bot, loading);
    return status === "blocked" ? 1 : status === "degraded" ? 2 : -1;
  };
  return view.bots.filter((bot) => rank(bot) >= 0).sort((left, right) => rank(left) - rank(right));
}

export type HostLabel = (environmentId: EnvironmentId) => string;

/** One actionable sentence for an issue, naming the host it is on. */
export function botIssueSummary(
  issue: BotHealthIssue,
  hostLabel: HostLabel,
  resolve: MessageResolver,
): string {
  const host = hostLabel(issue.environmentId);
  switch (issue.cause) {
    case "policy_blocked":
      return issue.detail
        ? resolve(msg`Blocked by policy on ${{ host }}: ${{ detail: issue.detail }}`)
        : resolve(msg`Blocked by policy on ${{ host }}`);
    case "dispatch_failed":
      return resolve(msg`A trigger could not start a run on ${{ host }}`);
    case "run_failed":
      return issue.outdated
        ? resolve(msg`Last run failed on ${{ host }}, before the latest edit`)
        : resolve(msg`Last run failed on ${{ host }}`);
    case "host_offline":
      return resolve(msg`${{ host }} is offline`);
    case "host_stale":
      return resolve(msg`${{ host }} is disconnected · showing its last known state`);
    case "host_denied":
      return resolve(msg`You do not have access to Bots on ${{ host }}`);
    case "host_unseen":
      return resolve(msg`${{ host }} has not reported its Bots`);
    case "data_unreported":
      return issue.detail === "unsupported"
        ? resolve(msg`Update ${{ host }} to see this Bot's runs`)
        : issue.detail === "truncated"
          ? resolve(msg`${{ host }} reported only part of its Bots`)
          : resolve(msg`${{ host }} has not reported this Bot's runs`);
  }
}

/** Why Fleet counts may be incomplete, as sentences a user can act on. Pending hosts are skipped. */
export function botFleetCoverageNotes(
  view: BotFleetView,
  hostLabel: HostLabel,
  resolve: MessageResolver,
): readonly string[] {
  const notes: string[] = [];
  const named = (hosts: readonly BotFleetHost[]) =>
    hosts.map((host) => hostLabel(host.environmentId)).join(", ");
  const settled = view.hosts.filter((host) => !host.loading);
  const outdated = settled.filter((host) => host.reach === "live" && host.fleetVersion === null);
  const stale = settled.filter((host) => host.reach === "stale" || host.reach === "offline");
  const denied = settled.filter((host) => host.reach === "denied");
  const unseen = settled.filter((host) => host.reach === "unseen");
  if (outdated.length > 0)
    notes.push(resolve(msg`Update ${{ hosts: named(outdated) }} to include its runs.`));
  if (stale.length > 0)
    notes.push(
      resolve(msg`${{ hosts: named(stale) }} is not connected · its Bots show without runs.`),
    );
  if (denied.length > 0)
    notes.push(resolve(msg`You do not have access to Bots on ${{ hosts: named(denied) }}.`));
  if (unseen.length > 0)
    notes.push(resolve(msg`${{ hosts: named(unseen) }} could not list its Bots.`));
  const gaps = new Set(view.totals.runs.gaps);
  if (gaps.has("truncated"))
    notes.push(resolve(msg("A host has more Bots than one read carries; counts are partial.")));
  if (gaps.has("unavailable") && !view.hosts.some((host) => host.loading))
    notes.push(resolve(msg("A host could not report runs for this window.")));
  if (gaps.has("retention"))
    notes.push(resolve(msg("This window reaches past the runs a host keeps.")));
  if (gaps.has("pending_records"))
    notes.push(resolve(msg("Some finished runs are not recorded yet.")));
  if (gaps.has("misaligned"))
    notes.push(
      resolve(msg("A host uses another time zone; its runs are counted but not charted.")),
    );
  return notes;
}

export interface BotFleetChartBucket {
  readonly index: number;
  readonly start: string;
  readonly completed: number;
  /** Failed, timed out and never started. */
  readonly problems: number;
  /** Interrupted and cancelled. */
  readonly stopped: number;
  readonly total: number;
}

type RunBuckets = Pick<BotFleetView["totals"]["runs"], "buckets">;

/** Dense chart buckets on the Fleet timeline; empty when no host answered a Fleet read. */
export function botFleetChartBuckets(
  timeline: BotFleetView["timeline"],
  runs: RunBuckets,
): readonly BotFleetChartBucket[] {
  if (timeline === null) return [];
  const byIndex = new Map(runs.buckets.map((bucket) => [bucket.index, bucket]));
  return timeline.bucketStarts.map((start, index) => {
    const bucket = byIndex.get(index);
    const completed = bucket?.completed ?? 0;
    const problems = (bucket?.failed ?? 0) + (bucket?.timedOut ?? 0) + (bucket?.neverStarted ?? 0);
    const stopped = (bucket?.interrupted ?? 0) + (bucket?.cancelled ?? 0);
    return { index, start, completed, problems, stopped, total: completed + problems + stopped };
  });
}

/** A round axis maximum, a multiple of four steps, so gridlines land on whole runs. */
export function botFleetChartScale(buckets: readonly BotFleetChartBucket[]): number {
  const peak = Math.max(0, ...buckets.map((bucket) => bucket.total));
  const step = [1, 2, 3, 5, 10, 15, 20, 25, 50, 100, 250, 500, 1000].find(
    (value) => value * 4 >= peak,
  );
  return (step ?? Math.ceil(peak / 4)) * 4;
}

/** Which bucket starts get an axis label, so a phone width never crowds them. */
export function botFleetChartLabelIndices(count: number): ReadonlySet<number> {
  if (count <= 7) return new Set(Array.from({ length: count }, (_, index) => index));
  const step = Math.ceil(count / 5);
  const indices = new Set<number>();
  for (let index = 0; index < count; index += step) indices.add(index);
  indices.add(count - 1);
  return indices;
}

export function formatBotFleetBucket(
  start: string,
  window: BotFleetWindow,
  timeZone: string,
  locale: string,
): string {
  const date = new Date(start);
  const options: Intl.DateTimeFormatOptions =
    window === "24h"
      ? { hour: "numeric" }
      : window === "7d"
        ? { weekday: "short" }
        : { month: "short", day: "numeric" };
  try {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(date);
  } catch {
    return new Intl.DateTimeFormat(locale, options).format(date);
  }
}

export interface BotScheduleEntry {
  readonly logicalBotId: string;
  readonly environmentId: EnvironmentId;
  readonly kind: "awaiting" | "running" | "next";
  /** The next run time; null while a run is in progress. */
  readonly at: string | null;
  readonly task: ScheduledTask | null;
}

/** Bots running now, then each Bot's next scheduled run, from live catalogs only. */
export function botFleetSchedule(
  view: BotFleetView,
  catalogs: ReadonlyMap<EnvironmentId, ScheduledTaskListResult>,
): readonly BotScheduleEntry[] {
  const running: BotScheduleEntry[] = [];
  const next: BotScheduleEntry[] = [];
  const live = new Set(
    view.hosts.filter((host) => host.reach === "live").map((host) => host.environmentId),
  );
  for (const bot of view.bots) {
    const active =
      bot.installations.find((entry) => entry.runs.awaitingInput > 0) ??
      bot.installations.find((entry) => entry.runs.active > 0);
    if (active !== undefined) {
      running.push({
        logicalBotId: bot.logicalBotId,
        environmentId: active.environmentId,
        kind: active.runs.awaitingInput > 0 ? "awaiting" : "running",
        at: null,
        task: null,
      });
      continue;
    }
    let soonest: BotScheduleEntry | null = null;
    for (const installation of bot.installations) {
      if (installation.paused || !live.has(installation.environmentId)) continue;
      for (const task of catalogs.get(installation.environmentId)?.tasks ?? []) {
        if (task.botId !== installation.botId || !task.enabled || task.nextRunAt === null) continue;
        if (soonest === null || Date.parse(task.nextRunAt) < Date.parse(soonest.at!))
          soonest = {
            logicalBotId: bot.logicalBotId,
            environmentId: installation.environmentId,
            kind: "next",
            at: task.nextRunAt,
            task,
          };
      }
    }
    if (soonest !== null) next.push(soonest);
  }
  next.sort((left, right) => Date.parse(left.at!) - Date.parse(right.at!));
  return [...running, ...next];
}

export const botRunOutcomeLabels: Record<BotFleetRunOutcome, string | Msg> = {
  completed: msg({ context: "Bot run outcome" })`Completed`,
  failed: msg({ context: "Bot run outcome" })`Failed`,
  timed_out: msg({ context: "Bot run outcome" })`Timed out`,
  interrupted: msg({ context: "Bot run outcome" })`Interrupted`,
  cancelled: msg({ context: "Bot run outcome" })`Cancelled`,
  rolled_back: msg({ context: "Bot run outcome" })`Rolled back`,
  never_started: msg({ context: "Bot run outcome" })`Never started`,
};

export function isProblemOutcome(outcome: BotFleetRunOutcome): boolean {
  return outcome === "failed" || outcome === "timed_out" || outcome === "never_started";
}

/** Each Bot's latest recorded run, newest first, from the Fleet read: no per-Bot history reads. */
export function botFleetRecentResults(view: BotFleetView) {
  return view.bots
    .flatMap((bot) =>
      bot.evidence.latest === null ? [] : [{ bot, evidence: bot.evidence.latest }],
    )
    .sort(
      (left, right) => Date.parse(right.evidence.occurredAt) - Date.parse(left.evidence.occurredAt),
    );
}

export interface BotManageFilters {
  readonly query: string;
  readonly status: BotDisplayStatus | null;
  readonly environmentId: EnvironmentId | null;
}

/** Manage's rows: one per Bot, same-name Bots on different hosts included, filtered by explicit choices only, sorted by name. */
export function botManageRows(
  view: BotFleetView,
  filters: BotManageFilters,
  hostLabel: HostLabel,
  locale: string,
): readonly LogicalBotHealth[] {
  const loading = loadingHosts(view);
  const query = filters.query.trim().toLocaleLowerCase(locale);
  return groupManagedBots(view.bots)
    .filter((bot) => filters.status === null || botDisplayStatus(bot, loading) === filters.status)
    .filter(
      (bot) =>
        filters.environmentId === null ||
        bot.installations.some((entry) => entry.environmentId === filters.environmentId),
    )
    .filter(
      (bot) =>
        query.length === 0 ||
        bot.installations.some(
          (entry) =>
            entry.bot.name.toLocaleLowerCase(locale).includes(query) ||
            hostLabel(entry.environmentId).toLocaleLowerCase(locale).includes(query),
        ),
    )
    .sort((left, right) =>
      botDisplayName(left, view).localeCompare(botDisplayName(right, view), locale),
    );
}

/** The share of decided runs that completed, as a whole percent; null when counts are partial. */
export function botCompletionPercent(runs: LogicalBotHealth["runs"]): number | null {
  return runs.completionRate === null ? null : Math.round(runs.completionRate * 1000) / 10;
}

/**
 * Below this row width (the row's own, not the display's: a split pane on a Fold is ~340dp) the
 * name, summary and an inline action button cannot share one line, so rows stack instead.
 */
const FLEET_ROW_INLINE_MIN_WIDTH = 420;

/** Whether a Fleet row lays out narrow; unmeasured rows stay inline until their first layout. */
export function botFleetRowNarrow(width: number | null): boolean {
  return width !== null && width < FLEET_ROW_INLINE_MIN_WIDTH;
}
