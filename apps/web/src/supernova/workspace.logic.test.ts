import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { describe, expect, it } from "vite-plus/test";

import { countThreadFilters, filterSidebarPartition } from "./workspace.logic";

type Thread = Pick<
  EnvironmentThreadShell,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "remoteWorking"
> & { readonly id: string };

const idle: Omit<Thread, "id"> = {
  hasActionableProposedPlan: false,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingSubagentRequest: null,
  interactionMode: "default",
  latestRun: null,
  runtime: null,
  remoteWorking: false,
};
const approval: Thread = { ...idle, id: "approval", hasPendingApprovals: true };
const question: Thread = { ...idle, id: "question", hasPendingUserInput: true };
const running: Thread = { ...idle, id: "running", remoteWorking: true };
const done: Thread = { ...idle, id: "done" };

describe("countThreadFilters", () => {
  it("counts every open thread, tagged threads, and running threads", () => {
    expect(countThreadFilters([approval, running, done], 2)).toEqual({
      all: 3,
      tags: 2,
      running: 1,
      favorites: 0,
    });
  });
});

describe("filterSidebarPartition", () => {
  const partition = {
    pinnedThreads: [approval],
    activeThreads: [done],
    workingThreads: [running],
    snoozedThreads: [question],
    settledThreads: [done],
    visibleThreads: [approval, done, running, question, done],
    extra: "kept",
  };

  it("keeps the partition whole for All", () => {
    expect(filterSidebarPartition(partition, "all")).toEqual(partition);
  });

  it("empties status sections for Tags so only tag sections render", () => {
    expect(filterSidebarPartition(partition, "tags")).toEqual({
      pinnedThreads: [],
      activeThreads: [],
      workingThreads: [],
      snoozedThreads: [],
      settledThreads: [],
      visibleThreads: [],
      extra: "kept",
    });
  });

  it("preserves running rows across pinned, active and working sections", () => {
    const result = filterSidebarPartition(
      { ...partition, pinnedThreads: [running], activeThreads: [running, done] },
      "running",
    );
    expect(result.visibleThreads).toEqual([
      ...result.pinnedThreads,
      ...result.activeThreads,
      ...result.workingThreads,
    ]);
    expect(result.visibleThreads).toHaveLength(3);
  });
  it("keeps only running threads for Running", () => {
    expect(filterSidebarPartition(partition, "running")).toEqual({
      pinnedThreads: [],
      activeThreads: [],
      workingThreads: [running],
      snoozedThreads: [],
      settledThreads: [],
      visibleThreads: [running],
      extra: "kept",
    });
  });
});
