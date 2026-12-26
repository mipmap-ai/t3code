import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  botActivity,
  botRunLiveState,
  botRunShellOf,
  botRunStatusLabel,
  botRunsSettled,
  botRunThreadsKey,
  botThreadPrefetchKey,
  botWaitingRequest,
  botWaitingRunTarget,
  createBotRunShellsAtom,
  createBotThreadPrefetchAtom,
  type BotRunShell,
} from "./botRunLive.ts";
import type { EnvironmentThreadShell } from "./state/models.ts";
import {
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "./state/threadState.ts";

const mini = EnvironmentId.make("env-mini");
const air = EnvironmentId.make("env-air");
const threadId = ThreadId.make("thread-bot");
const runId = RunId.make("run-1");
const preparing = { runId, status: "preparing" as const, timedOut: false };

const shell = (overrides: Partial<BotRunShell> = {}): BotRunShell => ({
  latestRun: { runId, status: "running" },
  pendingRequest: null,
  lastError: null,
  ...overrides,
});

describe("botRunLiveState", () => {
  it("follows the live thread instead of the Preparing snapshot", () => {
    expect(botRunLiveState(preparing, null)).toEqual({
      phase: "starting",
      active: true,
      request: null,
      error: null,
    });
    expect(botRunLiveState(preparing, shell()).phase).toBe("running");
    expect(
      botRunLiveState(preparing, shell({ latestRun: { runId, status: "completed" } })),
    ).toEqual({ phase: "completed", active: false, request: null, error: null });
  });

  it("reports a pending approval as waiting for approval", () => {
    expect(botRunLiveState(preparing, shell({ pendingRequest: "approval" })).phase).toBe(
      "needs_input",
    );
    expect(
      botRunLiveState(
        preparing,
        shell({ latestRun: { runId, status: "waiting" }, pendingRequest: "approval" }),
      ),
    ).toEqual({ phase: "needs_input", active: true, request: "approval", error: null });
  });

  it("never labels a pending question as an approval", () => {
    const asking = botRunLiveState(preparing, shell({ pendingRequest: "input" }));
    expect(asking).toEqual({ phase: "needs_input", active: true, request: "input", error: null });
    expect(botRunStatusLabel(asking)).toBe("Waiting for input");
    expect(
      botRunStatusLabel(botRunLiveState(preparing, shell({ pendingRequest: "approval" }))),
    ).toBe("Waiting for approval");
  });

  it("ignores a thread whose latest run is a different one", () => {
    const other = shell({
      latestRun: { runId: RunId.make("run-2"), status: "failed" },
      pendingRequest: "approval",
      lastError: "Other run broke",
    });
    expect(botRunLiveState(preparing, other)).toEqual({
      phase: "starting",
      active: true,
      request: null,
      error: null,
    });
    expect(botRunLiveState({ ...preparing, status: "failed" }, other).error).toBeNull();
  });

  it("carries the thread error only for this run's failure", () => {
    const failed = shell({ latestRun: { runId, status: "failed" }, lastError: "Model refused" });
    expect(botRunLiveState(preparing, failed)).toEqual({
      phase: "failed",
      active: false,
      request: null,
      error: "Model refused",
    });
    expect(botRunLiveState({ ...preparing, timedOut: true }, shell()).phase).toBe("timed_out");
    expect(botRunLiveState({ ...preparing, status: null }, null).phase).toBe("unavailable");
  });
});

describe("botActivity", () => {
  const live = (
    environmentId: EnvironmentId,
    phase: Parameters<typeof botRunLiveState>[0]["status"],
    pendingRequest: BotRunShell["pendingRequest"] = null,
  ) => ({
    environmentId,
    state: botRunLiveState(
      { runId, status: phase, timedOut: false },
      shell({ latestRun: phase ? { runId, status: phase } : null, pendingRequest }),
    ),
  });

  it("waits for approval from the Fleet read when no run history is loaded", () => {
    // The Settings overview reads no history until asked; the Fleet count alone must say so.
    expect(botActivity({ fleetRunning: [mini], fleetAwaiting: [mini], live: [] })).toEqual({
      kind: "needs_input",
      environmentIds: [mini],
    });
    // A live run thread that has moved past the approval outranks the older Fleet count.
    expect(
      botActivity({ fleetRunning: [mini], fleetAwaiting: [mini], live: [live(mini, "running")] }),
    ).toEqual({ kind: "running", environmentIds: [mini] });
    expect(botActivity({ fleetRunning: [mini], fleetAwaiting: [], live: [] }).kind).toBe("running");
  });

  it("is running from a live run before the Fleet read catches up", () => {
    expect(botActivity({ fleetRunning: [], live: [live(mini, "running")] })).toEqual({
      kind: "running",
      environmentIds: [mini],
    });
    expect(botActivity({ fleetRunning: [], live: [live(mini, "preparing")] }).kind).toBe(
      "starting",
    );
  });

  it("puts a waiting approval first and goes idle once runs finish", () => {
    expect(botActivity({ fleetRunning: [air], live: [live(mini, "running", "approval")] })).toEqual(
      {
        kind: "needs_input",
        environmentIds: [mini],
      },
    );
    expect(botActivity({ fleetRunning: [], live: [live(mini, "completed")] })).toEqual({
      kind: "idle",
    });
    expect(botActivity({ fleetRunning: [air], live: [live(mini, "completed")] })).toEqual({
      kind: "running",
      environmentIds: [air],
    });
  });
});

describe("botRunsSettled", () => {
  it("is true only when a previously active run is no longer active", () => {
    expect(botRunsSettled(new Set(["a"]), new Set(["a", "b"]))).toBe(false);
    expect(botRunsSettled(new Set(["a", "b"]), new Set(["b"]))).toBe(true);
    expect(botRunsSettled(new Set(), new Set())).toBe(false);
  });
});

describe("createBotRunShellsAtom", () => {
  const baseShell = {
    environmentId: mini,
    id: threadId,
    latestRun: {
      runId,
      status: "running",
      requestedAt: null,
      startedAt: null,
      completedAt: null,
      assistantMessageId: null,
    },
    runtime: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
  } as unknown as EnvironmentThreadShell;

  it("updates when the run's status changes and keeps its value otherwise", () => {
    const source = Atom.make<EnvironmentThreadShell | null>(baseShell);
    const shells = createBotRunShellsAtom({ quietThreadShellAtom: () => source });
    const atom = shells(botRunThreadsKey([{ environmentId: mini, threadId }]));
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atom);
    const first = registry.get(atom);
    expect(botRunShellOf(first, { environmentId: mini, threadId })?.latestRun?.status).toBe(
      "running",
    );

    registry.set(source, { ...baseShell, title: "renamed" } as EnvironmentThreadShell);
    expect(registry.get(atom)).toBe(first);

    registry.set(source, { ...baseShell, hasPendingUserInput: true } as EnvironmentThreadShell);
    expect(
      botRunShellOf(registry.get(atom), { environmentId: mini, threadId })?.pendingRequest,
    ).toBe("input");
    registry.set(source, {
      ...baseShell,
      hasPendingApprovals: true,
      hasPendingUserInput: true,
    } as EnvironmentThreadShell);
    expect(
      botRunShellOf(registry.get(atom), { environmentId: mini, threadId })?.pendingRequest,
    ).toBe("approval");
    unmount();
  });
});

describe("botWaitingRunTarget", () => {
  const messageId = MessageId.make("message-held");
  const named = { threadId, messageId, request: "input" as "input" | "approval" };
  const host = (
    environmentId: EnvironmentId,
    awaitingInput: number,
    waitingRuns: readonly (typeof named)[] | null,
  ) => ({ environmentId, runs: { awaitingInput }, waitingRuns });

  it("opens the one run its host names as waiting", () => {
    expect(
      botWaitingRunTarget({ installations: [host(mini, 1, [named]), host(air, 0, [])] }),
    ).toEqual({ environmentId: mini, ...named });
  });

  it("falls back when nothing waits, a host cannot name its run, or several runs wait", () => {
    expect(botWaitingRunTarget({ installations: [host(mini, 0, [])] })).toBeNull();
    expect(
      botWaitingRunTarget({ installations: [host(mini, 1, [named]), host(air, 1, null)] }),
    ).toBeNull();
    expect(
      botWaitingRunTarget({ installations: [host(mini, 1, [named]), host(air, 1, [named])] }),
    ).toBeNull();
  });

  it("labels a single named question as input and anything less certain as approval", () => {
    expect(botWaitingRequest({ installations: [host(mini, 1, [named])] })).toBe("input");
    expect(
      botWaitingRequest({
        installations: [host(mini, 1, [{ ...named, request: "approval" as const }])],
      }),
    ).toBe("approval");
    expect(botWaitingRequest({ installations: [host(mini, 1, null)] })).toBe("approval");
    expect(
      botWaitingRequest({ installations: [host(mini, 1, [named]), host(air, 1, [named])] }),
    ).toBe("approval");
  });
});

describe("createBotThreadPrefetchAtom", () => {
  const otherThread = ThreadId.make("thread-conversation");
  const state = (status: EnvironmentThreadState["status"]) =>
    AsyncResult.success<EnvironmentThreadState>({ ...EMPTY_ENVIRONMENT_THREAD_STATE, status });

  const setup = () => {
    const mounts = new Map<string, number>();
    const sources = Atom.family((_key: string) =>
      Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(state("empty")).pipe(
        Atom.keepAlive,
      ),
    );
    const stateAtom = (environmentId: EnvironmentId, id: ThreadId) =>
      sources(`${environmentId}:${id}`);
    // Counts live mounts through a wrapper so the test sees what the prefetch holds open.
    const tracked = Atom.family((key: string) => {
      const [environmentId, id] = key.split("|") as [EnvironmentId, ThreadId];
      return Atom.make((get) => {
        mounts.set(key, (mounts.get(key) ?? 0) + 1);
        get.addFinalizer(() => mounts.set(key, (mounts.get(key) ?? 1) - 1));
        return get(stateAtom(environmentId, id));
      });
    });
    const prefetch = createBotThreadPrefetchAtom({
      stateAtom: (environmentId, id) => tracked(`${environmentId}|${id}`),
    });
    // Node removal runs on a scheduled task; the test drains it after each step.
    const tasks: (() => void)[] = [];
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        tasks.push(task);
        return () => {};
      },
    });
    const drain = () => {
      while (tasks.length > 0) tasks.shift()!();
    };
    return { mounts, prefetch, registry, drain, source: stateAtom };
  };

  it("holds each thread only until its snapshot is live, then lets it go", () => {
    const { mounts, prefetch, registry, drain, source } = setup();
    const release = registry.mount(
      prefetch(
        botThreadPrefetchKey([
          { environmentId: mini, threadId },
          { environmentId: mini, threadId: otherThread },
        ]),
      ),
    );
    expect(mounts.get(`${mini}|${threadId}`)).toBe(1);
    expect(mounts.get(`${mini}|${otherThread}`)).toBe(1);

    registry.set(source(mini, threadId), state("cached"));
    expect(mounts.get(`${mini}|${threadId}`)).toBe(1);
    registry.set(source(mini, threadId), state("live"));
    drain();
    expect(mounts.get(`${mini}|${threadId}`)).toBe(0);
    expect(mounts.get(`${mini}|${otherThread}`)).toBe(1);

    // Closing the Overview stops warming a thread that never loaded.
    release();
    drain();
    expect(mounts.get(`${mini}|${otherThread}`)).toBe(0);
  });

  it("warms at most a waiting run and a conversation", () => {
    const { mounts, prefetch, registry } = setup();
    const third = ThreadId.make("thread-third");
    const release = registry.mount(
      prefetch(
        botThreadPrefetchKey([
          { environmentId: air, threadId },
          { environmentId: air, threadId: otherThread },
          { environmentId: air, threadId: third },
        ]),
      ),
    );
    expect(mounts.get(`${air}|${third}`)).toBeUndefined();
    release();
  });
});
