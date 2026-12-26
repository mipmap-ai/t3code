import { buildBotFleet, type BotFleetSource } from "@t3tools/client-runtime/bot-fleet";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BotFleetResult } from "@t3tools/contracts/botFleet";
import { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  attentionBots,
  botRunPinOnOpen,
  botsEnvironmentsSettled,
  botsHostLink,
  botRunTarget,
  botRunTargets,
  buildBotRows,
  effectiveManageFilter,
  fleetNeedsUpdate,
  loadingHostIds,
  matchesManageFilter,
  overviewFallback,
  primaryIssue,
  removalChoices,
  resolveBotsView,
  runsPartial,
  settledCount,
  summarizeRuns,
  upcomingRuns,
  type BotStatus,
  type BotsHost,
  type BotsHostCatalog,
} from "./botsFleet.logic";

const hostA = EnvironmentId.make("env-a");
const hostB = EnvironmentId.make("env-b");
const hostC = EnvironmentId.make("env-c");
const AT = "2026-12-20T12:00:00.000Z";
const decodeCatalog = Schema.decodeUnknownSync(ScheduledTaskListResult);
const decodeFleet = Schema.decodeUnknownSync(BotFleetResult);

const bot = (id: string, name: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name,
  description: "",
  instructions: "Look around",
  enabled: true,
  projectId: "project",
  modelSelection: { instanceId: "codex", model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
  ...overrides,
});

const trigger = (id: string, botId: string, overrides: Record<string, unknown> = {}) => ({
  botId,
  id,
  title: id,
  prompt: "",
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
  projectId: "project",
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: AT,
  updatedAt: AT,
  nextRunAt: "2026-12-20T13:00:00.000Z",
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
  ...overrides,
});

const catalog = (
  bots: readonly ReturnType<typeof bot>[],
  tasks: readonly ReturnType<typeof trigger>[] = [],
  fleetVersion?: number,
) =>
  decodeCatalog({
    bots,
    tasks,
    ...(fleetVersion === undefined
      ? {}
      : {
          botIdentities: bots.map((entry) => ({
            botId: entry.id,
            logicalBotId: entry.id,
            revision: 1,
            fieldLinks: [],
          })),
          botFeatures: { skills: true, cloud: true, fleetVersion },
        }),
  });

const fleetRead = (botIds: readonly string[], gaps: readonly string[] = []) =>
  decodeFleet({
    version: 1,
    generatedAt: AT,
    window: "24h",
    timeZone: "UTC",
    windowStart: "2026-12-19T12:00:00.000Z",
    windowEnd: AT,
    bucketStarts: Array.from(
      { length: 24 },
      (_, hour) => `2026-12-19T${String((12 + hour) % 24).padStart(2, "0")}:00:00.000Z`,
    ),
    coverage: {
      complete: gaps.length === 0,
      since: AT,
      pendingRecords: 0,
      truncatedBots: 0,
      gaps,
    },
    bots: botIds.map((botId) => ({
      botId,
      logicalBotId: botId,
      revision: 1,
      enabled: true,
      active: 0,
      queued: 0,
      totals: {
        completed: 3,
        failed: 1,
        timedOut: 0,
        interrupted: 0,
        cancelled: 0,
        neverStarted: 0,
        refused: 0,
        dispatchFailed: 0,
      },
      buckets: [
        {
          index: 23,
          completed: 3,
          failed: 1,
          timedOut: 0,
          interrupted: 0,
          cancelled: 0,
          neverStarted: 0,
          refused: 0,
          dispatchFailed: 0,
        },
      ],
      latest: null,
      lastCompleted: null,
      lastProblem: null,
      lastDispatchProblem: null,
      fieldLinks: [],
    })),
  });

const source = (overrides: Partial<BotFleetSource> & Pick<BotFleetSource, "environmentId">) =>
  ({
    connected: true,
    catalog: AsyncResult.initial(),
    fleet: null,
    canPatch: false,
    ...overrides,
  }) satisfies BotFleetSource;
const query = { window: "24h", timeZone: "UTC" } as const;

const host = (environmentId: EnvironmentId, label: string, connected = true): BotsHost => ({
  environmentId,
  label,
  connected,
  outdated: false,
  machine: "server",
});

function rowsFor(
  sources: readonly BotFleetSource[],
  options: {
    readonly hosts?: readonly BotsHost[];
    readonly writable?: (environmentId: EnvironmentId) => boolean;
  } = {},
) {
  const view = buildBotFleet(sources, query);
  const catalogs = new Map<EnvironmentId, BotsHostCatalog>();
  for (const entry of sources) {
    if (AsyncResult.isSuccess(entry.catalog))
      catalogs.set(entry.environmentId, entry.catalog.value);
  }
  return {
    view,
    rows: buildBotRows({
      view,
      hosts: options.hosts ?? [host(hostA, "A"), host(hostB, "B"), host(hostC, "C")],
      catalogs,
      writable: options.writable ?? (() => true),
      primaryEnvironmentId: hostA,
      unknownHostLabel: "Unavailable environment",
    }),
  };
}

describe("buildBotRows", () => {
  it("lists one row per identity: a shared id joins across hosts and a shared name never does", () => {
    const { rows, view } = rowsFor([
      source({
        environmentId: hostA,
        catalog: AsyncResult.success(catalog([bot("1", "Scout")], [trigger("t-a", "1")])),
      }),
      source({ environmentId: hostB, catalog: AsyncResult.success(catalog([bot("1", "Ranger")])) }),
      source({ environmentId: hostC, catalog: AsyncResult.success(catalog([bot("2", "Scout")])) }),
    ]);

    expect(rows.map((row) => [row.name, row.installations.map((entry) => entry.label)])).toEqual([
      ["Scout", ["A", "B"]],
      ["Scout", ["C"]],
    ]);
    // The representative is the primary host's installation, so its name leads.
    expect(rows[0]!.representative.label).toBe("A");
    expect(rows[0]!.installations[0]!.triggers?.map((task) => task.id)).toEqual(["t-a"]);
    expect(rows[0]!.searchText).toContain("Ranger");
    expect(view.nameMatches).toEqual([["1", "2"]]);
  });

  it("only lets a connected, permitted host take writes, and never offers a disconnected catalog's triggers", () => {
    const { rows } = rowsFor(
      [
        source({
          environmentId: hostA,
          catalog: AsyncResult.success(catalog([bot("1", "Scout")], [trigger("t-a", "1")])),
        }),
        source({
          environmentId: hostB,
          connected: false,
          catalog: AsyncResult.success(catalog([bot("1", "Scout")], [trigger("t-b", "1")])),
        }),
      ],
      {
        hosts: [host(hostA, "A"), host(hostB, "B", false)],
        writable: (environmentId) => environmentId === hostA,
      },
    );
    const [a, b] = rows[0]!.installations;
    expect([a!.writable, b!.writable]).toEqual([true, false]);
    expect(b!.triggers).toBeUndefined();
    expect(
      rows[0]!.health.issues.map((issue) => [issue.environmentId, issue.cause]),
    ).toContainEqual([hostB, "host_stale"]);
  });

  it("reports a host still loading its first read as checking, and a failed one as unknown", () => {
    const loaded = AsyncResult.success(catalog([bot("1", "Scout")], [], 1));
    const pending = rowsFor([
      source({ environmentId: hostA, catalog: loaded, fleet: AsyncResult.initial() }),
    ]);
    expect(pending.view.hosts[0]).toMatchObject({ loading: true });
    expect(pending.rows[0]!.status).toBe("checking");

    const failed = rowsFor([
      source({
        environmentId: hostA,
        catalog: loaded,
        fleet: AsyncResult.failure(Cause.fail("timeout")),
      }),
    ]);
    expect(failed.view.hosts[0]).toMatchObject({ loading: false });
    expect(failed.rows[0]!.status).toBe("unknown");
  });

  it("reports a paused Bot as paused rather than a health problem", () => {
    const { rows } = rowsFor([
      source({
        environmentId: hostA,
        catalog: AsyncResult.success(catalog([bot("1", "Scout", { enabled: false })], [], 1)),
        fleet: AsyncResult.success(fleetRead(["1"])),
      }),
    ]);
    expect(rows[0]!.status).toBe("paused");
    expect(rows[0]!.health.issues).toEqual([]);
  });
});

describe("Run once target", () => {
  const scoutOn = (overrides: Partial<Record<EnvironmentId, Record<string, unknown>>> = {}) =>
    [hostA, hostB, hostC].map((environmentId) =>
      source({
        environmentId,
        catalog: AsyncResult.success(catalog([bot("1", "Scout", overrides[environmentId])])),
      }),
    );
  const runnableOn = (options: Parameters<typeof rowsFor>[1] = {}, sources = scoutOn()) =>
    botRunTargets(rowsFor(sources, options).rows[0]!.installations);
  const pinB = { environmentId: hostB, botId: "1" };

  it("offers only enabled installations on connected, current hosts that permit Bot commands", () => {
    expect(runnableOn().map((entry) => entry.label)).toEqual(["A", "B", "C"]);
    expect(
      runnableOn({ writable: (environmentId) => environmentId !== hostB }).map((e) => e.label),
    ).toEqual(["A", "C"]);
    expect(
      runnableOn({
        hosts: [host(hostA, "A"), host(hostB, "B"), { ...host(hostC, "C"), outdated: true }],
      }).map((entry) => entry.label),
    ).toEqual(["A", "B"]);
    expect(
      runnableOn({}, scoutOn({ [hostA]: { enabled: false } })).map((entry) => entry.label),
    ).toEqual(["B", "C"]);
  });

  it("keeps the pinned installation through a reorder and never moves to another host", () => {
    const runnable = runnableOn();
    expect(botRunTarget(runnable, pinB)?.label).toBe("B");
    expect(botRunTarget(runnable.toReversed(), pinB)?.label).toBe("B");

    const disconnected = runnableOn({
      hosts: [host(hostA, "A"), host(hostB, "B", false), host(hostC, "C")],
    });
    const revoked = runnableOn({ writable: (environmentId) => environmentId !== hostB });
    const paused = runnableOn({}, scoutOn({ [hostB]: { enabled: false } }));
    for (const remaining of [disconnected, revoked, paused]) {
      expect(remaining.length).toBe(2);
      expect(botRunTarget(remaining, pinB)).toBeUndefined();
    }
    // A host that now holds another Bot id under this identity is not the one the user chose.
    expect(botRunTarget(runnable, { environmentId: hostB, botId: "replaced" })).toBeUndefined();
    expect(botRunTarget(runnable, null)).toBeUndefined();
  });

  it("pins the first runnable installation on opening, keeps a typed assignment's pin across close and reopen", () => {
    const runnable = runnableOn();
    expect(botRunPinOnOpen(runnable, null, "")).toEqual({ environmentId: hostA, botId: "1" });
    expect(botRunPinOnOpen(runnable, pinB, "")).toEqual(pinB);

    const withoutB = runnableOn({ writable: (environmentId) => environmentId !== hostB });
    expect(botRunPinOnOpen(withoutB, pinB, "Ship the release")).toEqual(pinB);
    expect(botRunTarget(withoutB, botRunPinOnOpen(withoutB, pinB, "Ship the release"))).toBe(
      undefined,
    );
    // Nothing typed, so nothing can be misrouted: opening again starts from a runnable host.
    expect(botRunPinOnOpen(withoutB, pinB, "  ")).toEqual({ environmentId: hostA, botId: "1" });
    expect(botRunPinOnOpen([], null, "")).toBeNull();
  });
});

describe("attentionBots", () => {
  const row = (name: string, status: BotStatus, awaitingInput = 0) => ({
    name,
    status,
    health: { runs: { awaitingInput } },
  });

  it("puts a run waiting for approval first, even on a healthy Bot, and drops it once answered", () => {
    const rows = [
      row("Degraded", "degraded"),
      row("Healthy", "healthy"),
      row("Studio Mac", "healthy", 1),
      row("Blocked", "blocked"),
    ];
    expect(attentionBots(rows).map((entry) => entry.name)).toEqual([
      "Studio Mac",
      "Blocked",
      "Degraded",
    ]);
    expect(attentionBots([row("Studio Mac", "healthy", 0)]).map((entry) => entry.name)).toEqual([]);
  });
});

describe("summarizeRuns", () => {
  it("sums real buckets and never calls a narrowed view complete while the Fleet has gaps", () => {
    const { rows, view } = rowsFor([
      source({
        environmentId: hostA,
        catalog: AsyncResult.success(catalog([bot("1", "Scout")], [], 1)),
        fleet: AsyncResult.success(fleetRead(["1"])),
      }),
      source({ environmentId: hostB, catalog: AsyncResult.success(catalog([bot("9", "Old")])) }),
    ]);
    const scout = rows.filter((row) => row.logicalBotId === "1");
    expect(scout[0]!.health.runs.complete).toBe(true);

    const summary = summarizeRuns(
      scout.map((row) => row.health.runs),
      view.timeline,
      view.totals.runs.gaps,
    );
    expect(summary).toMatchObject({ total: 4, completed: 3, problems: 1, complete: false });
    expect(summary.completionRate).toBeNull();
    expect(summary.buckets).toHaveLength(24);
    expect(summary.buckets[23]).toMatchObject({ completed: 3, failed: 1 });

    const whole = summarizeRuns(
      scout.map((row) => row.health.runs),
      view.timeline,
      [],
    );
    expect(whole).toMatchObject({ complete: true, completionRate: 0.75 });
  });
});

describe("upcomingRuns", () => {
  it("lists enabled triggers soonest first, once per shared job, and skips paused installations", () => {
    const { rows } = rowsFor([
      source({
        environmentId: hostA,
        catalog: AsyncResult.success(
          catalog(
            [bot("1", "Scout"), bot("2", "Idle", { enabled: false })],
            [
              trigger("late", "1", { nextRunAt: "2026-12-20T15:00:00.000Z" }),
              trigger("soon", "1", { nextRunAt: "2026-12-20T12:30:00.000Z" }),
              trigger("off", "1", { enabled: false }),
              trigger("paused-bot", "2"),
            ],
          ),
        ),
      }),
      source({
        environmentId: hostB,
        catalog: AsyncResult.success(
          catalog(
            [bot("1", "Scout")],
            [trigger("soon", "1", { nextRunAt: "2026-12-20T12:30:00.000Z" })],
          ),
        ),
      }),
    ]);
    const triggersFor = (environmentId: EnvironmentId, botId: string) =>
      rows
        .flatMap((row) => row.installations)
        .find(
          (entry) => entry.health.environmentId === environmentId && entry.health.botId === botId,
        )?.triggers;
    expect(
      upcomingRuns(
        rows.map((row) => row.health),
        triggersFor,
      ).map((entry) => [entry.task.id, entry.environmentId]),
    ).toEqual([
      ["soon", hostA],
      ["late", hostA],
    ]);
  });
});

describe("Bots navigation state", () => {
  it("opens an Overview only with an identity, and treats anything else as the Fleet", () => {
    expect(resolveBotsView({})).toEqual({ kind: "fleet" });
    expect(resolveBotsView({ view: "manage" })).toEqual({ kind: "manage" });
    expect(resolveBotsView({ view: "bot" })).toEqual({ kind: "fleet" });
    expect(resolveBotsView({ view: "bot", logicalBotId: "1" })).toEqual({
      kind: "bot",
      logicalBotId: "1",
    });
    expect(resolveBotsView({ view: "configure" })).toEqual({ kind: "fleet" });
    expect(resolveBotsView({ view: "configure", logicalBotId: "1" })).toEqual({
      kind: "configure",
      logicalBotId: "1",
    });
  });

  it("filters Manage by status, environment and any installation's name or trigger", () => {
    const { rows } = rowsFor([
      source({
        environmentId: hostA,
        catalog: AsyncResult.success(catalog([bot("1", "Scout")], [trigger("Nightly", "1")])),
      }),
      source({ environmentId: hostB, catalog: AsyncResult.success(catalog([bot("1", "Ranger")])) }),
    ]);
    const row = rows[0]!;
    const filter = { query: "", status: "all", environmentId: null } as const;
    expect(matchesManageFilter(row, { ...filter, query: "ranger" })).toBe(true);
    expect(matchesManageFilter(row, { ...filter, query: "nightly" })).toBe(true);
    expect(matchesManageFilter(row, { ...filter, environmentId: hostC })).toBe(false);
    expect(matchesManageFilter(row, { ...filter, environmentId: hostB })).toBe(true);
    expect(matchesManageFilter(row, { ...filter, status: "paused" })).toBe(false);
  });
});

describe("Fleet while hosts load", () => {
  const loaded = AsyncResult.success(catalog([bot("1", "Scout")], [], 1));

  it("waits for a pending host before counting zeros, partial runs or an unanswered read", () => {
    const { rows, view } = rowsFor([
      source({ environmentId: hostA, catalog: loaded, fleet: AsyncResult.initial() }),
    ]);
    const loading = loadingHostIds(view);
    const summary = summarizeRuns(
      rows.map((row) => row.health.runs),
      view.timeline,
      view.totals.runs.gaps,
    );
    expect(summary.complete).toBe(false);
    expect(runsPartial(summary, rows.length, loading.size > 0)).toBe(false);
    expect(runsPartial(summary, rows.length, false)).toBe(true);
    expect(settledCount(summary.total, loading.size > 0)).toBeNull();
    expect(settledCount(0, false)).toBe(0);
    expect(settledCount(2, true)).toBe(2);
    // Without the pending set, the unanswered read would lead as "did not answer".
    expect(primaryIssue(rows[0]!.health.issues)).not.toBeNull();
    expect(primaryIssue(rows[0]!.health.issues, loading)).toBeNull();
  });

  it("asks for an update only when every live host predates run reports", () => {
    const old = AsyncResult.success(catalog([bot("1", "Scout")]));
    // Neither host reports a version, but neither is live to prove it needs one.
    const disconnected = rowsFor([
      source({ environmentId: hostA, connected: false, catalog: AsyncResult.initial() }),
      source({ environmentId: hostB, connected: false, catalog: old }),
    ]).view;
    expect(disconnected.hosts.every((entry) => entry.fleetVersion === null)).toBe(true);
    expect(fleetNeedsUpdate(disconnected.hosts)).toBe(false);

    const liveOld = rowsFor([
      source({ environmentId: hostA, catalog: old }),
      source({ environmentId: hostB, connected: false, catalog: AsyncResult.initial() }),
    ]).view;
    expect(fleetNeedsUpdate(liveOld.hosts)).toBe(true);

    const mixed = rowsFor([
      source({ environmentId: hostA, catalog: old }),
      source({
        environmentId: hostB,
        catalog: loaded,
        fleet: AsyncResult.success(fleetRead(["1"])),
      }),
    ]).view;
    expect(fleetNeedsUpdate(mixed.hosts)).toBe(false);
  });

  it("reads a host's link from its connection phase, enablement and server config", () => {
    const link = (phase: EnvironmentConnectionPhase, serverConfig: unknown = {}, enabled = true) =>
      botsHostLink({ entry: { enabled }, connection: { phase }, serverConfig });
    expect(link("connected")).toBe("ready");
    expect(link("connected", null)).toBe("connecting");
    expect(link("connecting", null)).toBe("connecting");
    expect(link("reconnecting", null)).toBe("reconnecting");
    for (const phase of ["available", "offline", "error", "unsupported"] as const)
      expect(link(phase, null)).toBe("settled");
    expect(link("connecting", null, false)).toBe("settled");
  });

  it("calls an Overview's Bot unavailable only once every host has settled", () => {
    // Both hosts are not connected, so the Fleet itself has nothing pending.
    const offline = rowsFor([
      source({ environmentId: hostA, connected: false, catalog: AsyncResult.initial() }),
      source({ environmentId: hostB, connected: false, catalog: AsyncResult.initial() }),
    ]);
    expect(offline.rows).toEqual([]);
    expect(offline.view.hosts.some((entry) => entry.loading)).toBe(false);
    expect(overviewFallback(offline.view, ["settled", "settled"], true)).toBe("unavailable");
    // Starting up: the environment list or a first connection has not answered yet.
    expect(overviewFallback(offline.view, [], false)).toBe("loading");
    expect(overviewFallback(offline.view, ["connecting", "settled"], true)).toBe("loading");
    // Retrying after a failure may never end, so it is neutral rather than a spinner.
    expect(overviewFallback(offline.view, ["reconnecting", "settled"], true)).toBe("reconnecting");

    const pending = rowsFor([source({ environmentId: hostA, catalog: AsyncResult.initial() })]);
    expect(overviewFallback(pending.view, ["ready"], true)).toBe("loading");

    // A connected host that answered without the Bot settles it, whatever the scope filters.
    const answered = rowsFor([
      source({
        environmentId: hostA,
        catalog: AsyncResult.success(catalog([bot("1", "Scout")], [], 1)),
        fleet: AsyncResult.success(fleetRead(["1"])),
      }),
    ]);
    expect(answered.rows.some((row) => row.logicalBotId === "gone")).toBe(false);
    expect(overviewFallback(answered.view, ["ready"], true)).toBe("unavailable");
  });
});

describe("Environment list readiness before primary discovery", () => {
  const primary = { entry: { target: { _tag: "PrimaryConnectionTarget" } } };
  const remote = { entry: { target: { _tag: "BearerConnectionTarget" } } };

  it("waits on desktop until the primary is discovered, even with offline remotes listed", () => {
    const desktop = (catalogReady: boolean, environments: Array<typeof primary>) =>
      botsEnvironmentsSettled({ catalogReady, expectsPrimary: true, environments });
    expect(desktop(false, [primary])).toBe(false);
    // Ready but primary not yet discovered: empty or remote-only lists cannot prove absence.
    expect(desktop(true, [])).toBe(false);
    expect(desktop(true, [remote])).toBe(false);
    expect(desktop(true, [remote, primary])).toBe(true);
    expect(desktop(true, [primary])).toBe(true);

    // The Overview stays loading instead of calling an offline remote's Bot removed.
    const offline = rowsFor([
      source({ environmentId: hostB, connected: false, catalog: AsyncResult.initial() }),
    ]);
    expect(overviewFallback(offline.view, ["settled"], desktop(true, [remote]))).toBe("loading");
    expect(overviewFallback(offline.view, ["settled"], desktop(true, [remote, primary]))).toBe(
      "unavailable",
    );
  });

  it("reads the global list, so a scope filter that hides the primary still settles", () => {
    // Settings scoped to the remote only: its filtered list lacks the primary, the global one does not.
    expect(
      botsEnvironmentsSettled({
        catalogReady: true,
        expectsPrimary: true,
        environments: [primary, remote],
      }),
    ).toBe(true);
  });

  it("never waits for a primary on hosted or local-disabled clients", () => {
    const hosted = (environments: Array<typeof primary>) =>
      botsEnvironmentsSettled({ catalogReady: true, expectsPrimary: false, environments });
    // Settled empty and remote-only lists keep their empty and unavailable states.
    expect(hosted([])).toBe(true);
    expect(hosted([remote])).toBe(true);
    expect(
      botsEnvironmentsSettled({ catalogReady: false, expectsPrimary: false, environments: [] }),
    ).toBe(false);
  });
});

describe("Manage filter across scope changes", () => {
  it("drops an environment that left the scope, or the only one left, so controls and rows agree", () => {
    const { rows } = rowsFor([
      source({ environmentId: hostA, catalog: AsyncResult.success(catalog([bot("1", "Scout")])) }),
      source({ environmentId: hostB, catalog: AsyncResult.success(catalog([bot("2", "Ranger")])) }),
    ]);
    const stored = { query: "", status: "all", environmentId: hostC } as const;
    const shown = (hosts: readonly BotsHost[]) => {
      const filter = effectiveManageFilter(stored, hosts);
      return {
        environmentId: filter.environmentId,
        rows: rows.filter((row) => matchesManageFilter(row, filter)).map((row) => row.name),
      };
    };

    expect(shown([host(hostA, "A"), host(hostB, "B")])).toEqual({
      environmentId: null,
      rows: ["Ranger", "Scout"],
    });
    expect(shown([host(hostA, "A"), host(hostB, "B"), host(hostC, "C")])).toEqual({
      environmentId: hostC,
      rows: [],
    });
    const onlyB = { ...stored, environmentId: hostB };
    expect(effectiveManageFilter(onlyB, [host(hostB, "B")]).environmentId).toBeNull();
    expect(effectiveManageFilter(onlyB, [host(hostA, "A"), host(hostB, "B")])).toBe(onlyB);
  });
});

it("keeps running, unverified and denied installations out of removal choices", () => {
  const { rows } = rowsFor([
    source({
      environmentId: hostA,
      catalog: AsyncResult.success(catalog([bot("1", "Scout")], [], 1)),
    }),
  ]);
  const row = rows[0]!;
  const entry = row.installations[0]!;
  const host = { environmentId: hostA, connected: true, canMutate: true, mutationVersion: 1 };
  expect(removalChoices(row, [host]).writable).toEqual([entry]);
  expect(removalChoices(row, [{ ...host, canMutate: false }]).kept).toEqual([entry]);
  const unknown = { ...host, mutationVersion: null };
  expect(removalChoices(row, [unknown]).kept).toEqual([entry]);
  const legacy = { ...unknown, legacy: true as const };
  expect(removalChoices(row, [legacy]).writable).toEqual([entry]);
  const running = {
    ...entry,
    health: { ...entry.health, runs: { ...entry.health.runs, active: 1 } },
  };
  for (const destination of [host, legacy]) {
    expect(removalChoices({ ...row, installations: [running] }, [destination]).writable).toEqual(
      [],
    );
  }
});
