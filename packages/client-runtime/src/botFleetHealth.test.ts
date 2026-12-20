import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type BotRun,
  type ScheduledTask,
  type UltraBot,
  type UltraBotIdentity,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import {
  evaluateBotFleetHealth,
  type BotHealthInstallation,
  type BotHostObservation,
} from "./botFleetHealth.ts";
import { groupBotsByIdentity } from "./botIdentity.ts";

const mini = EnvironmentId.make("env-mini");
const air = EnvironmentId.make("env-air");
const vps = EnvironmentId.make("env-vps");
const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-20T12:00:00.000Z"));
const ago = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - minutes * 60_000));
const online: BotHostObservation = { reachability: "online", observedAt: ago(1) };
const offline: BotHostObservation = { reachability: "offline", observedAt: ago(90) };
const denied: BotHostObservation = { reachability: "denied", observedAt: ago(1) };
const stale: BotHostObservation = { reachability: "online", observedAt: ago(30) };
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" };

const bot = (id: string, overrides: Partial<UltraBot> = {}): UltraBot => ({
  id,
  name: id,
  description: "",
  instructions: "Do the job",
  enabled: true,
  projectId: ProjectId.make("project"),
  modelSelection,
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
  ...overrides,
});

const trigger = (id: string, overrides: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: ScheduledTaskId.make(id),
  title: id,
  prompt: "Do the job",
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
  projectId: ProjectId.make("project"),
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection,
  runtimeMode: "approval-required",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: ago(600),
  updatedAt: ago(600),
  nextRunAt: ago(-30),
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
  ...overrides,
});

const run = (
  id: string,
  status: BotRun["status"],
  minutesAgo: number,
  overrides: Partial<BotRun> = {},
): BotRun => ({
  threadId: ThreadId.make(`thread-${id}`),
  runId: RunId.make(id),
  messageId: MessageId.make(`message-${id}`),
  assignment: "",
  triggerName: null,
  taskId: null,
  requestedAt: ago(minutesAgo),
  mode: "new_thread",
  status,
  timedOut: false,
  ...overrides,
});

/** Spread, not default parameters, so an explicit `undefined` stays "not reported". */
const install = (
  environmentId: EnvironmentId,
  definition: UltraBot,
  data: Partial<Pick<BotHealthInstallation, "triggers" | "runs">> = {},
): BotHealthInstallation => ({
  environmentId,
  bot: definition,
  triggers: [],
  runs: [],
  ...data,
});

const evaluate = (
  installations: readonly BotHealthInstallation[],
  hosts: readonly (readonly [EnvironmentId, BotHostObservation])[],
  identities = new Map<EnvironmentId, readonly UltraBotIdentity[] | undefined>(),
) =>
  evaluateBotFleetHealth(groupBotsByIdentity(installations, identities).bots, new Map(hosts), {
    now: NOW,
  });

const scout = bot("scout", { cloudMode: "any" });
const hourly = trigger("hourly");

it("blocks pinned and host-local jobs on an offline host but only reduces mirrored capacity", () => {
  const pinned = evaluate(
    [install(mini, bot("pinned", { cloudMode: "pinned" }), { triggers: [trigger("nightly")] })],
    [[mini, offline]],
  );
  expect(pinned.bots[0]).toMatchObject({
    state: "blocked",
    issues: [
      {
        environmentId: mini,
        cause: "host_offline",
        state: "blocked",
        taskId: "nightly",
        detail: null,
      },
    ],
  });

  const disk = trigger("disk", { schedule: { type: "event", event: "host.disk.low" } });
  const withEvent = evaluate(
    [
      install(mini, scout, { triggers: [hourly, disk] }),
      install(air, scout, { triggers: [hourly, disk] }),
    ],
    [
      [mini, offline],
      [air, online],
    ],
  );
  expect(withEvent.bots[0]!.state).toBe("blocked");
  expect(withEvent.bots[0]!.issues.map((entry) => [entry.taskId, entry.state])).toEqual([
    ["disk", "blocked"],
    ["hourly", "degraded"],
  ]);

  const mirrored = evaluate(
    [install(mini, scout, { triggers: [hourly] }), install(air, scout, { triggers: [hourly] })],
    [
      [mini, offline],
      [air, online],
    ],
  );
  expect(mirrored.bots[0]!.state).toBe("degraded");
  expect(
    mirrored.bots[0]!.installations.map((entry) => [entry.environmentId, entry.state]),
  ).toEqual([
    [air, "healthy"],
    [mini, "degraded"],
  ]);
  expect(mirrored.totals).toMatchObject({ bots: 1, installations: 2, affectedHosts: [mini] });
});

it("fails over only to mirrors holding the same enabled trigger", () => {
  const failoverState = (mirrorTriggers: readonly ScheduledTask[]) =>
    evaluate(
      [
        install(mini, scout, { triggers: [hourly] }),
        install(air, scout, { triggers: mirrorTriggers }),
      ],
      [
        [mini, offline],
        [air, online],
      ],
    ).bots[0]!.state;

  expect(failoverState([hourly])).toBe("degraded");
  expect(failoverState([])).toBe("blocked");
  expect(failoverState([trigger("hourly", { enabled: false })])).toBe("blocked");
  expect(failoverState([trigger("hourly-air")])).toBe("blocked");
  expect(
    failoverState([trigger("hourly", { schedule: { type: "event", event: "host.disk.low" } })]),
  ).toBe("blocked");
  expect(
    failoverState([
      trigger("hourly", { schedule: { type: "once", runAt: ago(60) }, nextRunAt: null }),
    ]),
  ).toBe("blocked");

  const pinnedMirror = evaluate(
    [
      install(mini, scout, { triggers: [hourly] }),
      install(air, bot("scout", { cloudMode: "pinned" }), { triggers: [hourly] }),
    ],
    [
      [mini, offline],
      [air, online],
    ],
  );
  expect(pinnedMirror.bots[0]!.issues).toMatchObject([
    { environmentId: mini, cause: "host_offline", state: "blocked", taskId: "hourly" },
  ]);
});

it("reports a job as unknown when a mirror's eligibility is hidden", () => {
  const lone = (mirror: BotHealthInstallation, observation: BotHostObservation) =>
    evaluate(
      [install(mini, scout, { triggers: [hourly] }), mirror],
      [
        [mini, offline],
        [air, observation],
      ],
    ).bots[0]!;

  expect(lone(install(air, scout, { triggers: undefined }), online)).toMatchObject({
    state: "unknown",
    issues: [
      { environmentId: air, cause: "data_unreported", state: "unknown" },
      { environmentId: mini, cause: "host_offline", state: "unknown", taskId: "hourly" },
    ],
  });
  expect(lone(install(air, scout, { triggers: undefined }), denied).state).toBe("unknown");
  expect(lone(install(air, scout, { triggers: [hourly] }), stale).state).toBe("unknown");
  // Last-known data says the stale mirror cannot claim, and an offline mirror cannot claim anything.
  expect(lone(install(air, scout, { triggers: [] }), stale).state).toBe("blocked");
  expect(lone(install(air, scout, { triggers: undefined }), offline).state).toBe("blocked");
  expect(lone(install(air, bot("scout", { cloudMode: "any", enabled: false })), denied).state).toBe(
    "blocked",
  );
});

it("reports denied and stale hosts as unknown without guessing analytics", () => {
  const result = evaluate(
    [
      install(mini, bot("denied"), {
        triggers: [trigger("a")],
        runs: [run("r1", "completed", 10)],
      }),
      install(air, bot("stale"), { triggers: [trigger("b")], runs: [run("r2", "completed", 10)] }),
    ],
    [
      [mini, denied],
      [air, stale],
    ],
  );
  expect(
    result.bots.map((entry) => [entry.logicalBotId, entry.state, entry.issues.map((i) => i.cause)]),
  ).toEqual([
    ["denied", "unknown", ["host_denied"]],
    ["stale", "unknown", ["host_stale"]],
  ]);
  expect(result.totals.states).toEqual({ unknown: 2, blocked: 0, degraded: 0, healthy: 0 });
  expect(result.totals).toMatchObject({
    complete: false,
    runs: { total: 0, complete: false, completionRate: null },
  });

  const pausedOffline = evaluate(
    [
      install(mini, bot("idle", { enabled: false, cloudMode: "pinned" }), {
        triggers: [trigger("weekly")],
      }),
    ],
    [[mini, offline]],
  );
  expect(pausedOffline.bots[0]).toMatchObject({ state: "unknown", paused: true });
});

it("counts an older host's mirror once and keeps its health without run analytics", () => {
  const result = evaluate(
    [
      install(mini, scout, {
        triggers: [trigger("hourly", { lastRunAt: ago(20), lastRunStatus: "succeeded" })],
        runs: [run("r1", "completed", 20, { taskId: ScheduledTaskId.make("hourly") })],
      }),
      install(air, scout, { triggers: [hourly], runs: undefined }),
    ],
    [
      [mini, online],
      [air, online],
    ],
    new Map([
      [mini, [{ botId: "scout", logicalBotId: "scout", revision: 3 }]],
      [air, undefined],
    ]),
  );
  expect(result.totals).toMatchObject({ bots: 1, installations: 2, hosts: 2, complete: true });
  expect(result.bots[0]!.state).toBe("healthy");
  expect(result.bots[0]!.installations.map((entry) => entry.runs.complete)).toEqual([false, true]);
  expect(result.bots[0]!.runs).toMatchObject({ total: 1, completed: 1, complete: false });
  expect(result.bots[0]!.runs.completionRate).toBeNull();
});

it("counts each run once by final state and rates completion over finished runs", () => {
  const result = evaluate(
    [
      install(mini, bot("metrics"), {
        runs: [
          run("c1", "completed", 90),
          run("c1", "completed", 90),
          run("c2", "completed", 80, { timedOut: true }),
          run("c3", "completed", 75),
          run("f1", "failed", 70),
          run("t1", "failed", 60, { timedOut: true }),
          run("i1", "interrupted", 50),
          run("x1", "cancelled", 40),
          run("a1", "running", 3),
          run("q1", "queued", 2),
          run("n1", null, 1),
        ],
      }),
    ],
    [[mini, online]],
  );
  expect(result.bots[0]!.runs).toEqual({
    total: 10,
    active: 1,
    queued: 1,
    completed: 3,
    failed: 1,
    timedOut: 1,
    interrupted: 1,
    cancelled: 1,
    complete: true,
    completionRate: 0.6,
  });
});

it("keeps dispatch failures apart from task failures and clears recovered ones", () => {
  const sweepRuns = (status: BotRun["status"], timedOut = false) => [
    run("s1", "completed", 50, { taskId: ScheduledTaskId.make("sweep") }),
    run("s2", status, 10, { taskId: ScheduledTaskId.make("sweep"), timedOut }),
  ];
  const dispatched = trigger("sweep", { lastRunAt: ago(10), lastRunStatus: "succeeded" });

  const taskFailed = evaluate(
    [install(mini, bot("local"), { triggers: [dispatched], runs: sweepRuns("failed", true) })],
    [[mini, online]],
  ).bots[0]!;
  expect(taskFailed).toMatchObject({
    state: "degraded",
    issues: [{ cause: "run_failed", taskId: "sweep", detail: "timed_out" }],
    runs: { completed: 1, timedOut: 1, failed: 0, completionRate: 0.5 },
  });

  const notDispatched = evaluate(
    [
      install(mini, bot("local"), {
        triggers: [
          trigger("sweep", {
            lastRunAt: ago(5),
            lastRunStatus: "failed",
            lastRunError: "Gate exited 1",
          }),
        ],
      }),
    ],
    [[mini, online]],
  ).bots[0]!;
  expect(notDispatched).toMatchObject({
    state: "degraded",
    issues: [{ cause: "dispatch_failed", taskId: "sweep", detail: "Gate exited 1" }],
    runs: { total: 0, completed: 0, completionRate: null },
  });

  const interrupted = evaluate(
    [install(mini, bot("local"), { triggers: [dispatched], runs: sweepRuns("interrupted") })],
    [[mini, online]],
  ).bots[0]!;
  expect(interrupted).toMatchObject({ state: "healthy", runs: { interrupted: 1 } });

  const recovered = evaluate(
    [
      install(mini, scout, {
        triggers: [
          trigger("hourly", {
            lastRunAt: ago(60),
            lastRunStatus: "failed",
            lastRunError: "Provider quota exceeded",
          }),
        ],
        runs: [run("h1", "failed", 60, { taskId: ScheduledTaskId.make("hourly") })],
      }),
      install(air, scout, {
        triggers: [trigger("hourly", { lastRunAt: ago(5), lastRunStatus: "succeeded" })],
        runs: [run("h2", "completed", 5, { taskId: ScheduledTaskId.make("hourly") })],
      }),
      install(mini, bot("manual"), {
        runs: [run("m1", "failed", 50), run("m2", "completed", 10)],
      }),
    ],
    [
      [mini, online],
      [air, online],
    ],
  );
  expect(recovered.bots.map((entry) => [entry.logicalBotId, entry.state])).toEqual([
    ["manual", "healthy"],
    ["scout", "healthy"],
  ]);
});

it("counts every observed host and marks Fleet analytics incomplete when one is hidden", () => {
  const installations = [
    install(mini, bot("fresh"), { triggers: [trigger("daily")] }),
    install(mini, bot("busy"), { runs: [run("b1", "running", 2), run("b2", "completed", 1)] }),
    install(air, bot("idle", { enabled: false }), {
      triggers: [
        trigger("weekly", { lastRunAt: ago(600), lastRunStatus: "failed", lastRunError: "old" }),
      ],
    }),
  ];
  const visible = evaluate(installations, [
    [mini, online],
    [air, online],
    [vps, online],
  ]);
  const byId = new Map(visible.bots.map((entry) => [entry.logicalBotId, entry]));
  expect(byId.get("fresh")).toMatchObject({
    state: "healthy",
    paused: false,
    runs: { total: 0, complete: true, completionRate: null },
  });
  expect(byId.get("idle")).toMatchObject({ state: "healthy", paused: true, issues: [] });
  expect(visible.totals).toMatchObject({
    bots: 3,
    installations: 3,
    hosts: 3,
    complete: true,
    states: { unknown: 0, blocked: 0, degraded: 0, healthy: 3 },
    paused: 1,
    runs: { total: 2, active: 1, completed: 1, complete: true, completionRate: 1 },
    affectedHosts: [],
  });

  const partial = evaluate(installations, [
    [mini, online],
    [air, online],
    [vps, denied],
  ]);
  expect(partial.totals).toMatchObject({
    hosts: 3,
    complete: false,
    states: { healthy: 3 },
    runs: { total: 2, completed: 1, complete: false, completionRate: null },
  });
});
