import type { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import type { BotRun } from "@t3tools/contracts/scheduledTask";
import { msg } from "gt-i18n";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import type { BotInstallationHealth } from "./botFleetHealth.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import type { EnvironmentThreadState } from "./state/threadState.ts";
import { sameData } from "./state/sameData.ts";

/** What a run waits on: an approval, or a question or other step only the user can take. */
export type BotRunRequest = "approval" | "input";

/** The parts of a live thread shell that say how a Bot run on that thread is doing. */
export interface BotRunShell {
  readonly latestRun: { readonly runId: string; readonly status: OrchestrationV2RunStatus } | null;
  readonly pendingRequest: BotRunRequest | null;
  readonly lastError: string | null;
}

/** One status vocabulary for Bot runs, shared by the Overview header, history and mobile. */
export type BotRunPhase =
  | "starting"
  | "running"
  | "needs_input"
  | "waiting"
  | "completed"
  | "failed"
  | "timed_out"
  | "interrupted"
  | "cancelled"
  | "rolled_back"
  | "unavailable";

export interface BotRunLiveState {
  readonly phase: BotRunPhase;
  readonly active: boolean;
  /** What a `needs_input` run waits on; null in every other phase. */
  readonly request: BotRunRequest | null;
  /** The thread's error, only when this run is the thread's latest and it failed. */
  readonly error: string | null;
}

const botRunPhaseLabels: Record<BotRunPhase, string> = {
  starting: msg("Starting"),
  running: msg("Running"),
  needs_input: msg("Waiting for approval"),
  waiting: msg("Waiting"),
  completed: msg("Completed"),
  failed: msg("Failed"),
  timed_out: msg("Timed out"),
  interrupted: msg("Interrupted"),
  cancelled: msg("Cancelled"),
  rolled_back: msg("Rolled back"),
  unavailable: msg("Unavailable"),
};

const PROBLEM_PHASES: ReadonlySet<BotRunPhase> = new Set(["failed", "timed_out", "interrupted"]);

const waitingForInputLabel = msg("Waiting for input");

/** The phase label, except a run waiting on a question never reads as an approval. */
export const botRunStatusLabel = (state: BotRunLiveState) =>
  state.request === "input" ? waitingForInputLabel : botRunPhaseLabels[state.phase];

export const isBotRunProblem = (phase: BotRunPhase) => PROBLEM_PHASES.has(phase);

function botRunShell(shell: EnvironmentThreadShell | null): BotRunShell | null {
  if (shell === null) return null;
  return {
    latestRun: shell.latestRun
      ? { runId: shell.latestRun.runId, status: shell.latestRun.status }
      : null,
    pendingRequest: shell.hasPendingApprovals
      ? "approval"
      : shell.hasPendingUserInput
        ? "input"
        : null,
    lastError: shell.runtime?.lastError ?? null,
  };
}

/**
 * A history row read once is a snapshot; the run's thread is live. When the thread's latest run
 * is this run, its status wins, so a run started from Settings never stays "Preparing".
 */
export function botRunLiveState(
  run: Pick<BotRun, "runId" | "status" | "timedOut">,
  shell: BotRunShell | null,
): BotRunLiveState {
  const own = shell?.latestRun?.runId === run.runId ? shell : null;
  const status = own?.latestRun?.status ?? run.status;
  const request = own?.pendingRequest ?? null;
  const settled = (phase: BotRunPhase, error: string | null = null): BotRunLiveState => ({
    phase,
    active: false,
    request: null,
    error,
  });
  if (run.timedOut) return settled("timed_out");
  switch (status) {
    case null:
      return settled("unavailable");
    case "preparing":
    case "queued":
    case "starting":
    case "running":
    case "waiting":
      return request
        ? { phase: "needs_input", active: true, request, error: null }
        : {
            phase: status === "running" || status === "waiting" ? status : "starting",
            active: true,
            request: null,
            error: null,
          };
    case "failed":
      return settled("failed", own?.lastError ?? null);
    default:
      return settled(status);
  }
}

export type BotActivity =
  | { readonly kind: "needs_input"; readonly environmentIds: readonly EnvironmentId[] }
  | { readonly kind: "running"; readonly environmentIds: readonly EnvironmentId[] }
  | { readonly kind: "starting"; readonly environmentIds: readonly EnvironmentId[] }
  | { readonly kind: "idle" };

const unique = (ids: readonly EnvironmentId[]) => [...new Set(ids)];

/**
 * What a Bot is doing right now: live run threads first, so the header changes the moment a run
 * starts or asks for approval, then the Fleet read's active and queued counts.
 */
export function botActivity(input: {
  readonly fleetRunning: readonly EnvironmentId[];
  /** Hosts whose Fleet read counts a run held by a pending approval or question. */
  readonly fleetAwaiting?: readonly EnvironmentId[];
  readonly live: readonly {
    readonly environmentId: EnvironmentId;
    readonly state: BotRunLiveState;
  }[];
}): BotActivity {
  const hostsWith = (phases: readonly BotRunPhase[]) =>
    unique(
      input.live
        .filter((entry) => phases.includes(entry.state.phase))
        .map((entry) => entry.environmentId),
    );
  // A live run thread is newer than the Fleet read, so it settles an approval already answered.
  const liveActive = new Set(
    input.live.filter((entry) => entry.state.active).map((entry) => entry.environmentId),
  );
  const needsInput = unique([
    ...hostsWith(["needs_input"]),
    ...(input.fleetAwaiting ?? []).filter((id) => !liveActive.has(id)),
  ]);
  if (needsInput.length > 0) return { kind: "needs_input", environmentIds: needsInput };
  const running = unique([...hostsWith(["running", "waiting"]), ...input.fleetRunning]);
  if (running.length > 0) return { kind: "running", environmentIds: running };
  const starting = hostsWith(["starting"]);
  if (starting.length > 0) return { kind: "starting", environmentIds: starting };
  return { kind: "idle" };
}

/** Whether a run that was active has since finished, so counts read before it are out of date. */
export function botRunsSettled(
  previouslyActive: ReadonlySet<string>,
  nowActive: ReadonlySet<string>,
): boolean {
  for (const key of previouslyActive) if (!nowActive.has(key)) return true;
  return false;
}

export const botRunKey = (run: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: string;
}) => JSON.stringify([run.environmentId, run.threadId, run.runId]);

export const botRunThreadsKey = (refs: readonly ScopedThreadRef[]) =>
  JSON.stringify(
    [...new Set(refs.map((ref) => JSON.stringify([ref.environmentId, ref.threadId])))].sort(),
  );

/**
 * Live shells for a Bot's run threads, keyed by `botRunThreadsKey`. Reads the quiet shell, so
 * streaming ticks leave it alone, and keeps its value until a run's status or request changes.
 */
export function createBotRunShellsAtom(threadShells: {
  readonly quietThreadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
}) {
  return Atom.family((key: string) => {
    let previous: ReadonlyMap<string, BotRunShell | null> = new Map();
    return Atom.make((get) => {
      const refs = (JSON.parse(key) as string[]).map((entry) => {
        const [environmentId, threadId] = JSON.parse(entry) as [EnvironmentId, ThreadId];
        return { environmentId, threadId };
      });
      const next = new Map(
        refs.map((ref) => [
          JSON.stringify([ref.environmentId, ref.threadId]),
          botRunShell(get(threadShells.quietThreadShellAtom(ref))),
        ]),
      );
      if (sameData(Object.fromEntries(previous), Object.fromEntries(next))) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`bot-run-shells:${key}`));
  });
}

export const botRunShellOf = (
  shells: ReadonlyMap<string, BotRunShell | null>,
  run: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
) => shells.get(JSON.stringify([run.environmentId, run.threadId])) ?? null;

/** The exact run a Bot waits on: the host, thread and message to open. */
export interface BotWaitingRunTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly request: BotRunRequest;
}

/**
 * The one run a Bot waits on, as its host named it. Null when nothing waits, more than one run
 * waits, or a host counts a waiting run it cannot name (older hosts), so a tap never opens a guess.
 */
export function botWaitingRunTarget(bot: {
  readonly installations: readonly (Pick<BotInstallationHealth, "environmentId" | "waitingRuns"> & {
    readonly runs: Pick<BotInstallationHealth["runs"], "awaitingInput">;
  })[];
}): BotWaitingRunTarget | null {
  const targets: BotWaitingRunTarget[] = [];
  for (const installation of bot.installations) {
    if (installation.runs.awaitingInput === 0) continue;
    if (installation.waitingRuns === null) return null;
    for (const run of installation.waitingRuns)
      targets.push({ environmentId: installation.environmentId, ...run });
  }
  return targets.length === 1 ? targets[0]! : null;
}

/**
 * What a waiting Bot waits on, for its label. Input only when the host names one run asking a
 * question; a bare count, several runs or an older host read as approval, as before.
 */
export const botWaitingRequest = (bot: Parameters<typeof botWaitingRunTarget>[0]): BotRunRequest =>
  botWaitingRunTarget(bot)?.request ?? "approval";

/** Threads one Bot Overview warms at most: its waiting run and its conversation. */
const BOT_THREAD_PREFETCH_LIMIT = 2;

export const botThreadPrefetchKey = (refs: readonly ScopedThreadRef[]) =>
  botRunThreadsKey(refs.slice(0, BOT_THREAD_PREFETCH_LIMIT));

const prefetched = <E>(result: AsyncResult.AsyncResult<EnvironmentThreadState, E>) =>
  !AsyncResult.isSuccess(result) ||
  result.value.status === "live" ||
  result.value.status === "deleted" ||
  Option.isSome(result.value.error);

/**
 * Opens each thread's detail stream until its snapshot is live, then lets it go: the stream's
 * resume cache keeps that snapshot, so opening the thread soon after starts from it. Mounted only
 * while a Bot Overview is open; reading a thread this way never marks it visited.
 */
export function createBotThreadPrefetchAtom<E>(threads: {
  readonly stateAtom: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentThreadState, E>>;
}) {
  return Atom.family((key: string) => {
    let settled = new Set<string>();
    return Atom.make((get): number => {
      // A fresh mount warms again; the resume cache may have expired since the last one.
      if (Option.isNone(get.self<number>())) settled = new Set();
      const entries = (JSON.parse(key) as string[]).slice(0, BOT_THREAD_PREFETCH_LIMIT);
      for (const entry of entries) {
        if (settled.has(entry)) continue;
        const [environmentId, threadId] = JSON.parse(entry) as [EnvironmentId, ThreadId];
        const state = threads.stateAtom(environmentId, threadId);
        get.mount(state);
        // Already live means another view holds it open; nothing to warm.
        if (prefetched(get.once(state))) {
          settled.add(entry);
          continue;
        }
        get.subscribe(state, (result) => {
          if (!prefetched(result) || settled.has(entry)) return;
          settled.add(entry);
          get.refreshSelf();
        });
      }
      return settled.size;
    }).pipe(Atom.withLabel(`bot-thread-prefetch:${key}`));
  });
}
