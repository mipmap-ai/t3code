import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Schema from "effect/Schema";

export const WorkspaceMode = Schema.Literals(["studio", "focus"]);
export type WorkspaceMode = typeof WorkspaceMode.Type;

export const ThreadFilter = Schema.Literals(["all", "needs", "running"]);
export type ThreadFilter = typeof ThreadFilter.Type;

type FilterInput = Pick<
  EnvironmentThreadShell,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "remoteWorking"
>;

/** Waits on the owner: an approval or question, or a run that failed and has not been retried. */
export function threadNeedsYou(thread: FilterInput): boolean {
  return (
    thread.hasPendingApprovals ||
    thread.hasPendingUserInput ||
    thread.pendingSubagentRequest != null ||
    (thread.latestRun?.status === "failed" && !isThreadWorking(thread))
  );
}

function matchesThreadFilter(filter: ThreadFilter, thread: FilterInput): boolean {
  if (filter === "needs") return threadNeedsYou(thread);
  if (filter === "running") return isThreadWorking(thread);
  return true;
}

export interface ThreadFilterCounts {
  readonly all: number;
  readonly needs: number;
  readonly running: number;
}

export function countThreadFilters(threads: ReadonlyArray<FilterInput>): ThreadFilterCounts {
  let needs = 0;
  let running = 0;
  for (const thread of threads) {
    if (threadNeedsYou(thread)) needs += 1;
    if (isThreadWorking(thread)) running += 1;
  }
  return { all: threads.length, needs, running };
}

interface SidebarPartition<T> {
  readonly pinnedThreads: ReadonlyArray<T>;
  readonly activeThreads: ReadonlyArray<T>;
  readonly workingThreads: ReadonlyArray<T>;
  readonly snoozedThreads: ReadonlyArray<T>;
  readonly settledThreads: ReadonlyArray<T>;
  readonly visibleThreads: ReadonlyArray<T>;
}

/**
 * Narrows the open sections to the filter. Snoozed and settled threads are parked, so a
 * narrowed view leaves them out, as it leaves out threads that neither need you nor run.
 */
export function filterSidebarPartition<T extends FilterInput, P extends SidebarPartition<T>>(
  partition: P,
  filter: ThreadFilter,
): P {
  if (filter === "all") return partition;
  const keep = (thread: T) => matchesThreadFilter(filter, thread);
  const pinnedThreads = partition.pinnedThreads.filter(keep);
  const activeThreads = partition.activeThreads.filter(keep);
  const workingThreads = partition.workingThreads.filter(keep);
  return {
    ...partition,
    pinnedThreads,
    activeThreads,
    workingThreads,
    snoozedThreads: [],
    settledThreads: [],
    visibleThreads: [...pinnedThreads, ...activeThreads, ...workingThreads],
  };
}

type QueueInput = FilterInput &
  Pick<
    EnvironmentThreadShell,
    | "archivedAt"
    | "deletedAt"
    | "delegatedFrom"
    | "settledOverride"
    | "snoozedUntil"
    | "updatedAt"
    | "latestUserMessageAt"
  >;

/**
 * The open thread after `currentKey` that needs you, latest first and wrapping around; null when no
 * other thread does. Archived, settled, snoozed and delegated threads are not in the queue.
 */
export function nextThreadNeedingYou<T extends QueueInput>(
  threads: ReadonlyArray<T>,
  currentKey: string | null,
  keyOf: (thread: T) => string,
  nowIso: string,
): T | null {
  const queue = threads
    .filter(
      (thread) =>
        thread.archivedAt === null &&
        thread.deletedAt === null &&
        thread.delegatedFrom === null &&
        thread.settledOverride !== "settled" &&
        (thread.snoozedUntil === null || thread.snoozedUntil <= nowIso) &&
        threadNeedsYou(thread),
    )
    .toSorted((left, right) =>
      (right.latestUserMessageAt ?? right.updatedAt).localeCompare(
        left.latestUserMessageAt ?? left.updatedAt,
      ),
    );
  const index = queue.findIndex((thread) => keyOf(thread) === currentKey);
  if (index < 0 || queue.length < 2) return null;
  return queue[(index + 1) % queue.length] ?? null;
}
