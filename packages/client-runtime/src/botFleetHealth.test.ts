import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { BotFleetResult } from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask, UltraBot, UltraBotIdentity } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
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
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" };

const decodeFleet = Schema.decodeUnknownSync(BotFleetResult);
type Row = Record<string, unknown> & { botId: string };
const counts = (overrides: Record<string, number> = {}) => ({
  completed: 0,
  failed: 0,
  timedOut: 0,
  interrupted: 0,
  cancelled: 0,
  neverStarted: 0,
  refused: 0,
  dispatchFailed: 0,
  ...overrides,
});
const row = (botId: string, overrides: Record<string, unknown> = {}): Row => ({
  botId,
  logicalBotId: botId,
  revision: 1,
  enabled: true,
  active: 0,
  queued: 0,
  totals: counts(),
  buckets: [],
  latest: null,
  lastCompleted: null,
  lastProblem: null,
  lastDispatchProblem: null,
  fieldLinks: [],
  ...overrides,
});
const evidence = (
  executionId: string,
  outcome: string,
  minutesAgo: number,
  overrides: Record<string, unknown> = {},
) => ({
  executionId,
  outcome,
  occurredAt: ago(minutesAgo),
  triggerId: null,
  origin: "schedule",
  configRevision: 1,
  ...overrides,
});
/** A host's `bots.fleet` answer, decoded through the wire schema. */
const fleet = (bots: readonly Row[], overrides: Record<string, unknown> = {}) =>
  decodeFleet({
    version: 1,
    generatedAt: ago(0),
    window: "24h",
    timeZone: "UTC",
    windowStart: ago(24 * 60),
    windowEnd: ago(0),
    bucketStarts: Array.from({ length: 24 }, (_, index) => ago((24 - index) * 60)),
    coverage: {
      complete: true,
      since: ago(24 * 60),
      pendingRecords: 0,
      truncatedBots: 0,
      gaps: [],
    },
    bots,
    ...overrides,
  });

const live = (read: BotHostObservation["fleet"] = "unsupported"): BotHostObservation => ({
  reach: "live",
  fleet: read,
});
const offline: BotHostObservation = { reach: "offline", fleet: "unsupported" };
const denied: BotHostObservation = { reach: "denied", fleet: "unsupported" };
const stale: BotHostObservation = { reach: "stale", fleet: "unsupported" };
/** A live host whose Fleet read reports these Bots with no runs. */
const reporting = (...botIds: readonly string[]) => live(fleet(botIds.map((id) => row(id))));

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
  sendMode: "queue",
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

/** Spread, not default parameters, so an explicit `undefined` stays "not reported". */
const install = (
  environmentId: EnvironmentId,
  definition: UltraBot,
  data: Partial<Pick<BotHealthInstallation, "triggers">> = {},
): BotHealthInstallation => ({
  environmentId,
  bot: definition,
  triggers: [],
  fieldLinks: [],
  ...data,
});

const evaluate = (
  installations: readonly BotHealthInstallation[],
  hosts: readonly (readonly [EnvironmentId, BotHostObservation])[],
  identities = new Map<EnvironmentId, readonly UltraBotIdentity[] | undefined>(),
  options: Parameters<typeof evaluateBotFleetHealth>[2] = { window: "24h" },
) =>
  evaluateBotFleetHealth(
    groupBotsByIdentity(installations, identities).bots,
    new Map(hosts),
    options,
  );

const scout = bot("scout", { cloudMode: "any" });
const hourly = trigger("hourly");

it("blocks pinned and host-local jobs on an offline host but only reduces mirrored capacity", () => {
  const pinned = evaluate(
    [install(mini, bot("pinned", { cloudMode: "pinned" }), { triggers: [trigger("nightly")] })],
    [[mini, offline]],
  );
  expect(pinned.bots[0]).toMatchObject({
    state: "blocked",
    issues: [{ environmentId: mini, cause: "host_offline", state: "blocked", taskId: "nightly" }],
  });

  const disk = trigger("disk", { schedule: { type: "event", event: "host.disk.low" } });
  const withEvent = evaluate(
    [
      install(mini, scout, { triggers: [hourly, disk] }),
      install(air, scout, { triggers: [hourly, disk] }),
    ],
    [
      [mini, offline],
      [air, reporting("scout")],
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
      [air, reporting("scout")],
    ],
  );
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
        [air, reporting("scout")],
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
      [air, reporting("scout")],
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

  expect(lone(install(air, scout, { triggers: undefined }), live())).toMatchObject({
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

it("keeps hidden hosts' counts out and names why", () => {
  const read = fleet([row("denied", { totals: counts({ completed: 4 }) })]);
  const result = evaluate(
    [
      install(mini, bot("denied"), { triggers: [trigger("a")] }),
      install(air, bot("stale"), { triggers: [trigger("b")] }),
    ],
    [
      [mini, { reach: "denied", fleet: read }],
      [air, { reach: "stale", fleet: read }],
      [vps, { reach: "unseen", fleet: "unsupported" }],
    ],
  );
  expect(
    result.bots.map((entry) => [entry.logicalBotId, entry.state, entry.issues.map((i) => i.cause)]),
  ).toEqual([
    ["denied", "unknown", ["host_denied"]],
    ["stale", "unknown", ["host_stale"]],
  ]);
  expect(result.bots[0]!.installations[0]!.evidence).toBeNull();
  expect(result.timeline).toBeNull();
  expect(result.totals).toMatchObject({
    hosts: 3,
    complete: false,
    states: { unknown: 2, blocked: 0, degraded: 0, healthy: 0 },
    runs: { total: 0, completed: 0, gaps: ["host_hidden"], complete: false, completionRate: null },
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

it("sums each host's counts, live work and buckets once per installation", () => {
  const bucket = (index: number, values: Record<string, number>) => ({
    index,
    ...counts(values),
  });
  const result = evaluate(
    [install(mini, scout), install(air, scout), install(air, bot("quiet"))],
    [
      [
        mini,
        live(
          fleet([
            row("scout", {
              active: 1,
              queued: 2,
              // Rolled-back runs arrive inside `cancelled`; refusals are trigger decisions.
              totals: counts({ completed: 5, failed: 1, cancelled: 2, refused: 3 }),
              buckets: [bucket(3, { completed: 2 }), bucket(20, { completed: 3, failed: 1 })],
            }),
          ]),
        ),
      ],
      [
        air,
        live(
          fleet([
            row("scout", {
              queued: 1,
              totals: counts({ completed: 1, timedOut: 1, neverStarted: 1, interrupted: 1 }),
              buckets: [bucket(20, { completed: 1, timedOut: 1, neverStarted: 1, interrupted: 1 })],
            }),
            row("quiet"),
          ]),
        ),
      ],
    ],
  );
  const [quiet, scoutHealth] = result.bots;
  expect(quiet!.runs).toMatchObject({ total: 0, complete: true, completionRate: null });
  expect(scoutHealth!.runs).toEqual({
    completed: 6,
    failed: 1,
    timedOut: 1,
    interrupted: 1,
    cancelled: 2,
    neverStarted: 1,
    refused: 3,
    dispatchFailed: 0,
    total: 12,
    active: 1,
    queued: 3,
    awaitingInput: 0,
    buckets: [
      bucket(3, { completed: 2 }),
      bucket(20, { completed: 4, failed: 1, timedOut: 1, neverStarted: 1, interrupted: 1 }),
    ],
    gaps: [],
    complete: true,
    completionRate: 6 / 8,
  });
  expect(result.timeline).toMatchObject({ window: "24h", timeZone: "UTC" });
  expect(result.timeline!.bucketStarts).toHaveLength(24);
  expect(result.totals.runs).toMatchObject({ total: 12, completed: 6, complete: true });

  // Never-started runs are executions but outside the rate's denominator.
  const stuck = evaluate(
    [install(mini, bot("stuck"))],
    [[mini, live(fleet([row("stuck", { totals: counts({ neverStarted: 2 }) })]))]],
  );
  expect(stuck.bots[0]!.runs).toMatchObject({ total: 2, neverStarted: 2, completionRate: null });
});

it("counts runs held by an approval per host, and none from hosts that predate the count", () => {
  const result = evaluate(
    [install(mini, scout), install(air, scout)],
    [
      [mini, live(fleet([row("scout", { active: 1, awaitingInput: 1 })]))],
      [air, live(fleet([row("scout", { active: 2 })]))],
    ],
  );
  const scoutHealth = result.bots[0]!;
  expect(scoutHealth.runs).toMatchObject({ active: 3, awaitingInput: 1 });
  expect(
    scoutHealth.installations.map((entry) => [entry.environmentId, entry.runs.awaitingInput]),
  ).toEqual(
    expect.arrayContaining([
      [mini, 1],
      [air, 0],
    ]),
  );
  expect(result.totals.runs.awaitingInput).toBe(1);

  const idle = evaluate([install(mini, scout)], [[mini, live(fleet([row("scout")]))]]);
  expect(idle.bots[0]!.runs.awaitingInput).toBe(0);
  expect(idle.bots[0]!.installations[0]!.waitingRuns).toEqual([]);
});

it("keeps a host's waiting runs only when it names every run it counts", () => {
  const waiting = {
    threadId: ThreadId.make("thread-held"),
    messageId: MessageId.make("message-held"),
    request: "approval" as const,
  };
  const waitingOn = (fields: Record<string, unknown>) =>
    evaluate([install(mini, scout)], [[mini, live(fleet([row("scout", fields)]))]]).bots[0]!
      .installations[0]!.waitingRuns;
  expect(waitingOn({ active: 1, awaitingInput: 1, waitingRuns: [waiting] })).toEqual([waiting]);
  // A host from before named runs, or one past its cap, never lets a client guess.
  expect(waitingOn({ active: 1, awaitingInput: 1 })).toBeNull();
  expect(waitingOn({ active: 2, awaitingInput: 2, waitingRuns: [waiting] })).toBeNull();
});

it("names every coverage gap and withholds the completion rate", () => {
  const coverage = (gaps: readonly string[], extra: Record<string, unknown> = {}) => ({
    coverage: {
      complete: false,
      since: ago(60),
      pendingRecords: gaps.includes("pending_records") ? 2 : 0,
      truncatedBots: gaps.includes("truncated") ? 7 : 0,
      gaps,
      ...extra,
    },
  });
  const done = row("a", { totals: counts({ completed: 3 }) });
  const runsOf = (observation: BotHostObservation, botId = "a") =>
    evaluate([install(mini, bot(botId))], [[mini, observation]]);

  const pending = runsOf(live(fleet([done], coverage(["pending_records", "retention"]))));
  expect(pending.bots[0]!.runs).toMatchObject({
    completed: 3,
    gaps: ["pending_records", "retention"],
    complete: false,
    completionRate: null,
  });

  const truncated = runsOf(live(fleet([done], coverage(["truncated"]))), "z");
  expect(truncated.bots[0]!.runs.gaps).toEqual(["truncated"]);
  expect(truncated.totals.runs.gaps).toEqual(["truncated"]);
  // The listed Bot is fully counted even though the read left others out.
  expect(runsOf(live(fleet([done], coverage(["truncated"])))).bots[0]!.runs.complete).toBe(true);

  expect(runsOf(live(fleet([done])), "new").bots[0]!.runs.gaps).toEqual(["unreported"]);
  expect(runsOf(live("unsupported")).bots[0]!.runs.gaps).toEqual(["unsupported"]);
  expect(runsOf(live("unavailable")).bots[0]!.runs.gaps).toEqual(["unavailable"]);
  expect(runsOf(live(fleet([done], { window: "7d" }))).bots[0]!.runs.gaps).toEqual(["unavailable"]);
  // A gap this client cannot name still makes the counts incomplete.
  expect(runsOf(live(fleet([done], coverage([])))).bots[0]!.runs.gaps).toEqual(["other"]);
});

it("lines up day buckets only in the zone asked for", () => {
  const days = (timeZone: string) =>
    fleet(
      [
        row("a", {
          totals: counts({ completed: 2 }),
          buckets: [{ index: 6, ...counts({ completed: 2 }) }],
        }),
      ],
      {
        window: "7d",
        timeZone,
        bucketStarts: Array.from({ length: 7 }, (_, index) => ago((7 - index) * 1440)),
      },
    );
  const result = evaluate(
    [install(mini, bot("a")), install(air, bot("a"))],
    [
      [mini, live(days("Europe/Paris"))],
      [air, live(days("America/New_York"))],
    ],
    new Map(),
    { window: "7d", timeZone: "America/New_York" },
  );
  expect(result.timeline).toMatchObject({ window: "7d", timeZone: "America/New_York" });
  expect(result.bots[0]!.runs).toMatchObject({
    completed: 4,
    buckets: [{ index: 6, completed: 2 }],
    gaps: ["misaligned"],
    complete: false,
  });
});

it("keeps an older host's mirror in health without counting it", () => {
  const result = evaluate(
    [
      install(mini, scout, { triggers: [trigger("hourly", { lastRunStatus: "succeeded" })] }),
      install(air, scout, { triggers: [hourly] }),
    ],
    [
      [mini, live(fleet([row("scout", { revision: 3, totals: counts({ completed: 1 }) })]))],
      [air, live("unsupported")],
    ],
    new Map([
      [mini, [{ botId: "scout", logicalBotId: "scout", revision: 3 }]],
      [air, undefined],
    ]),
  );
  // Every catalog is live, but the older host's runs are unknown rather than assumed fine.
  expect(result.totals).toMatchObject({ bots: 1, installations: 2, hosts: 2, complete: true });
  expect(result.bots[0]).toMatchObject({
    state: "unknown",
    issues: [{ environmentId: air, cause: "data_unreported", detail: "unsupported" }],
  });
  expect(
    result.bots[0]!.installations.map((entry) => [
      entry.revision,
      entry.runs.gaps,
      entry.staleRead,
    ]),
  ).toEqual([
    [null, ["unsupported"], false],
    [3, [], false],
  ]);
  expect(result.bots[0]!.runs).toMatchObject({
    completed: 1,
    complete: false,
    completionRate: null,
  });
});

it("raises a run problem until a newer completion clears it", () => {
  const sweep = { triggerId: "sweep" };
  const health = (fleetRow: Row, revision = 1, enabled = true) =>
    evaluate(
      [install(mini, bot("local", { enabled }), { triggers: [trigger("sweep")] })],
      [[mini, live(fleet([fleetRow]))]],
      new Map([[mini, [{ botId: "local", logicalBotId: "local", revision }]]]),
    ).bots[0]!;

  const timedOut = health(
    row("local", {
      latest: evidence("e2", "timed_out", 10, sweep),
      lastCompleted: evidence("e1", "completed", 50, sweep),
      lastProblem: evidence("e2", "timed_out", 10, sweep),
    }),
  );
  expect(timedOut).toMatchObject({
    state: "degraded",
    issues: [{ cause: "run_failed", taskId: "sweep", detail: "timed_out", outdated: false }],
    evidence: {
      latest: { executionId: "e2", environmentId: mini },
      lastCompleted: { executionId: "e1", environmentId: mini },
    },
  });

  // Edited since the failure: still a problem, but marked as from the older configuration.
  const edited = health(
    row("local", { revision: 2, lastProblem: evidence("e3", "never_started", 10, sweep) }),
    2,
  );
  expect(edited.issues).toMatchObject([{ detail: "never_started", outdated: true }]);
  expect(edited.installations[0]!.staleRead).toBe(false);
  // A Fleet read behind the catalog is flagged for a fresh read.
  expect(health(row("local"), 2).installations[0]!.staleRead).toBe(true);

  const afterProblem = (completed: Record<string, unknown>, problem: Record<string, unknown>) =>
    health(
      row("local", {
        latest: evidence("e5", "completed", 5, completed),
        lastCompleted: evidence("e5", "completed", 5, completed),
        lastProblem: evidence("e4", "failed", 10, problem),
      }),
    );
  expect(afterProblem(sweep, sweep)).toMatchObject({ state: "healthy", issues: [] });
  expect(afterProblem({}, {})).toMatchObject({ state: "healthy", issues: [] });
  // Another trigger's success, or a direct run's, says nothing about this trigger.
  expect(afterProblem({ triggerId: "other" }, sweep)).toMatchObject({
    state: "degraded",
    issues: [{ cause: "run_failed", taskId: "sweep" }],
  });
  expect(afterProblem({}, sweep).issues).toMatchObject([{ taskId: "sweep" }]);
  expect(afterProblem(sweep, {}).issues).toMatchObject([{ cause: "run_failed", taskId: null }]);

  const interrupted = health(
    row("local", {
      latest: evidence("e7", "interrupted", 5),
      lastCompleted: evidence("e6", "completed", 50),
      lastProblem: evidence("e7", "interrupted", 5),
    }),
  );
  expect(interrupted.state).toBe("healthy");
  expect(health(row("local", { lastProblem: evidence("e8", "failed", 5) }), 1, false).state).toBe(
    "healthy",
  );
});

it("clears a shared job's problem only by that job's completion on a mirror", () => {
  const onAir = (completedTrigger: string) =>
    evaluate(
      [install(mini, scout, { triggers: [hourly] }), install(air, scout, { triggers: [hourly] })],
      [
        [
          mini,
          live(
            fleet([
              row("scout", { lastProblem: evidence("h1", "failed", 60, { triggerId: "hourly" }) }),
            ]),
          ),
        ],
        [
          air,
          live(
            fleet([
              row("scout", {
                lastCompleted: evidence("h2", "completed", 5, { triggerId: completedTrigger }),
              }),
            ]),
          ),
        ],
      ],
    ).bots[0]!;
  expect(onAir("hourly").state).toBe("healthy");
  expect(onAir("daily")).toMatchObject({
    state: "degraded",
    issues: [{ environmentId: mini, cause: "run_failed", taskId: "hourly" }],
    evidence: {
      lastProblem: { executionId: "h1", environmentId: mini },
      lastCompleted: { executionId: "h2", environmentId: air },
    },
  });
});

it("reads each trigger's own latest outcome when the host reports it", () => {
  const local = bot("local");
  const triggers = [trigger("a"), trigger("b"), trigger("c")];
  const health = (
    entries: readonly ReturnType<typeof evidence>[],
    slots: Record<string, unknown> = {},
  ) =>
    evaluate(
      [install(mini, local, { triggers })],
      [[mini, live(fleet([row("local", { ...slots, latestByTrigger: entries })]))]],
    ).bots[0]!;

  // Two failing triggers both stay raised although a sibling completed after them.
  const failing = health(
    [
      evidence("a1", "failed", 30, { triggerId: "a" }),
      evidence("b1", "timed_out", 20, { triggerId: "b" }),
      evidence("c1", "completed", 5, { triggerId: "c" }),
      evidence("d1", "never_started", 40),
    ],
    {
      latest: evidence("c1", "completed", 5, { triggerId: "c" }),
      lastCompleted: evidence("c1", "completed", 5, { triggerId: "c" }),
      lastProblem: evidence("b1", "timed_out", 20, { triggerId: "b" }),
    },
  );
  expect(failing.issues.map((entry) => [entry.taskId, entry.detail])).toEqual([
    [null, "never_started"],
    ["a", "failed"],
    ["b", "timed_out"],
  ]);

  // A trigger whose latest decisive run completed has recovered, whatever the per-Bot slots say.
  const recovered = health(
    [
      evidence("a2", "completed", 5, { triggerId: "a" }),
      evidence("b2", "completed", 8, { triggerId: "b" }),
    ],
    { lastProblem: evidence("b1", "failed", 20, { triggerId: "b" }) },
  );
  expect(recovered).toMatchObject({ state: "healthy", issues: [] });

  // A shared job recovers on a mirror, including one on an older host without per-trigger data.
  const mirrored = evaluate(
    [install(mini, scout, { triggers: [hourly] }), install(air, scout, { triggers: [hourly] })],
    [
      [
        mini,
        live(
          fleet([
            row("scout", {
              latestByTrigger: [evidence("h1", "failed", 30, { triggerId: "hourly" })],
            }),
          ]),
        ),
      ],
      [
        air,
        live(
          fleet([
            row("scout", {
              lastCompleted: evidence("h2", "completed", 5, { triggerId: "hourly" }),
            }),
          ]),
        ),
      ],
    ],
  ).bots[0]!;
  expect(mirrored).toMatchObject({ state: "healthy", issues: [] });
});

it("ignores run problems from deleted, disabled or spent triggers", () => {
  const triggers = [
    trigger("off", { enabled: false }),
    trigger("once", { schedule: { type: "once", runAt: ago(10) }, nextRunAt: null }),
  ];
  const health = (slots: Record<string, unknown>) =>
    evaluate(
      [install(mini, bot("local"), { triggers })],
      [[mini, live(fleet([row("local", slots)]))]],
    ).bots[0]!;
  const failed = (executionId: string, triggerId: string | null) =>
    evidence(executionId, "failed", 10, { triggerId });

  const perTrigger = health({
    latestByTrigger: [
      failed("a1", "gone"),
      failed("b1", "off"),
      failed("c1", "once"),
      failed("d1", null),
    ],
  });
  expect(perTrigger.issues.map((entry) => [entry.taskId, entry.detail])).toEqual([
    [null, "failed"],
  ]);
  // Hosts without per-trigger data filter the per-Bot slot the same way.
  expect(health({ lastProblem: failed("a2", "gone") })).toMatchObject({ state: "healthy" });
  expect(health({ lastProblem: failed("b2", "off") })).toMatchObject({ state: "healthy" });
  const spent = failed("c2", "once");
  for (const slots of [{ lastProblem: spent }, { lastProblem: spent, latestByTrigger: [spent] }]) {
    expect(health(slots)).toMatchObject({
      state: "healthy",
      issues: [],
      evidence: { lastProblem: { triggerId: "once", outcome: "failed" } },
    });
  }
});

it("marks a live host's missing run evidence unknown and keeps what the catalog confirms", () => {
  const sweep = trigger("sweep");
  const health = (observation: BotHostObservation, definition = bot("local"), triggers = [sweep]) =>
    evaluate([install(mini, definition, { triggers })], [[mini, observation]]);
  const missing = (detail: string) => ({
    state: "unknown",
    issues: [{ cause: "data_unreported", state: "unknown", taskId: null, detail }],
  });

  expect(health(live("unavailable")).bots[0]).toMatchObject(missing("unavailable"));
  expect(health(live("unsupported")).bots[0]).toMatchObject(missing("unsupported"));
  expect(health(live(fleet([]))).bots[0]).toMatchObject(missing("unreported"));
  const truncated = { truncatedBots: 1, gaps: ["truncated"] };
  expect(
    health(live(fleet([], { coverage: { ...fleet([]).coverage, complete: false, ...truncated } })))
      .bots[0],
  ).toMatchObject(missing("truncated"));

  // Unknown run evidence never hides a known blocked trigger.
  const blocked = health(live("unavailable"), bot("local"), [
    trigger("sweep", { blockedByPolicy: "Project is archived" }),
  ]);
  expect(blocked.bots[0]).toMatchObject({
    state: "blocked",
    issues: [
      { cause: "policy_blocked", state: "blocked", taskId: "sweep" },
      { cause: "data_unreported", state: "unknown", detail: "unavailable" },
    ],
  });

  // The catalog alone still says this mirror can take the job.
  const failover = evaluate(
    [install(mini, scout, { triggers: [hourly] }), install(air, scout, { triggers: [hourly] })],
    [
      [mini, offline],
      [air, live("unavailable")],
    ],
  ).bots[0]!;
  expect(failover.issues).toMatchObject([
    { environmentId: air, cause: "data_unreported", state: "unknown" },
    { environmentId: mini, cause: "host_offline", state: "degraded", taskId: "hourly" },
  ]);

  // A paused Bot raises no run problems, so missing evidence hides nothing.
  expect(health(live("unavailable"), bot("local", { enabled: false })).bots[0]).toMatchObject({
    state: "healthy",
    paused: true,
    issues: [],
  });

  // A reported Bot with no runs is healthy and fully counted.
  const quiet = health(live(fleet([row("local")])));
  expect(quiet.bots[0]).toMatchObject({
    state: "healthy",
    issues: [],
    runs: { total: 0, gaps: [], complete: true, completionRate: null },
  });
  expect(quiet.totals).toMatchObject({ complete: true, runs: { complete: true } });

  // `totals.complete` covers catalogs; run evidence completeness is `runs.complete`.
  expect(health(live("unavailable")).totals).toMatchObject({
    complete: true,
    states: { healthy: 0, unknown: 1 },
    runs: { gaps: ["unavailable"], complete: false, completionRate: null },
    affectedHosts: [mini],
  });
});

it("keeps dispatch failures from the live catalog apart from run problems", () => {
  const result = evaluate(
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
    [
      [
        mini,
        live(
          fleet([
            row("local", {
              totals: counts({ dispatchFailed: 1 }),
              lastDispatchProblem: {
                kind: "dispatch_failed",
                reason: "gate_failed",
                executionId: null,
                occurredAt: ago(5),
                triggerId: "sweep",
              },
            }),
          ]),
        ),
      ],
    ],
  ).bots[0]!;
  expect(result).toMatchObject({
    state: "degraded",
    issues: [{ cause: "dispatch_failed", taskId: "sweep", detail: "Gate exited 1" }],
    runs: { total: 0, dispatchFailed: 1, completionRate: null },
    evidence: { lastDispatchProblem: { reason: "gate_failed", environmentId: mini } },
  });
});

it("counts every observed host, including an empty Fleet", () => {
  const empty = evaluate([], [[mini, live(fleet([]))]]);
  expect(empty.totals).toMatchObject({
    bots: 0,
    installations: 0,
    hosts: 1,
    complete: true,
    runs: { total: 0, gaps: [], complete: true, completionRate: null },
  });

  const installations = [
    install(mini, bot("fresh"), { triggers: [trigger("daily")] }),
    install(air, bot("idle", { enabled: false }), {
      triggers: [
        trigger("weekly", { lastRunAt: ago(600), lastRunStatus: "failed", lastRunError: "old" }),
      ],
    }),
  ];
  const visible = evaluate(installations, [
    [mini, live(fleet([row("fresh")]))],
    [air, live(fleet([row("idle", { enabled: false })]))],
    [vps, live(fleet([]))],
  ]);
  expect(visible.totals).toMatchObject({
    bots: 2,
    hosts: 3,
    complete: true,
    states: { healthy: 2 },
    paused: 1,
    runs: { complete: true },
    affectedHosts: [],
  });

  const partial = evaluate(installations, [
    [mini, live(fleet([row("fresh")]))],
    [air, live(fleet([row("idle", { enabled: false })]))],
    [vps, denied],
  ]);
  expect(partial.totals).toMatchObject({
    hosts: 3,
    complete: false,
    states: { healthy: 2 },
    runs: { gaps: ["host_hidden"], complete: false },
  });
});
