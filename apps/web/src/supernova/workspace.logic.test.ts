import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { MessageId, RunId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  countThreadFilters,
  filterSidebarPartition,
  nextThreadNeedingYou,
  threadNeedsYou,
} from "./workspace.logic";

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
const failed: Thread = {
  ...idle,
  id: "failed",
  latestRun: {
    runId: RunId.make("run-1"),
    status: "failed",
    requestedAt: null,
    startedAt: null,
    completedAt: null,
    assistantMessageId: MessageId.make("message-1"),
  },
};
const running: Thread = { ...idle, id: "running", remoteWorking: true };
const done: Thread = { ...idle, id: "done" };

describe("threadNeedsYou", () => {
  it("counts approvals, questions and failed runs, not running or finished threads", () => {
    expect([approval, question, failed, running, done].map(threadNeedsYou)).toEqual([
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe("countThreadFilters", () => {
  it("counts every open thread, those needing you, and those running", () => {
    expect(countThreadFilters([approval, failed, running, done])).toEqual({
      all: 4,
      needs: 2,
      running: 1,
    });
  });
});

describe("filterSidebarPartition", () => {
  const partition = {
    pinnedThreads: [approval],
    activeThreads: [failed, done],
    workingThreads: [running],
    snoozedThreads: [question],
    settledThreads: [done],
    visibleThreads: [approval, failed, done, running, question, done],
    extra: "kept",
  };

  it("keeps the partition whole for All", () => {
    expect(filterSidebarPartition(partition, "all")).toEqual(partition);
  });

  it("keeps only open threads that need you, and parks nothing", () => {
    expect(filterSidebarPartition(partition, "needs")).toEqual({
      pinnedThreads: [approval],
      activeThreads: [failed],
      workingThreads: [],
      snoozedThreads: [],
      settledThreads: [],
      visibleThreads: [approval, failed],
      extra: "kept",
    });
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

describe("nextThreadNeedingYou", () => {
  const open = {
    archivedAt: null,
    deletedAt: null,
    delegatedFrom: null,
    settledOverride: null,
    snoozedUntil: null,
    latestUserMessageAt: null,
  };
  const at = (thread: Thread, updatedAt: string) => ({ ...thread, ...open, updatedAt });
  const now = "2026-12-11T12:00:00.000Z";
  const keyOf = (thread: { readonly id: string }) => thread.id;
  const list = [
    at(done, "2026-12-11T11:59:00.000Z"),
    at(approval, "2026-12-11T11:58:00.000Z"),
    at(running, "2026-12-11T11:57:00.000Z"),
    at(failed, "2026-12-11T11:56:00.000Z"),
    { ...at(question, "2026-12-11T11:55:00.000Z"), snoozedUntil: "2026-12-12T00:00:00.000Z" },
    {
      ...at({ ...approval, id: "settled" }, "2026-12-11T11:54:00.000Z"),
      settledOverride: "settled" as const,
    },
  ];

  it("moves to the next open thread that needs you, latest first, wrapping around", () => {
    expect([
      nextThreadNeedingYou(list, "approval", keyOf, now)?.id,
      nextThreadNeedingYou(list, "failed", keyOf, now)?.id,
    ]).toEqual(["failed", "approval"]);
  });

  it("finds nothing for a thread that does not need you or when no other does", () => {
    expect([
      nextThreadNeedingYou(list, "done", keyOf, now),
      nextThreadNeedingYou(list.slice(0, 3), "approval", keyOf, now),
    ]).toEqual([null, null]);
  });
});
