import { buildBotFleet } from "@t3tools/client-runtime/bot-fleet";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../../i18n/messages";
import {
  botDisplayStatus,
  botFleetChartBuckets,
  botFleetChartLabelIndices,
  botFleetChartScale,
  botFleetCoverageNotes,
  botFleetEnvironments,
  botFleetRecentResults,
  botFleetSchedule,
  botIssueSummary,
  botManageRows,
  botStatusCounts,
  botsNeedingAttention,
  loadingHosts,
  primaryIssue,
} from "./botFleetPresentation";
import {
  air,
  catalog,
  counts,
  evidence,
  fleetRead,
  hostLabel,
  mini,
  old,
  source,
  task,
} from "./botFleet.fixtures";

describe("Fleet loading", () => {
  it("shows a mirror waiting on its first read as checking, never as an unknown warning", () => {
    const view = buildBotFleet(
      [
        source({
          environmentId: mini,
          catalog: AsyncResult.success(
            catalog([{ id: "scout-mini", name: "Scout", logicalBotId: "scout" }]),
          ),
          fleet: AsyncResult.success(
            fleetRead("7d", [
              { botId: "scout-mini", logicalBotId: "scout", totals: counts({ completed: 2 }) },
            ]),
          ),
        }),
        source({
          environmentId: air,
          catalog: AsyncResult.success(
            catalog([{ id: "scout-air", name: "Scout", logicalBotId: "scout" }]),
          ),
          fleet: AsyncResult.initial(true),
        }),
      ],
      { window: "7d", timeZone: "UTC" },
    );
    const loading = loadingHosts(view);
    expect([...loading]).toEqual([air]);
    const [scout] = view.bots;
    expect(scout!.state).toBe("unknown");
    expect(botDisplayStatus(scout!, loading)).toBe("loading");
    expect(primaryIssue(scout!, loading)).toBeNull();
    expect(botsNeedingAttention(view)).toEqual([]);
    expect(botStatusCounts(view)).toMatchObject({ loading: 1, unknown: 0 });
    // The pending host is not reported as unable to answer.
    expect(botFleetCoverageNotes(view, hostLabel, m)).toEqual([]);
  });

  it("keeps the last answer out after a failed refresh and says which host could not report", () => {
    const done = AsyncResult.success(fleetRead("7d", [{ botId: "scout" }]));
    const view = buildBotFleet(
      [
        source({
          environmentId: mini,
          catalog: AsyncResult.success(catalog([{ id: "scout", name: "Scout" }])),
          fleet: AsyncResult.failure(Cause.fail("timeout"), { previousSuccess: Option.some(done) }),
        }),
      ],
      { window: "7d", timeZone: "UTC" },
    );
    const loading = loadingHosts(view);
    expect(loading.size).toBe(0);
    const [scout] = view.bots;
    expect(botDisplayStatus(scout!, loading)).toBe("unknown");
    expect(botIssueSummary(primaryIssue(scout!, loading)!, hostLabel, m)).toBe(
      "Mac mini has not reported this Bot's runs",
    );
    expect(botFleetCoverageNotes(view, hostLabel, m)).toContain(
      "A host could not report runs for this window.",
    );
    expect(botFleetChartBuckets(view.timeline, view.totals.runs)).toEqual([]);
  });

  it("names an older host that cannot report runs instead of counting it as zero", () => {
    const view = buildBotFleet(
      [
        source({
          environmentId: old,
          catalog: AsyncResult.success(catalog([{ id: "legacy", name: "Legacy" }], [], null)),
        }),
      ],
      { window: "24h", timeZone: "UTC" },
    );
    const loading = loadingHosts(view);
    const [legacy] = view.bots;
    expect(botIssueSummary(primaryIssue(legacy!, loading)!, hostLabel, m)).toBe(
      "Update Old box to see this Bot's runs",
    );
    expect(botFleetCoverageNotes(view, hostLabel, m)).toEqual([
      "Update Old box to include its runs.",
    ]);
  });
});

describe("Fleet health", () => {
  const view = buildBotFleet(
    [
      source({
        environmentId: mini,
        catalog: AsyncResult.success(
          catalog(
            [
              { id: "deploy", name: "Deploy" },
              { id: "digest", name: "Digest", enabled: false },
              { id: "triage", name: "Triage" },
            ],
            [
              task("nightly", "deploy", { nextRunAt: "2026-12-20T18:00:00.000Z" }),
              task("hourly", "triage", { nextRunAt: "2026-12-20T13:00:00.000Z" }),
              task("weekly", "digest", { nextRunAt: "2026-12-21T09:00:00.000Z" }),
            ],
          ),
        ),
        fleet: AsyncResult.success(
          fleetRead("7d", [
            {
              botId: "deploy",
              totals: counts({ completed: 4, failed: 1 }),
              buckets: [
                { index: 5, ...counts({ completed: 3 }) },
                { index: 6, ...counts({ completed: 1, failed: 1 }) },
              ],
              latest: evidence("failed", "2026-12-20T10:00:00.000Z", "nightly"),
              lastProblem: evidence("failed", "2026-12-20T10:00:00.000Z", "nightly"),
            },
            { botId: "digest", enabled: false },
            {
              botId: "triage",
              active: 1,
              totals: counts({ completed: 2 }),
              buckets: [{ index: 6, ...counts({ completed: 2 }) }],
              latest: evidence("completed", "2026-12-20T11:00:00.000Z", "hourly"),
            },
          ]),
        ),
      }),
    ],
    { window: "7d", timeZone: "UTC" },
  );
  const loading = loadingHosts(view);
  const byName = (name: string) =>
    view.bots.find((bot) => bot.installations[0]!.bot.name === name)!;

  it("reports paused beside health and lists only confirmed problems for attention", () => {
    expect(botDisplayStatus(byName("Digest"), loading)).toBe("paused");
    expect(botDisplayStatus(byName("Deploy"), loading)).toBe("degraded");
    expect(botDisplayStatus(byName("Triage"), loading)).toBe("healthy");
    expect(botStatusCounts(view)).toMatchObject({ healthy: 1, degraded: 1, paused: 1, unknown: 0 });
    expect(botsNeedingAttention(view).map((bot) => bot.logicalBotId)).toEqual(["deploy"]);
    expect(botIssueSummary(primaryIssue(byName("Deploy"), loading)!, hostLabel, m)).toBe(
      "Last run failed on Mac mini",
    );
  });

  it("charts every bucket of the window from the shared buckets", () => {
    const buckets = botFleetChartBuckets(view.timeline, view.totals.runs);
    expect(buckets).toHaveLength(7);
    expect(buckets.map((bucket) => bucket.total)).toEqual([0, 0, 0, 0, 0, 3, 4]);
    expect(buckets[6]).toMatchObject({ completed: 3, problems: 1, stopped: 0 });
    expect(botFleetChartScale(buckets)).toBe(4);
    expect([...botFleetChartLabelIndices(7)]).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect([...botFleetChartLabelIndices(30)]).toEqual([0, 6, 12, 18, 24, 29]);
  });

  it("orders running Bots first, then the soonest next runs, skipping paused Bots", () => {
    const catalogs = new Map([
      [
        mini,
        Option.getOrThrow(
          AsyncResult.value(
            AsyncResult.success(
              catalog(
                [
                  { id: "deploy", name: "Deploy" },
                  { id: "digest", name: "Digest", enabled: false },
                  { id: "triage", name: "Triage" },
                ],
                [
                  task("nightly", "deploy", { nextRunAt: "2026-12-20T18:00:00.000Z" }),
                  task("hourly", "triage", { nextRunAt: "2026-12-20T13:00:00.000Z" }),
                  task("weekly", "digest", { nextRunAt: "2026-12-21T09:00:00.000Z" }),
                ],
              ),
            ),
          ),
        ),
      ],
    ]);
    expect(
      botFleetSchedule(view, catalogs).map((entry) => [entry.logicalBotId, entry.kind, entry.at]),
    ).toEqual([
      ["triage", "running", null],
      ["deploy", "next", "2026-12-20T18:00:00.000Z"],
    ]);
  });

  it("lists recent results newest first from the Fleet read alone", () => {
    expect(
      botFleetRecentResults(view).map((entry) => [entry.bot.logicalBotId, entry.evidence.outcome]),
    ).toEqual([
      ["triage", "completed"],
      ["deploy", "failed"],
    ]);
  });
});

describe("Manage", () => {
  const view = buildBotFleet(
    [
      source({
        environmentId: mini,
        catalog: AsyncResult.success(
          catalog([
            { id: "scout-mini", name: "Scout", logicalBotId: "scout" },
            { id: "helper", name: "Scout" },
          ]),
        ),
        fleet: AsyncResult.success(
          fleetRead("24h", [{ botId: "scout-mini", logicalBotId: "scout" }, { botId: "helper" }]),
        ),
      }),
      source({
        environmentId: air,
        catalog: AsyncResult.success(
          catalog([{ id: "scout-air", name: "Scout (laptop)", logicalBotId: "scout" }]),
        ),
        fleet: AsyncResult.success(
          fleetRead("24h", [{ botId: "scout-air", logicalBotId: "scout" }]),
        ),
      }),
    ],
    { window: "24h", timeZone: "UTC" },
  );
  const rows = (filters: Partial<Parameters<typeof botManageRows>[1]> = {}) =>
    botManageRows(
      view,
      { query: "", status: null, environmentId: null, ...filters },
      hostLabel,
      "en",
    ).map((bot) => bot.logicalBotId);

  it("shows a confirmed mirror once and keeps a same-name Bot with another identity apart", () => {
    expect(rows()).toEqual(["helper", "scout"]);
    expect(view.nameMatches).toEqual([["helper", "scout"]]);
  });

  it("filters by an explicit host and searches names and environment labels", () => {
    expect(rows({ environmentId: air })).toEqual(["scout"]);
    expect(rows({ query: "laptop" })).toEqual(["scout"]);
    expect(rows({ query: "macbook" })).toEqual(["scout"]);
    expect(rows({ status: "degraded" })).toEqual([]);
  });
});

describe("Fleet scope", () => {
  it("reads every enabled saved host, stale when disconnected, unless the scope names some", () => {
    const environments = [
      { environmentId: mini, enabled: true, connected: true },
      { environmentId: air, enabled: true, connected: false },
      { environmentId: old, enabled: false, connected: true },
    ];
    expect(botFleetEnvironments(environments, null)).toEqual([
      { environmentId: air, connected: false },
      { environmentId: mini, connected: true },
    ]);
    expect(botFleetEnvironments(environments, new Set([mini]))).toEqual([
      { environmentId: mini, connected: true },
    ]);
  });
});
