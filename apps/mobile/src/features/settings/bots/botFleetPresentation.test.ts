import { buildBotFleet } from "@t3tools/client-runtime/bot-fleet";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import { mSource } from "gt-react-native";
import {
  botFleetRowNarrow,
  botCatalogsPending,
  botCreatableEnvironmentIds,
  botDisplayStatus,
  createBotCommandAccessAtom,
  botFleetChartBuckets,
  botFleetChartLabelIndices,
  botFleetChartScale,
  botFleetCoverageNotes,
  botFleetEnvironments,
  botFleetRecentResults,
  botFleetSchedule,
  botGroupEditable,
  botInstallationActions,
  botIssueSummary,
  botManageRows,
  botRunTarget,
  botRunTargets,
  botRunsPending,
  botStatusCounts,
  botsNeedingAttention,
  loadingHosts,
  primaryIssue,
  scopeBotFleetCatalogs,
} from "./botFleetPresentation";
import {
  AT,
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
    expect(botFleetCoverageNotes(view, hostLabel, mSource)).toEqual([]);
  });

  it("waits on a pending host before calling the Fleet empty when another host is disconnected", () => {
    const disconnected = source({ environmentId: mini, connected: false });
    const view = buildBotFleet([disconnected, source({ environmentId: air })], {
      window: "7d",
      timeZone: "UTC",
    });
    expect(view.bots).toEqual([]);
    expect(botCatalogsPending(view)).toBe(true);
    expect(botRunsPending(view)).toBe(true);

    const settled = buildBotFleet(
      [
        disconnected,
        source({
          environmentId: air,
          catalog: AsyncResult.success(catalog([])),
          fleet: AsyncResult.success(fleetRead("7d", [])),
        }),
      ],
      { window: "7d", timeZone: "UTC" },
    );
    expect(settled.bots).toEqual([]);
    expect(botCatalogsPending(settled)).toBe(false);
    expect(botRunsPending(settled)).toBe(false);
  });

  it("holds run reliability only for Bots whose hosts still owe the new window", () => {
    const view = buildBotFleet(
      [
        source({
          environmentId: mini,
          catalog: AsyncResult.success(catalog([{ id: "digest", name: "Digest" }])),
          fleet: AsyncResult.success(fleetRead("7d", [{ botId: "digest" }])),
        }),
        source({
          environmentId: air,
          catalog: AsyncResult.success(catalog([{ id: "scout", name: "Scout" }])),
          fleet: AsyncResult.success(fleetRead("24h", [{ botId: "scout" }]), { waiting: true }),
        }),
      ],
      { window: "7d", timeZone: "UTC" },
    );
    const byId = (id: string) => view.bots.find((bot) => bot.logicalBotId === id)!;
    expect(botCatalogsPending(view)).toBe(false);
    expect(botRunsPending(view)).toBe(true);
    expect(botRunsPending(view, byId("scout"))).toBe(true);
    expect(botRunsPending(view, byId("digest"))).toBe(false);
    expect(byId("digest").runs.complete).toBe(true);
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
    expect(botIssueSummary(primaryIssue(scout!, loading)!, hostLabel, mSource)).toBe(
      "Mac mini has not reported this Bot's runs",
    );
    expect(botFleetCoverageNotes(view, hostLabel, mSource)).toContain(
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
    expect(botIssueSummary(primaryIssue(legacy!, loading)!, hostLabel, mSource)).toBe(
      "Update Old box to see this Bot's runs",
    );
    expect(botFleetCoverageNotes(view, hostLabel, mSource)).toEqual([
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
    expect(botIssueSummary(primaryIssue(byName("Deploy"), loading)!, hostLabel, mSource)).toBe(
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

  it("shows a run held by an approval as needing attention and waiting, not running", () => {
    const held = buildBotFleet(
      [
        source({
          environmentId: mini,
          catalog: AsyncResult.success(
            catalog([{ id: "triage", name: "Triage" }], [task("hourly", "triage")]),
          ),
          fleet: AsyncResult.success(
            fleetRead("7d", [{ botId: "triage", active: 1, awaitingInput: 1 }]),
          ),
        }),
      ],
      { window: "7d", timeZone: "UTC" },
    );
    expect(botsNeedingAttention(held).map((bot) => bot.logicalBotId)).toEqual(["triage"]);
    expect(botFleetSchedule(held, new Map()).map((entry) => entry.kind)).toEqual(["awaiting"]);
    // The approval is answered: the run goes on, and attention clears.
    expect(botsNeedingAttention(view)).not.toContainEqual(
      expect.objectContaining({ logicalBotId: "triage" }),
    );
    expect(botFleetSchedule(view, new Map()).map((entry) => entry.kind)).toEqual(["running"]);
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

  it("combines same-name Bots on different environments into one entry a filter keeps whole", () => {
    const cleanup = [
      ["cleanup-1", mini],
      ["cleanup-2", air],
      ["cleanup-3", old],
    ] as const;
    const separate = buildBotFleet(
      cleanup.map(([id, environmentId]) =>
        source({
          environmentId,
          catalog: AsyncResult.success(catalog([{ id, name: "Disk Cleanup" }])),
          fleet: AsyncResult.success(fleetRead("24h", [{ botId: id }])),
        }),
      ),
      { window: "24h", timeZone: "UTC" },
    );
    for (const environmentId of [null, air]) {
      const entries = botManageRows(
        separate,
        { query: "disk", status: null, environmentId },
        hostLabel,
        "en",
      );
      expect(entries.map((bot) => bot.installations.map((entry) => entry.botId).sort())).toEqual([
        ["cleanup-1", "cleanup-2", "cleanup-3"],
      ]);
    }
  });

  it("edits a group only while at least one of its environments can be edited", () => {
    const group = [{ environmentId: mini }, { environmentId: air }];
    const access = { connected: () => true, outdated: () => false, canCommand: () => true };
    const only = (host: string) => (environmentId: string) => environmentId === host;
    expect(botGroupEditable(group, { ...access, canCommand: only(air) })).toBe(true);
    expect(botGroupEditable(group, { ...access, canCommand: () => false })).toBe(false);
    expect(botGroupEditable(group, { ...access, outdated: () => true })).toBe(false);
    expect(
      botGroupEditable(group, { ...access, connected: only(mini), canCommand: only(air) }),
    ).toBe(false);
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
    expect(botFleetEnvironments(environments, null, null)).toEqual([
      { environmentId: air, connected: false },
      { environmentId: mini, connected: true },
    ]);
    expect(botFleetEnvironments(environments, new Set([mini]), null)).toEqual([
      { environmentId: mini, connected: true },
    ]);
  });

  const hosts = [
    { environmentId: mini, enabled: true, connected: true },
    { environmentId: air, enabled: true, connected: false },
    { environmentId: old, enabled: true, connected: true },
  ];
  const member = (environmentId: typeof mini, id: string) => ({ project: { environmentId, id } });
  const standalone = (id: string, projectId: string) => {
    const { botId: _botId, ...rest } = task(id, "unused", { projectId });
    return rest as ReturnType<typeof task>;
  };

  it("keeps only hosts holding the chosen project, each with its own project ids", () => {
    const project = {
      members: [member(mini, "app-mini"), member(mini, "app-fork"), member(air, "app-air")],
    };
    expect(botFleetEnvironments(hosts, null, project)).toEqual([
      { environmentId: air, connected: false, projectIds: ["app-air"] },
      { environmentId: mini, connected: true, projectIds: ["app-mini", "app-fork"] },
    ]);
    expect(botFleetEnvironments(hosts, new Set([mini, old]), project)).toEqual([
      { environmentId: mini, connected: true, projectIds: ["app-mini", "app-fork"] },
    ]);
  });

  it("shows nothing for a chosen project whose group is gone, and omits project ids when none is chosen", () => {
    expect(botFleetEnvironments(hosts, null, undefined)).toEqual([]);
    const unfiltered = botFleetEnvironments(hosts, null, null);
    expect(unfiltered.map((entry) => entry.environmentId)).toEqual([air, mini, old]);
    expect(unfiltered.some((entry) => "projectIds" in entry)).toBe(false);
  });

  it("narrows health, totals, Manage and Now & next to the chosen project across hosts", () => {
    const catalogs = new Map([
      [
        mini,
        catalog(
          [
            { id: "scout-mini", name: "Scout", logicalBotId: "scout", projectId: "app" },
            { id: "janitor", name: "Janitor", projectId: "infra" },
          ],
          [
            task("scout-nightly", "scout-mini", { nextRunAt: "2026-12-20T18:00:00.000Z" }),
            task("janitor-hourly", "janitor", { nextRunAt: "2026-12-20T13:00:00.000Z" }),
          ],
        ),
      ],
      [
        air,
        catalog([{ id: "scout-air", name: "Scout", logicalBotId: "scout", projectId: "app-air" }]),
      ],
      [old, catalog([{ id: "sweeper", name: "Sweeper", projectId: "infra" }])],
    ]);
    const reads = new Map([
      [
        mini,
        fleetRead("7d", [
          { botId: "scout-mini", logicalBotId: "scout", totals: counts({ completed: 3 }) },
          { botId: "janitor", totals: counts({ failed: 2 }), lastProblem: evidence("failed", AT) },
        ]),
      ],
      [air, fleetRead("7d", [{ botId: "scout-air", logicalBotId: "scout" }])],
      [old, fleetRead("7d", [{ botId: "sweeper" }])],
    ]);
    const viewFor = (environments: ReturnType<typeof botFleetEnvironments>) =>
      buildBotFleet(
        environments.map((entry) =>
          source({
            ...entry,
            catalog: AsyncResult.success(catalogs.get(entry.environmentId)!),
            fleet: AsyncResult.success(reads.get(entry.environmentId)!),
          }),
        ),
        { window: "7d", timeZone: "UTC" },
      );
    const all = hosts.map((entry) => ({ ...entry, connected: true }));
    const project = { members: [member(mini, "app"), member(air, "app-air")] };

    const scopedEnvironments = botFleetEnvironments(all, null, project);
    const scoped = viewFor(scopedEnvironments);
    expect(scoped.hosts.map((host) => host.environmentId)).toEqual([air, mini]);
    expect(scoped.bots.map((bot) => bot.logicalBotId)).toEqual(["scout"]);
    expect(scoped.bots[0]!.installations.map((entry) => entry.botId).toSorted()).toEqual([
      "scout-air",
      "scout-mini",
    ]);
    expect(scoped.totals.bots).toBe(1);
    expect(scoped.totals.runs.failed).toBe(0);
    expect(botsNeedingAttention(scoped)).toEqual([]);
    expect(
      botManageRows(scoped, { query: "", status: null, environmentId: null }, hostLabel, "en").map(
        (bot) => bot.logicalBotId,
      ),
    ).toEqual(["scout"]);
    expect(
      botFleetSchedule(scoped, scopeBotFleetCatalogs(catalogs, scopedEnvironments)).map((entry) => [
        entry.logicalBotId,
        entry.at,
      ]),
    ).toEqual([["scout", "2026-12-20T18:00:00.000Z"]]);

    const everything = viewFor(botFleetEnvironments(all, null, null));
    expect(everything.bots.map((bot) => bot.logicalBotId).toSorted()).toEqual([
      "janitor",
      "scout",
      "sweeper",
    ]);
    expect(everything.totals.runs.failed).toBe(2);
    expect(botsNeedingAttention(everything).map((bot) => bot.logicalBotId)).toEqual(["janitor"]);
  });

  it("cuts reused catalogs to the project filter so no other Bot or task leaks through", () => {
    const shared = catalog(
      [
        { id: "scout", name: "Scout", projectId: "app" },
        { id: "janitor", name: "Janitor", projectId: "infra" },
      ],
      [
        task("scout-nightly", "scout", { projectId: "infra" }),
        task("janitor-nightly", "janitor", { projectId: "app" }),
        standalone("app-standalone", "app"),
        standalone("infra-standalone", "infra"),
      ],
    );
    const elsewhere = catalog([{ id: "scout-air", name: "Scout", projectId: "app" }]);
    const catalogs = new Map([
      [mini, shared],
      [air, elsewhere],
    ]);

    const scoped = scopeBotFleetCatalogs(catalogs, [
      { environmentId: mini, connected: true, projectIds: ["app"] },
    ]);
    expect([...scoped.keys()]).toEqual([mini]);
    const cut = scoped.get(mini)!;
    expect(cut.bots?.map((bot) => bot.id)).toEqual(["scout"]);
    expect(cut.botIdentities?.map((identity) => identity.botId)).toEqual(["scout"]);
    expect(cut.tasks.map((entry) => entry.id)).toEqual(["scout-nightly", "app-standalone"]);

    const unfiltered = [
      { environmentId: mini, connected: true },
      { environmentId: air, connected: false },
    ];
    expect(scopeBotFleetCatalogs(catalogs, unfiltered)).toBe(catalogs);
  });
});

describe("Bot access", () => {
  const hosts = [
    { environmentId: air, enabled: true, connected: true },
    { environmentId: mini, enabled: true, connected: true },
    { environmentId: old, enabled: true, connected: false },
  ];

  it("offers New Bot only on connected, in-scope hosts that grant Bot commands", () => {
    const everywhere = botFleetEnvironments(hosts, null, null);
    expect(botCreatableEnvironmentIds(everywhere, new Set([mini, old]))).toEqual([mini]);
    expect(botCreatableEnvironmentIds(everywhere, new Set())).toEqual([]);
    expect(
      botCreatableEnvironmentIds(
        botFleetEnvironments(hosts, new Set([air]), null),
        new Set([mini]),
      ),
    ).toEqual([]);
  });

  it("follows each host's live Bot command grant without reading hosts outside the scope", () => {
    const grants = new Map([
      [mini, Atom.make(true)],
      [air, Atom.make(false)],
      [old, Atom.make(true)],
    ]);
    const asked: string[] = [];
    const access = createBotCommandAccessAtom({
      botCommand: {
        permissionAtom: (environmentId) => {
          asked.push(environmentId);
          return grants.get(environmentId)!;
        },
      },
    });
    const registry = AtomRegistry.make();
    const key = [air, mini].join(",");
    const unmount = registry.mount(access(key));
    expect([...registry.get(access(key))]).toEqual([mini]);
    registry.set(grants.get(air)!, true);
    registry.set(grants.get(mini)!, false);
    expect([...registry.get(access(key))]).toEqual([air]);
    expect(asked).not.toContain(old);
    unmount();
    registry.dispose();
  });

  it("gates Bot changes and trigger edits on their own grants and keeps viewing open", () => {
    const live = { connected: true, outdated: false };
    expect(botInstallationActions({ ...live, canCommand: false, canEditTriggers: true })).toEqual({
      changeBot: false,
      editTriggers: true,
      history: true,
      notice: "denied",
    });
    expect(botInstallationActions({ ...live, canCommand: true, canEditTriggers: false })).toEqual({
      changeBot: true,
      editTriggers: false,
      history: true,
      notice: null,
    });
    expect(botInstallationActions({ ...live, canCommand: false, canEditTriggers: false })).toEqual({
      changeBot: false,
      editTriggers: false,
      history: true,
      notice: "denied",
    });
  });

  it("allows no writes on a disconnected or outdated host even with every grant", () => {
    const granted = { canCommand: true, canEditTriggers: true };
    expect(botInstallationActions({ ...granted, connected: false, outdated: false })).toEqual({
      changeBot: false,
      editTriggers: false,
      history: false,
      notice: "offline",
    });
    expect(botInstallationActions({ ...granted, connected: true, outdated: true })).toEqual({
      changeBot: false,
      editTriggers: false,
      history: true,
      notice: "outdated",
    });
  });
});

describe("Run once target", () => {
  const install = (environmentId: typeof mini, botId: string, paused = false) => ({
    environmentId,
    botId,
    paused,
  });
  const reachable = new Set([mini, air, old]);
  const granted = new Set([mini, air, old]);
  const outdated = new Set<typeof mini>();
  const access = {
    connected: (id: typeof mini) => reachable.has(id),
    outdated: (id: typeof mini) => outdated.has(id),
    canCommand: (id: typeof mini) => granted.has(id),
  };

  it("offers only unpaused installations on connected, current hosts that grant Bot commands", () => {
    const installations = [
      install(mini, "deploy"),
      install(air, "deploy-air"),
      install(old, "deploy-old"),
      install(mini, "paused", true),
    ];
    expect(botRunTargets(installations, access)).toEqual(installations.slice(0, 3));
    expect(
      botRunTargets(installations, { ...access, outdated: (id) => id === old }).map(
        (entry) => entry.environmentId,
      ),
    ).toEqual([mini, air]);
    expect(
      botRunTargets(installations, { ...access, connected: (id) => id !== air }).map(
        (entry) => entry.environmentId,
      ),
    ).toEqual([mini, old]);
    expect(
      botRunTargets(installations, { ...access, canCommand: (id) => id === mini }).map(
        (entry) => entry.botId,
      ),
    ).toEqual(["deploy"]);
  });

  it("follows the pinned installation through a reorder and never falls back when it goes", () => {
    const pinned = { environmentId: air, botId: "deploy-air" };
    const first = [install(mini, "deploy"), install(air, "deploy-air")];
    expect(botRunTarget(first, pinned)?.environmentId).toBe(air);
    expect(botRunTarget([...first].reverse(), pinned)?.environmentId).toBe(air);

    const revoked = botRunTargets(first, { ...access, canCommand: (id) => id !== air });
    expect(botRunTarget(revoked, pinned)).toBeUndefined();
    const disconnected = botRunTargets(first, { ...access, connected: (id) => id !== air });
    expect(botRunTarget(disconnected, pinned)).toBeUndefined();
    const paused = botRunTargets(
      [install(mini, "deploy"), install(air, "deploy-air", true)],
      access,
    );
    expect(botRunTarget(paused, pinned)).toBeUndefined();
    expect(botRunTarget([install(mini, "deploy"), install(air, "other")], pinned)).toBeUndefined();
    expect(botRunTarget(first, null)).toBeUndefined();
  });

  it("runs on the same installation when it returns, or on the one the user picks again", () => {
    const pinned = { environmentId: air, botId: "deploy-air" };
    const back = [install(old, "deploy-old"), install(air, "deploy-air"), install(mini, "deploy")];
    expect(botRunTarget(back, pinned)).toEqual(install(air, "deploy-air"));
    const picked = back[0]!;
    expect(
      botRunTarget(back, { environmentId: picked.environmentId, botId: picked.botId }),
    ).toEqual(install(old, "deploy-old"));
  });
});

describe("botFleetRowNarrow", () => {
  it("stacks rows in a Fold split pane and keeps them inline in a wide pane or before layout", () => {
    expect(botFleetRowNarrow(340)).toBe(true);
    expect(botFleetRowNarrow(600)).toBe(false);
    expect(botFleetRowNarrow(null)).toBe(false);
  });
});
