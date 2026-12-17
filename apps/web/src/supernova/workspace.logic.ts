import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Schema from "effect/Schema";

export const WorkspaceMode = Schema.Literals(["studio", "focus"]);
export type WorkspaceMode = typeof WorkspaceMode.Type;

export const ThreadFilter = Schema.Literals(["all", "tags", "running", "favorites"]);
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

export interface ThreadFilterCounts {
  readonly all: number;
  readonly tags: number;
  readonly running: number;
  readonly favorites: number;
}

export function countThreadFilters(
  threads: ReadonlyArray<FilterInput>,
  taggedCount = 0,
  favorites = 0,
): ThreadFilterCounts {
  let running = 0;
  for (const thread of threads) {
    if (isThreadWorking(thread)) running += 1;
  }
  return { all: threads.length, tags: taggedCount, running, favorites };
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
 * Narrows the sidebar status sections to the chosen filter.
 * - "all": leaves every section whole.
 * - "running": keeps only running threads (and drops snoozed/settled).
 * - "tags" and "favorites": each renders its own rows outside the status sections.
 */
export function filterSidebarPartition<T extends FilterInput, P extends SidebarPartition<T>>(
  partition: P,
  filter: ThreadFilter,
): P {
  if (filter === "all") return partition;
  if (filter === "tags" || filter === "favorites") {
    return {
      ...partition,
      pinnedThreads: [],
      activeThreads: [],
      workingThreads: [],
      snoozedThreads: [],
      settledThreads: [],
      visibleThreads: [],
    };
  }
  const keep = (thread: T) => isThreadWorking(thread);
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
