import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  BotFleetBot,
  BotFleetBucket,
  BotFleetCounts,
  BotFleetCoverageGap,
  BotFleetResult,
  BotFleetRunEvidence,
  BotFleetWaitingRun,
  BotFleetWindow,
} from "@t3tools/contracts/botFleet";
import type { ScheduledTask, UltraBot, UltraBotFieldLink } from "@t3tools/contracts/scheduledTask";

import { installationKey, type BotInstallation, type LogicalBot } from "./botIdentity.ts";

export type BotHealthState = "unknown" | "blocked" | "degraded" | "healthy";

type Visibility = "host_unseen" | "host_stale" | "host_denied" | "host_offline" | "data_unreported";
/**
 * `data_unreported`: a live host has not reported this Bot's triggers or runs, so a problem may be
 * hidden. `dispatch_failed`: a trigger could not start its run. `run_failed`: a started run did not
 * finish its task.
 */
export type BotHealthCause = Visibility | "policy_blocked" | "dispatch_failed" | "run_failed";

/**
 * How this client sees a host. `live` is current; `stale` is last-known data; `unseen` has none;
 * `offline` is known unable to run (a connection this client lost is `stale`, not `offline`);
 * `denied` refused this client.
 */
export type BotHostReach = "live" | "stale" | "unseen" | "offline" | "denied";

export interface BotHostObservation {
  readonly reach: BotHostReach;
  /** The host's Fleet read, or why there is none: it predates the read, or gave no usable answer. */
  readonly fleet: BotFleetResult | "unsupported" | "unavailable";
}

export interface BotHealthInstallation extends BotInstallation {
  /** This Bot's triggers on its host; undefined when the host has not reported them. */
  readonly triggers: readonly ScheduledTask[] | undefined;
  /** From the host's Bot identity; empty on hosts before field links. */
  readonly fieldLinks: readonly UltraBotFieldLink[];
}

/**
 * Why counts may miss executions. The host's own gaps, plus: `host_hidden` (not live),
 * `unsupported` (predates the Fleet read), `unavailable` (no usable answer), `unreported` (the
 * read predates this Bot), `misaligned` (buckets on another timeline), `other` (a gap this client
 * cannot name).
 */
export type BotCoverageGap =
  | BotFleetCoverageGap
  | "host_hidden"
  | "unsupported"
  | "unavailable"
  | "unreported"
  | "misaligned"
  | "other";

export interface BotRunStats extends BotFleetCounts {
  /** Executions: every count but refusals and dispatch failures. */
  readonly total: number;
  readonly active: number;
  readonly queued: number;
  /** Active runs held by a pending approval or question. */
  readonly awaitingInput: number;
  /** Sparse; `index` points into the Fleet timeline's `bucketStarts`. */
  readonly buckets: readonly BotFleetBucket[];
  /** Sorted; empty exactly when `complete`. */
  readonly gaps: readonly BotCoverageGap[];
  readonly complete: boolean;
  /** completed / (completed + failed + timedOut); null when incomplete or none of those happened. */
  readonly completionRate: number | null;
}

type EvidenceSlots = Pick<
  BotFleetBot,
  "latest" | "lastCompleted" | "lastProblem" | "lastDispatchProblem"
>;
export type BotEvidence = EvidenceSlots;
/** The newest of each slot across a logical Bot's live installations. */
export type LocatedBotEvidence = {
  readonly [K in keyof EvidenceSlots]:
    | (NonNullable<EvidenceSlots[K]> & { readonly environmentId: EnvironmentId })
    | null;
};

export interface BotHealthIssue {
  readonly environmentId: EnvironmentId;
  readonly cause: BotHealthCause;
  /** A lost host is `degraded` while another eligible host still serves the job. */
  readonly state: Exclude<BotHealthState, "healthy">;
  readonly taskId: string | null;
  readonly detail: string | null;
  /** A run problem recorded under an older configuration than the host now holds. */
  readonly outdated: boolean;
}

export interface BotInstallationHealth {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly bot: UltraBot;
  /** The revision a configuration patch expects; null on hosts without Bot identities. */
  readonly revision: number | null;
  readonly fieldLinks: readonly UltraBotFieldLink[];
  readonly state: BotHealthState;
  readonly paused: boolean;
  readonly issues: readonly BotHealthIssue[];
  readonly runs: BotRunStats;
  /**
   * The runs `runs.awaitingInput` counts, named by the host. Null when the host does not name them
   * (older hosts) or names fewer than it counts, so a client never guesses which run waits.
   */
  readonly waitingRuns: readonly BotFleetWaitingRun[] | null;
  /** Null unless the host is live and its Fleet read reports this Bot. */
  readonly evidence: BotEvidence | null;
  /** The Fleet read saw another revision than the live catalog; a fresh read is due. */
  readonly staleRead: boolean;
}

export interface LogicalBotHealth {
  readonly logicalBotId: string;
  readonly state: BotHealthState;
  /** Every installation is disabled. Paused is reported beside health, never as a health state. */
  readonly paused: boolean;
  readonly installations: readonly BotInstallationHealth[];
  readonly issues: readonly BotHealthIssue[];
  readonly runs: BotRunStats;
  readonly evidence: LocatedBotEvidence;
}

export type BotFleetTimeline = Pick<
  BotFleetResult,
  "window" | "timeZone" | "windowStart" | "windowEnd" | "bucketStarts"
>;

export interface BotFleetTotals {
  readonly bots: number;
  readonly installations: number;
  /** Every observed host, including hosts with no installations. */
  readonly hosts: number;
  /**
   * Every host's catalog is live: false when any is missing, stale, denied or offline. Says nothing
   * about run evidence, which `runs.complete` covers.
   */
  readonly complete: boolean;
  readonly states: Readonly<Record<BotHealthState, number>>;
  readonly paused: number;
  readonly runs: BotRunStats;
  readonly affectedHosts: readonly EnvironmentId[];
}

export interface BotFleetHealth {
  readonly bots: readonly LogicalBotHealth[];
  readonly totals: BotFleetTotals;
  /** The timeline bucket indices refer to; null when no live host answered a Fleet read. */
  readonly timeline: BotFleetTimeline | null;
}

const SEVERITY: Record<BotHealthState, number> = {
  healthy: 0,
  unknown: 1,
  degraded: 2,
  blocked: 3,
};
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
/** Interrupted runs were stopped, not failed; they neither raise nor clear a problem. */
const FAILED_OUTCOMES: ReadonlySet<string> = new Set(["failed", "timed_out", "never_started"]);

const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const worst = (states: readonly BotHealthState[]) =>
  states.reduce<BotHealthState>((a, b) => (SEVERITY[b] > SEVERITY[a] ? b : a), "healthy");
const timeOf = (iso: string | null) => (iso === null ? Number.NEGATIVE_INFINITY : Date.parse(iso));
const newer = <T extends { readonly occurredAt: string }>(a: T | null, b: T | null) =>
  a === null || (b !== null && timeOf(b.occurredAt) > timeOf(a.occurredAt)) ? b : a;

function visibilityOf(host: BotHostObservation | undefined): Visibility | null {
  switch (host?.reach) {
    case undefined:
    case "unseen":
      return "host_unseen";
    case "denied":
      return "host_denied";
    case "offline":
      return "host_offline";
    case "stale":
      return "host_stale";
    case "live":
      return null;
  }
}

interface HostCounts {
  /** The usable read, when the host is live and answered one for the requested window. */
  readonly read: BotFleetResult | null;
  /** Applies to every installation on the host. */
  readonly gaps: readonly BotCoverageGap[];
  /** Applies to the host as a whole. */
  readonly fleetGaps: readonly BotCoverageGap[];
  readonly aligned: boolean;
  readonly rows: ReadonlyMap<string, BotFleetBot>;
}

function hostCounts(
  host: BotHostObservation | undefined,
  timeline: BotFleetTimeline | null,
  window: BotFleetWindow,
  timeZone: string | undefined,
): HostCounts {
  const none = (gap: BotCoverageGap): HostCounts => ({
    read: null,
    gaps: [gap],
    fleetGaps: [gap],
    aligned: false,
    rows: new Map(),
  });
  if (host === undefined || visibilityOf(host) !== null) return none("host_hidden");
  if (host.fleet === "unsupported" || host.fleet === "unavailable") return none(host.fleet);
  const read = host.fleet;
  if (read.window !== window) return none("unavailable");
  const aligned =
    timeline !== null &&
    read.bucketStarts.length === timeline.bucketStarts.length &&
    (window === "24h" || read.timeZone === (timeZone ?? timeline.timeZone));
  const gaps: BotCoverageGap[] = read.coverage.gaps.filter((gap) => gap !== "truncated");
  if (!read.coverage.complete && read.coverage.gaps.length === 0) gaps.push("other");
  if (!aligned) gaps.push("misaligned");
  return {
    read,
    gaps,
    fleetGaps: read.coverage.truncatedBots > 0 ? [...gaps, "truncated"] : gaps,
    aligned,
    rows: new Map(read.bots.map((row) => [row.botId, row])),
  };
}

/** Day buckets line up only in the zone asked for; hourly buckets line up by position. */
function pickTimeline(
  hosts: ReadonlyMap<EnvironmentId, BotHostObservation>,
  window: BotFleetWindow,
  timeZone: string | undefined,
): BotFleetTimeline | null {
  const reads = [...hosts.entries()]
    .sort(([left], [right]) => compare(left, right))
    .flatMap(([, host]) =>
      host.reach === "live" && typeof host.fleet === "object" && host.fleet.window === window
        ? [host.fleet]
        : [],
    );
  const read = reads.find((entry) => entry.timeZone === timeZone) ?? reads[0];
  if (read === undefined) return null;
  const { timeZone: zone, windowStart, windowEnd, bucketStarts } = read;
  return { window, timeZone: zone, windowStart, windowEnd, bucketStarts };
}

type MutableCounts = { -readonly [K in keyof BotFleetCounts]: number };
const emptyCounts = (): MutableCounts => ({
  completed: 0,
  failed: 0,
  timedOut: 0,
  interrupted: 0,
  cancelled: 0,
  neverStarted: 0,
  refused: 0,
  dispatchFailed: 0,
});

interface StatsPart extends BotFleetCounts {
  readonly active: number;
  readonly queued: number;
  readonly awaitingInput: number;
  readonly buckets: readonly BotFleetBucket[];
  readonly gaps: readonly BotCoverageGap[];
}

function combine(parts: readonly StatsPart[], extraGaps: readonly BotCoverageGap[] = []) {
  const totals = emptyCounts();
  const buckets = new Map<number, MutableCounts>();
  let active = 0;
  let queued = 0;
  let awaitingInput = 0;
  for (const part of parts) {
    active += part.active;
    queued += part.queued;
    awaitingInput += part.awaitingInput;
    for (const key of COUNT_KEYS) totals[key] += part[key];
    for (const bucket of part.buckets) {
      const into = buckets.get(bucket.index) ?? emptyCounts();
      for (const key of COUNT_KEYS) into[key] += bucket[key];
      buckets.set(bucket.index, into);
    }
  }
  const gaps = [...new Set([...parts.flatMap((part) => part.gaps), ...extraGaps])].sort(compare);
  const complete = gaps.length === 0;
  const decided = totals.completed + totals.failed + totals.timedOut;
  return {
    ...totals,
    total: decided + totals.neverStarted + totals.interrupted + totals.cancelled,
    active,
    queued,
    awaitingInput,
    buckets: [...buckets.entries()]
      .sort(([left], [right]) => left - right)
      .map(([index, counts]) => ({ index, ...counts })),
    gaps,
    complete,
    completionRate: complete && decided > 0 ? totals.completed / decided : null,
  } satisfies BotRunStats;
}

interface Evaluated {
  readonly installation: BotHealthInstallation;
  readonly hidden: Visibility | null;
  readonly counts: HostCounts;
  readonly row: BotFleetBot | undefined;
  /** Why this installation has no counts or evidence; empty when its host reported it. */
  readonly unreported: readonly BotCoverageGap[];
  readonly revision: number | null;
}
interface Copy {
  readonly at: Evaluated;
  readonly task: ScheduledTask;
}
interface Job {
  readonly taskId: string;
  readonly shared: boolean;
  readonly copies: Copy[];
}

/** Mirrors `ScheduledTaskService`'s cloud claim filter: only enabled copies on enabled Bots claim. */
const isRequired = (installation: BotHealthInstallation, task: ScheduledTask) =>
  installation.bot.enabled &&
  task.enabled &&
  !(task.schedule.type === "once" && task.nextRunAt === null);
const isRoaming = (installation: BotHealthInstallation) =>
  installation.bot.enabled && installation.bot.cloudMode === "any";

function evaluateLogicalBot(
  bot: LogicalBot<BotHealthInstallation>,
  hosts: ReadonlyMap<EnvironmentId, BotHostObservation>,
  countsByHost: (environmentId: EnvironmentId) => HostCounts,
): LogicalBotHealth {
  const evaluated: Evaluated[] = bot.installations.map((installation) => {
    const host = visibilityOf(hosts.get(installation.environmentId));
    const counts = countsByHost(installation.environmentId);
    const row = counts.rows.get(installation.bot.id);
    return {
      installation,
      hidden: host ?? (installation.triggers === undefined ? "data_unreported" : null),
      counts,
      row,
      unreported:
        counts.read === null
          ? counts.gaps
          : row === undefined
            ? [counts.read.coverage.truncatedBots > 0 ? "truncated" : "unreported"]
            : [],
      revision:
        bot.revisions.get(installationKey(installation.environmentId, installation.bot.id)) ?? null,
    };
  });
  // A reachable mirror whose triggers are unknown might still claim a shared job.
  const unknownMirrors = evaluated.filter(
    (at) =>
      isRoaming(at.installation) &&
      at.installation.triggers === undefined &&
      at.hidden !== "host_offline",
  );

  const jobs = new Map<string, Job>();
  const sharedJob = (at: Evaluated, taskId: string | null) => {
    const task =
      taskId === null ? undefined : at.installation.triggers?.find((entry) => entry.id === taskId);
    // Pinned and local Bots, and host-local events, run only where they live; mirrors share the rest.
    return task !== undefined && isRoaming(at.installation) && task.schedule.type !== "event";
  };
  for (const at of evaluated) {
    for (const task of at.installation.triggers ?? []) {
      if (!isRequired(at.installation, task)) continue;
      const shared = sharedJob(at, task.id);
      const key = shared ? task.id : installationKey(at.installation.environmentId, task.id);
      const job = jobs.get(key) ?? { taskId: task.id, shared, copies: [] };
      job.copies.push({ at, task });
      jobs.set(key, job);
    }
  }

  const issues: BotHealthIssue[] = [];
  const issue = (
    at: Evaluated,
    cause: BotHealthCause,
    state: BotHealthIssue["state"],
    taskId: string | null,
    detail: string | null,
    outdated = false,
  ) =>
    issues.push({
      environmentId: at.installation.environmentId,
      cause,
      state,
      taskId,
      detail,
      outdated,
    });

  for (const job of jobs.values()) {
    const lost: [Evaluated, BotHealthCause, string | null][] = [];
    let ready = 0;
    let hidden = 0;
    for (const { at, task } of job.copies) {
      if (at.hidden === "host_offline") lost.push([at, "host_offline", null]);
      else if (at.hidden !== null) hidden++;
      else if (task.blockedByPolicy !== undefined)
        lost.push([at, "policy_blocked", task.blockedByPolicy]);
      else ready++;
    }
    if (job.shared)
      hidden += unknownMirrors.filter((at) => !job.copies.some((copy) => copy.at === at)).length;
    const state = ready > 0 ? "degraded" : hidden > 0 ? "unknown" : "blocked";
    for (const [at, cause, detail] of lost) issue(at, cause, state, job.taskId, detail);

    const latest = job.copies
      .filter((copy) => copy.at.hidden === null)
      .reduce<Copy | undefined>(
        (best, copy) =>
          best === undefined || timeOf(copy.task.lastRunAt) > timeOf(best.task.lastRunAt)
            ? copy
            : best,
        undefined,
      );
    if (latest?.task.lastRunStatus === "failed")
      issue(latest.at, "dispatch_failed", "degraded", job.taskId, latest.task.lastRunError);
  }

  // Recovery is per trigger, with null for direct runs: only a newer completion of the same trigger
  // on the same host, or of the same shared job on a mirror, clears a problem. An interrupted run
  // neither raises nor clears one.
  const live = evaluated.filter((at) => at.hidden === null && at.row !== undefined);
  const completions = live.flatMap((at) =>
    [at.row!.lastCompleted, at.row!.latest, ...(at.row!.latestByTrigger ?? [])].flatMap((entry) =>
      entry?.outcome === "completed" ? [{ at, entry }] : [],
    ),
  );
  for (const at of live) {
    if (!at.installation.bot.enabled) continue;
    const row = at.row!;
    // Keep historical failures visible in evidence even when the job is no longer required.
    const current = (triggerId: string | null) =>
      triggerId === null ||
      (at.installation.triggers ?? []).some(
        (task) => task.id === triggerId && isRequired(at.installation, task),
      );
    const problems = (row.latestByTrigger ?? [row.lastProblem]).filter(
      (entry): entry is BotFleetRunEvidence =>
        entry !== null && FAILED_OUTCOMES.has(entry.outcome) && current(entry.triggerId),
    );
    for (const problem of problems) {
      const shared = sharedJob(at, problem.triggerId);
      const recovered = completions.some(
        ({ at: where, entry }) =>
          entry.triggerId === problem.triggerId &&
          timeOf(entry.occurredAt) > timeOf(problem.occurredAt) &&
          (where === at || (shared && sharedJob(where, entry.triggerId))),
      );
      if (recovered) continue;
      const outdated =
        problem.configRevision !== null &&
        at.revision !== null &&
        problem.configRevision < at.revision;
      issue(at, "run_failed", "degraded", problem.triggerId, problem.outcome, outdated);
    }
  }
  // Without run evidence a live host's problems are unknown, not cleared. Paused Bots raise none.
  for (const at of evaluated) {
    if (at.hidden === null && at.installation.bot.enabled && at.row === undefined)
      issue(at, "data_unreported", "unknown", null, at.unreported[0] ?? null);
  }

  for (const at of evaluated) {
    const cause = at.hidden;
    if (
      cause !== null &&
      !issues.some(
        (entry) => entry.environmentId === at.installation.environmentId && entry.cause === cause,
      )
    )
      issue(at, cause, "unknown", null, null);
  }

  issues.sort(
    (left, right) =>
      compare(left.environmentId, right.environmentId) ||
      SEVERITY[right.state] - SEVERITY[left.state] ||
      compare(left.cause, right.cause) ||
      compare(left.taskId ?? "", right.taskId ?? ""),
  );

  const parts = new Map<Evaluated, StatsPart>();
  const installations = evaluated.map((at) => {
    const { installation, counts, row, revision } = at;
    const own = issues.filter((entry) => entry.environmentId === installation.environmentId);
    const reported = row !== undefined;
    const part: StatsPart = reported
      ? {
          ...row.totals,
          active: row.active,
          queued: row.queued,
          awaitingInput: Math.min(row.awaitingInput ?? 0, row.active),
          buckets: counts.aligned ? row.buckets : [],
          gaps: counts.gaps,
        }
      : {
          ...emptyCounts(),
          active: 0,
          queued: 0,
          awaitingInput: 0,
          buckets: [],
          gaps: at.unreported,
        };
    parts.set(at, part);
    return {
      environmentId: installation.environmentId,
      botId: installation.bot.id,
      bot: installation.bot,
      revision,
      fieldLinks: installation.fieldLinks,
      state: worst(own.map((entry) => entry.state)),
      paused: !installation.bot.enabled,
      issues: own,
      runs: combine([part]),
      waitingRuns:
        part.awaitingInput === 0
          ? []
          : row?.waitingRuns !== undefined && row.waitingRuns.length === part.awaitingInput
            ? row.waitingRuns
            : null,
      evidence: reported
        ? {
            latest: row.latest,
            lastCompleted: row.lastCompleted,
            lastProblem: row.lastProblem,
            lastDispatchProblem: row.lastDispatchProblem,
          }
        : null,
      staleRead: reported && revision !== null && row.revision !== revision,
    } satisfies BotInstallationHealth;
  });

  const evidence: { -readonly [K in keyof LocatedBotEvidence]: LocatedBotEvidence[K] } = {
    latest: null,
    lastCompleted: null,
    lastProblem: null,
    lastDispatchProblem: null,
  };
  for (const entry of installations) {
    if (entry.evidence === null) continue;
    const { environmentId } = entry;
    const at = <T extends object>(value: T | null) =>
      value === null ? null : { ...value, environmentId };
    evidence.latest = newer(evidence.latest, at(entry.evidence.latest));
    evidence.lastCompleted = newer(evidence.lastCompleted, at(entry.evidence.lastCompleted));
    evidence.lastProblem = newer(evidence.lastProblem, at(entry.evidence.lastProblem));
    evidence.lastDispatchProblem = newer(
      evidence.lastDispatchProblem,
      at(entry.evidence.lastDispatchProblem),
    );
  }

  return {
    logicalBotId: bot.logicalBotId,
    state: worst(issues.map((entry) => entry.state)),
    paused: installations.every((entry) => entry.paused),
    installations,
    issues,
    runs: combine([...parts.values()]),
    evidence,
  };
}

/**
 * Several logical Bots read as one, for a view that shows them together. Each installation keeps
 * its own Bot id, revision and links; only the summary is combined.
 */
export function mergeBotHealth(
  logicalBotId: string,
  bots: readonly LogicalBotHealth[],
): LogicalBotHealth {
  return {
    logicalBotId,
    state: worst(bots.map((bot) => bot.state)),
    paused: bots.every((bot) => bot.paused),
    installations: bots
      .flatMap((bot) => bot.installations)
      .sort((left, right) => compare(left.environmentId, right.environmentId)),
    issues: bots.flatMap((bot) => bot.issues),
    runs: combine(bots.map((bot) => bot.runs)),
    evidence: bots
      .map((bot) => bot.evidence)
      .reduce((best, next) => ({
        latest: newer(best.latest, next.latest),
        lastCompleted: newer(best.lastCompleted, next.lastCompleted),
        lastProblem: newer(best.lastProblem, next.lastProblem),
        lastDispatchProblem: newer(best.lastDispatchProblem, next.lastDispatchProblem),
      })),
  };
}

/**
 * Health per installation, per logical Bot, and for the Fleet, from each host's catalog and
 * Fleet read. Hidden hosts and missing run evidence are unknown, never failures or healthy; a job
 * is blocked only when every eligible host is known to be unable to run it. Counts come only from live hosts, and every reason they
 * may miss executions is named in `gaps`.
 */
export function evaluateBotFleetHealth(
  bots: readonly LogicalBot<BotHealthInstallation>[],
  hosts: ReadonlyMap<EnvironmentId, BotHostObservation>,
  options: { readonly window: BotFleetWindow; readonly timeZone?: string | undefined },
): BotFleetHealth {
  const timeline = pickTimeline(hosts, options.window, options.timeZone);
  const countsCache = new Map<EnvironmentId, HostCounts>();
  const countsByHost = (environmentId: EnvironmentId) => {
    let counts = countsCache.get(environmentId);
    if (counts === undefined) {
      counts = hostCounts(hosts.get(environmentId), timeline, options.window, options.timeZone);
      countsCache.set(environmentId, counts);
    }
    return counts;
  };
  const health = bots.map((bot) => evaluateLogicalBot(bot, hosts, countsByHost));
  const states: Record<BotHealthState, number> = {
    unknown: 0,
    blocked: 0,
    degraded: 0,
    healthy: 0,
  };
  for (const bot of health) states[bot.state]++;
  const installations = health.flatMap((bot) => bot.installations);
  const hostIds = [
    ...new Set([...hosts.keys(), ...installations.map((entry) => entry.environmentId)]),
  ];
  const runs = combine(
    health.map((bot) => bot.runs),
    hostIds.flatMap((id) => countsByHost(id).fleetGaps),
  );
  return {
    bots: health,
    totals: {
      bots: health.length,
      installations: installations.length,
      hosts: hostIds.length,
      complete: hostIds.every((id) => visibilityOf(hosts.get(id)) === null),
      states,
      paused: health.filter((bot) => bot.paused).length,
      runs,
      affectedHosts: [
        ...new Set(health.flatMap((bot) => bot.issues.map((entry) => entry.environmentId))),
      ].sort(compare),
    },
    timeline,
  };
}
