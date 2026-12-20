import type { BotRun, EnvironmentId, ScheduledTask } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { installationKey, type BotInstallation, type LogicalBot } from "./botIdentity.ts";

export type BotHealthState = "unknown" | "blocked" | "degraded" | "healthy";

type Visibility = "host_unseen" | "host_stale" | "host_denied" | "host_offline" | "data_unreported";
/** `dispatch_failed`: a trigger could not start its run. `run_failed`: a started run did not finish its task. */
export type BotHealthCause = Visibility | "policy_blocked" | "dispatch_failed" | "run_failed";

export interface BotHostObservation {
  readonly reachability: "online" | "offline" | "denied";
  /** When this host's Bot data was last read; null when never. */
  readonly observedAt: string | null;
}

export interface BotHealthInstallation extends BotInstallation {
  /** This Bot's triggers on its host; undefined when the host has not reported them. */
  readonly triggers: readonly ScheduledTask[] | undefined;
  /** Recent runs; undefined when the host is too old to report run history. */
  readonly runs: readonly BotRun[] | undefined;
}

export interface BotHealthIssue {
  readonly environmentId: EnvironmentId;
  readonly cause: BotHealthCause;
  /** A lost host is `degraded` while another eligible host still serves the job. */
  readonly state: Exclude<BotHealthState, "healthy">;
  readonly taskId: string | null;
  readonly detail: string | null;
}

/** One logical run counted once, by its final state. Buckets need not sum to `total`. */
export interface BotRunCounts {
  readonly total: number;
  readonly active: number;
  readonly queued: number;
  readonly completed: number;
  readonly failed: number;
  readonly timedOut: number;
  readonly interrupted: number;
  readonly cancelled: number;
}

export interface BotRunStats extends BotRunCounts {
  /** False when any counted host is hidden or too old to report runs. */
  readonly complete: boolean;
  /** completed / (completed + failed + timedOut); null when incomplete or nothing finished. */
  readonly completionRate: number | null;
}

export interface BotInstallationHealth {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly state: BotHealthState;
  readonly paused: boolean;
  readonly issues: readonly BotHealthIssue[];
  readonly runs: BotRunStats;
}

export interface LogicalBotHealth {
  readonly logicalBotId: string;
  readonly state: BotHealthState;
  /** Every installation is disabled. Paused is reported beside health, never as a health state. */
  readonly paused: boolean;
  readonly installations: readonly BotInstallationHealth[];
  readonly issues: readonly BotHealthIssue[];
  readonly runs: BotRunStats;
}

export interface BotFleetTotals {
  readonly bots: number;
  readonly installations: number;
  /** Every observed host, including hosts with no installations. */
  readonly hosts: number;
  /** False when any host's Bot data is missing, stale, denied or offline. */
  readonly complete: boolean;
  readonly states: Readonly<Record<BotHealthState, number>>;
  readonly paused: number;
  readonly runs: BotRunStats;
  readonly affectedHosts: readonly EnvironmentId[];
}

export const DEFAULT_BOT_HEALTH_STALE_MS = 5 * 60_000;

const SEVERITY: Record<BotHealthState, number> = {
  healthy: 0,
  unknown: 1,
  degraded: 2,
  blocked: 3,
};
const ACTIVE_STATUSES: ReadonlySet<string> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);
const compare = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
const worst = (states: readonly BotHealthState[]) =>
  states.reduce<BotHealthState>((a, b) => (SEVERITY[b] > SEVERITY[a] ? b : a), "healthy");
const timeOf = (iso: string | null) =>
  iso === null
    ? Number.NEGATIVE_INFINITY
    : Option.match(DateTime.make(iso), {
        onNone: () => Number.NEGATIVE_INFINITY,
        onSome: DateTime.toEpochMillis,
      });

type RunBucket = Exclude<keyof BotRunCounts, "total">;
/** A completed run wins over a stale timeout flag; a timeout is never also a failure. */
function bucketOf(run: BotRun): RunBucket | null {
  if (run.status === "completed") return "completed";
  if (run.timedOut) return "timedOut";
  if (run.status === "failed") return "failed";
  if (run.status === "interrupted") return "interrupted";
  if (run.status === "cancelled") return "cancelled";
  if (run.status === "queued") return "queued";
  if (run.status !== null && ACTIVE_STATUSES.has(run.status)) return "active";
  return null;
}

function hostVisibility(
  host: BotHostObservation | undefined,
  now: number,
  staleAfterMs: number,
): Visibility | null {
  if (host === undefined) return "host_unseen";
  if (host.reachability === "denied") return "host_denied";
  if (host.reachability === "offline") return "host_offline";
  const observedAt = timeOf(host.observedAt);
  if (observedAt === Number.NEGATIVE_INFINITY) return "host_unseen";
  return now - observedAt > staleAfterMs ? "host_stale" : null;
}

function withRate(counts: BotRunCounts, complete: boolean): BotRunStats {
  const finished = counts.completed + counts.failed + counts.timedOut;
  return {
    ...counts,
    complete,
    completionRate: complete && finished > 0 ? counts.completed / finished : null,
  };
}

function countRuns(runs: readonly BotRun[]): BotRunCounts {
  const counts: Record<keyof BotRunCounts, number> = {
    total: 0,
    active: 0,
    queued: 0,
    completed: 0,
    failed: 0,
    timedOut: 0,
    interrupted: 0,
    cancelled: 0,
  };
  for (const run of new Map(runs.map((entry) => [entry.runId, entry])).values()) {
    counts.total++;
    const bucket = bucketOf(run);
    if (bucket !== null) counts[bucket]++;
  }
  return counts;
}

function sumRunStats(list: readonly BotRunStats[], complete = true): BotRunStats {
  const sum = (key: keyof BotRunCounts) => list.reduce((total, stats) => total + stats[key], 0);
  return withRate(
    {
      total: sum("total"),
      active: sum("active"),
      queued: sum("queued"),
      completed: sum("completed"),
      failed: sum("failed"),
      timedOut: sum("timedOut"),
      interrupted: sum("interrupted"),
      cancelled: sum("cancelled"),
    },
    complete && list.every((stats) => stats.complete),
  );
}

interface Evaluated {
  readonly installation: BotHealthInstallation;
  readonly hidden: Visibility | null;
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
  now: number,
  staleAfterMs: number,
): LogicalBotHealth {
  const evaluated: Evaluated[] = bot.installations.map((installation) => {
    const host = hostVisibility(hosts.get(installation.environmentId), now, staleAfterMs);
    return {
      installation,
      hidden: host ?? (installation.triggers === undefined ? "data_unreported" : null),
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
  const jobKeyOf = (at: Evaluated, task: ScheduledTask) =>
    // Pinned and local Bots, and host-local events, run only where they live; mirrors share the rest.
    isRoaming(at.installation) && task.schedule.type !== "event"
      ? task.id
      : installationKey(at.installation.environmentId, task.id);
  for (const at of evaluated) {
    for (const task of at.installation.triggers ?? []) {
      if (!isRequired(at.installation, task)) continue;
      const key = jobKeyOf(at, task);
      const job = jobs.get(key) ?? { taskId: task.id, shared: key === task.id, copies: [] };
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
  ) => issues.push({ environmentId: at.installation.environmentId, cause, state, taskId, detail });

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

  // Task outcome, apart from dispatch: the latest finished run per job decides; older failures are history.
  const outcomes = new Map<string, { at: Evaluated; run: BotRun; bucket: RunBucket }>();
  for (const at of evaluated) {
    if (at.hidden !== null || !at.installation.bot.enabled) continue;
    for (const run of at.installation.runs ?? []) {
      const bucket = bucketOf(run);
      if (bucket !== "completed" && bucket !== "failed" && bucket !== "timedOut") continue;
      const task =
        run.taskId === null
          ? undefined
          : at.installation.triggers?.find((entry) => entry.id === run.taskId);
      const key =
        task === undefined
          ? installationKey(at.installation.environmentId, run.taskId ?? "")
          : jobKeyOf(at, task);
      const best = outcomes.get(key);
      if (best === undefined || timeOf(run.requestedAt) > timeOf(best.run.requestedAt))
        outcomes.set(key, { at, run, bucket });
    }
  }
  for (const { at, run, bucket } of outcomes.values())
    if (bucket !== "completed")
      issue(
        at,
        "run_failed",
        "degraded",
        run.taskId,
        bucket === "timedOut" ? "timed_out" : "failed",
      );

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

  const installations = evaluated.map(({ installation, hidden }) => {
    const own = issues.filter((entry) => entry.environmentId === installation.environmentId);
    const runs = hidden === null ? installation.runs : undefined;
    return {
      environmentId: installation.environmentId,
      botId: installation.bot.id,
      state: worst(own.map((entry) => entry.state)),
      paused: !installation.bot.enabled,
      issues: own,
      runs: withRate(countRuns(runs ?? []), runs !== undefined),
    };
  });

  return {
    logicalBotId: bot.logicalBotId,
    state: worst(issues.map((entry) => entry.state)),
    paused: installations.every((entry) => entry.paused),
    installations,
    issues,
    runs: sumRunStats(installations.map((entry) => entry.runs)),
  };
}

/**
 * Health per installation, per logical Bot, and for the Fleet. Hidden hosts are unknown, never
 * failures; a job is blocked only when every eligible host is known to be unable to run it.
 */
export function evaluateBotFleetHealth(
  bots: readonly LogicalBot<BotHealthInstallation>[],
  hosts: ReadonlyMap<EnvironmentId, BotHostObservation>,
  options: { readonly now: number; readonly staleAfterMs?: number },
): { readonly bots: readonly LogicalBotHealth[]; readonly totals: BotFleetTotals } {
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_BOT_HEALTH_STALE_MS;
  const health = bots.map((bot) => evaluateLogicalBot(bot, hosts, options.now, staleAfterMs));
  const states: Record<BotHealthState, number> = {
    unknown: 0,
    blocked: 0,
    degraded: 0,
    healthy: 0,
  };
  for (const bot of health) states[bot.state]++;
  const installations = health.flatMap((bot) => bot.installations);
  const hostIds = new Set([...hosts.keys(), ...installations.map((entry) => entry.environmentId)]);
  const complete = [...hostIds].every(
    (id) => hostVisibility(hosts.get(id), options.now, staleAfterMs) === null,
  );
  return {
    bots: health,
    totals: {
      bots: health.length,
      installations: installations.length,
      hosts: hostIds.size,
      complete,
      states,
      paused: health.filter((bot) => bot.paused).length,
      runs: sumRunStats(
        health.map((bot) => bot.runs),
        complete,
      ),
      affectedHosts: [
        ...new Set(health.flatMap((bot) => bot.issues.map((entry) => entry.environmentId))),
      ].sort(compare),
    },
  };
}
