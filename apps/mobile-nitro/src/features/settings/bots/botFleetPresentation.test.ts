import { buildBotFleet, type BotFleetSource } from "@t3tools/client-runtime/bot-fleet";
import {
  BotFleetResult,
  EnvironmentId,
  ScheduledTaskListResult,
  type BotFleetWindow,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { mFallback } from "gt-i18n";

import {
  botChartAxisLabels,
  botChartBars,
  botFleetHostGap,
  botsNeedingAttention,
  buildBotFleetRows,
  countBotRowStates,
  filterBotRows,
  installationRowState,
  loadingBotFleetHosts,
  scopeBotFleetEnvironments,
  scopeBotFleetTargets,
  type BotFleetEnvironment,
} from "./botFleetPresentation.logic.ts";

const air = EnvironmentId.make("env-air");
const mini = EnvironmentId.make("env-mini");
const old = EnvironmentId.make("env-old");
const AT = "2026-12-20T12:00:00.000Z";
const environments: BotFleetEnvironment[] = [
  { environmentId: air, label: "MacBook Air", connected: true },
  { environmentId: mini, label: "Mac mini", connected: true },
  { environmentId: old, label: "Archduke", connected: true },
];
const decodeCatalog = Schema.decodeUnknownSync(ScheduledTaskListResult);
const decodeFleet = Schema.decodeUnknownSync(BotFleetResult);

const definition = (id: string, name: string, enabled = true, projectId = "project") => ({
  id,
  name,
  description: "",
  instructions: "Look around",
  enabled,
  projectId,
  modelSelection: { instanceId: "codex", model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
  cloudMode: "pinned",
});

const trigger = (id: string, botId: string) => ({
  botId,
  id,
  title: id,
  prompt: "Look around",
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
  nextRunAt: AT,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
});

type BotSpec = {
  id: string;
  name: string;
  logicalBotId?: string;
  enabled?: boolean;
  projectId?: string;
};

const catalog = (bots: readonly BotSpec[], fleet: boolean, tasks: unknown[] = []) =>
  decodeCatalog({
    bots: bots.map((bot) => definition(bot.id, bot.name, bot.enabled, bot.projectId)),
    ...(fleet
      ? {
          botIdentities: bots.map((bot) => ({
            botId: bot.id,
            logicalBotId: bot.logicalBotId ?? bot.id,
            revision: 1,
            fieldLinks: [],
          })),
          botFeatures: { skills: true, cloud: true, fleetVersion: 1, configPatchVersion: 1 },
        }
      : {}),
    tasks,
  });

const run = (outcome: string, occurredAt: string, triggerId: string | null = null) => ({
  executionId: `${outcome}-${occurredAt}`,
  outcome,
  occurredAt,
  triggerId,
  origin: "schedule",
  configRevision: 1,
});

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

const fleetRead = (
  rows: readonly { botId: string; logicalBotId?: string; [key: string]: unknown }[],
  window: BotFleetWindow = "7d",
) =>
  decodeFleet({
    version: 1,
    generatedAt: AT,
    window,
    timeZone: "UTC",
    windowStart: "2026-12-14T00:00:00.000Z",
    windowEnd: AT,
    bucketStarts: Array.from({ length: 7 }, (_, day) => `2026-12-${14 + day}T00:00:00.000Z`),
    coverage: { complete: true, since: AT, pendingRecords: 0, truncatedBots: 0, gaps: [] },
    bots: rows.map((row) => ({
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
      logicalBotId: row.botId,
      ...row,
    })),
  });

const source = (overrides: Partial<BotFleetSource> & Pick<BotFleetSource, "environmentId">) =>
  ({
    connected: true,
    catalog: AsyncResult.initial(),
    fleet: null,
    canPatch: true,
    ...overrides,
  }) satisfies BotFleetSource;

const query = { window: "7d", timeZone: "UTC" } as const;

describe("Nitro Bot Fleet presentation", () => {
  it("shows one row per confirmed Bot, keeps same-name identities apart, and orders hosts by label", () => {
    const view = buildBotFleet(
      [
        source({
          environmentId: air,
          catalog: AsyncResult.success(
            catalog([{ id: "scout-air", name: "Scout", logicalBotId: "scout" }], true),
          ),
          fleet: AsyncResult.success(
            fleetRead([
              {
                botId: "scout-air",
                logicalBotId: "scout",
                totals: counts({ completed: 3, failed: 1 }),
                buckets: [
                  { index: 1, ...counts({ completed: 2 }) },
                  { index: 6, ...counts({ completed: 1, failed: 1 }) },
                ],
                latest: run("completed", "2026-12-20T11:00:00.000Z"),
              },
            ]),
          ),
        }),
        source({
          environmentId: mini,
          catalog: AsyncResult.success(
            catalog([{ id: "scout-mini", name: "Scout (renamed)", logicalBotId: "scout" }], true),
          ),
          fleet: AsyncResult.success(
            fleetRead([
              {
                botId: "scout-mini",
                logicalBotId: "scout",
                totals: counts({ completed: 2 }),
                buckets: [{ index: 6, ...counts({ completed: 2 }) }],
              },
            ]),
          ),
        }),
        // Same name, no shared identity, from before Fleet reads.
        source({
          environmentId: old,
          catalog: AsyncResult.success(catalog([{ id: "scout-old", name: "Scout" }], false)),
        }),
      ],
      query,
    );
    const rows = buildBotFleetRows(view, environments, "en");

    expect(rows.map((row) => [row.logicalBotId, row.name, row.environmentIds])).toEqual([
      ["scout", "Scout", [mini, air]],
      ["scout-old", "Scout", [old]],
    ]);
    expect(rows[0]).toMatchObject({ state: "healthy", enabledCount: 2, installationCount: 2 });
    expect(rows[0]!.latest).toMatchObject({ environmentId: air, outcome: "completed" });
    // The older host stays visible with an explicit gap instead of a guessed health.
    expect(rows[1]!.state).toBe("unknown");
    expect(botFleetHostGap(view.hosts[2]!, "Archduke", mFallback)).toBe(
      "Update Archduke to include its run activity.",
    );
    expect(botFleetHostGap(view.hosts[0]!, "MacBook Air", mFallback)).toBeNull();

    // Real buckets, zero-filled across the whole window, summed across mirrors.
    const bars = botChartBars(view.timeline, view.totals.runs.buckets);
    expect(bars.map((bar) => bar.total)).toEqual([0, 2, 0, 0, 0, 0, 4]);
    expect(bars[6]).toMatchObject({ completed: 3, problems: 1, stopped: 0 });
    expect(botChartAxisLabels(view.timeline, "en-US")).toEqual([
      { index: 0, label: "Mon" },
      { index: 3, label: "Thu" },
      { index: 6, label: "Sun" },
    ]);
    expect(botChartBars(null, [])).toEqual([]);
  });

  it("holds warnings for hosts still loading, but reports paused, failed, stale and denied Bots", () => {
    const view = buildBotFleet(
      [
        source({
          environmentId: air,
          catalog: AsyncResult.success(
            catalog(
              [
                { id: "deploy", name: "Deploy" },
                { id: "nightly", name: "Nightly", enabled: false },
                { id: "audit", name: "Audit" },
              ],
              true,
              [trigger("hourly", "deploy"), trigger("audit-hourly", "audit")],
            ),
          ),
          fleet: AsyncResult.success(
            fleetRead([
              {
                botId: "deploy",
                latest: run("failed", "2026-12-20T11:00:00.000Z", "hourly"),
                lastProblem: run("failed", "2026-12-20T11:00:00.000Z", "hourly"),
                latestByTrigger: [run("failed", "2026-12-20T11:00:00.000Z", "hourly")],
              },
              { botId: "nightly", enabled: false },
              { botId: "audit", latestByTrigger: [] },
            ]),
          ),
        }),
        // Connected but its catalog has not arrived: pending, not unknown.
        source({ environmentId: mini }),
      ],
      query,
    );
    expect(view.hosts.map((host) => [host.environmentId, host.loading])).toEqual([
      [air, false],
      [mini, true],
    ]);
    const rows = buildBotFleetRows(view, environments, "en");
    expect(rows.map((row) => [row.name, row.state])).toEqual([
      ["Audit", "healthy"],
      ["Deploy", "degraded"],
      ["Nightly", "paused"],
    ]);
    expect(rows[1]!.issues[0]).toMatchObject({ cause: "run_failed", environmentId: air });
    expect(botFleetHostGap(view.hosts[1]!, "Mac mini", mFallback)).toBeNull();
    expect(botsNeedingAttention(rows, null).map((row) => row.name)).toEqual(["Deploy"]);
    expect(botsNeedingAttention(rows, "paused").map((row) => row.name)).toEqual(["Nightly"]);
    expect(countBotRowStates(rows)).toMatchObject({ healthy: 1, degraded: 1, paused: 1 });

    // A mirror on a still-loading host shows Loading, never a transient Unknown.
    const pending = buildBotFleet(
      [
        source({
          environmentId: air,
          catalog: AsyncResult.success(
            catalog([{ id: "scout-air", name: "Scout", logicalBotId: "scout" }], true),
          ),
          fleet: AsyncResult.initial(true),
        }),
      ],
      query,
    );
    expect(buildBotFleetRows(pending, environments)[0]).toMatchObject({
      state: "loading",
      issues: [],
    });

    // Once the host is no longer pending, the same gap is reported.
    const stale = buildBotFleet(
      [
        source({
          environmentId: air,
          connected: false,
          catalog: AsyncResult.success(catalog([{ id: "scout", name: "Scout" }], true)),
        }),
      ],
      query,
    );
    expect(buildBotFleetRows(stale, environments)[0]!.state).toBe("unknown");
    expect(botFleetHostGap(stale.hosts[0]!, "MacBook Air", mFallback)).toBe(
      "MacBook Air is not connected. Showing its last known Bots.",
    );
  });

  it("keeps confirmed problems while a window switch reloads a host's runs", () => {
    const view = buildBotFleet(
      [
        source({
          environmentId: air,
          catalog: AsyncResult.success(
            catalog(
              [
                { id: "gate", name: "Gate" },
                { id: "sweep", name: "Sweep" },
                { id: "scout", name: "Scout" },
                { id: "nightly", name: "Nightly", enabled: false },
              ],
              true,
              [
                { ...trigger("gate-hourly", "gate"), blockedByPolicy: "Project is archived" },
                {
                  ...trigger("sweep-hourly", "sweep"),
                  lastRunAt: AT,
                  lastRunStatus: "failed",
                  lastRunError: "Gate exited 1",
                },
                trigger("scout-hourly", "scout"),
              ],
            ),
          ),
          fleet: AsyncResult.initial(true),
        }),
      ],
      query,
    );
    const loading = loadingBotFleetHosts(view);
    expect([...loading]).toEqual([air]);
    const rows = buildBotFleetRows(view, environments, "en");
    const byName = (name: string) => rows.find((row) => row.name === name)!;

    expect(byName("Gate")).toMatchObject({
      state: "blocked",
      issues: [{ cause: "policy_blocked", detail: "Project is archived" }],
    });
    expect(byName("Sweep")).toMatchObject({
      state: "degraded",
      issues: [{ cause: "dispatch_failed", detail: "Gate exited 1" }],
    });
    expect(byName("Scout")).toMatchObject({ state: "loading", issues: [] });
    expect(byName("Nightly").state).toBe("paused");

    const installationOf = (name: string) => byName(name).health.installations[0]!;
    expect(installationRowState(installationOf("Gate"), loading)).toBe("blocked");
    expect(installationRowState(installationOf("Sweep"), loading)).toBe("degraded");
    expect(installationRowState(installationOf("Scout"), loading)).toBe("loading");
    expect(installationRowState(installationOf("Nightly"), loading)).toBe("paused");
  });

  it("filters Manage rows by name, host, health and environment", () => {
    const view = buildBotFleet(
      [
        source({
          environmentId: air,
          catalog: AsyncResult.success(
            catalog(
              [
                { id: "deploy", name: "Deploy" },
                { id: "nightly", name: "Nightly", enabled: false },
              ],
              true,
            ),
          ),
          fleet: AsyncResult.success(fleetRead([{ botId: "deploy" }, { botId: "nightly" }])),
        }),
        source({
          environmentId: mini,
          catalog: AsyncResult.success(catalog([{ id: "triage", name: "Triage" }], true)),
          fleet: AsyncResult.success(fleetRead([{ botId: "triage" }])),
        }),
      ],
      query,
    );
    const rows = buildBotFleetRows(view, environments);
    const names = (input: Parameters<typeof filterBotRows>[1]) =>
      filterBotRows(rows, input, environments).map((row) => row.name);
    const all = { query: "", state: null, environmentId: null };
    expect(names(all)).toEqual(["Deploy", "Nightly", "Triage"]);
    expect(names({ ...all, query: " depl " })).toEqual(["Deploy"]);
    expect(names({ ...all, query: "mac mini" })).toEqual(["Triage"]);
    expect(names({ ...all, state: "paused" })).toEqual(["Nightly"]);
    expect(names({ ...all, environmentId: air })).toEqual(["Deploy", "Nightly"]);
    expect(names({ ...all, query: "zzz" })).toEqual([]);
  });

  const member = (environmentId: EnvironmentId, id: string) => ({
    project: { environmentId, id },
  });

  it("scopes hosts to the chosen project, with nothing for a missing group and no ids unfiltered", () => {
    const hosts: BotFleetEnvironment[] = [
      ...environments.slice(0, 2),
      { environmentId: old, label: "Archduke", connected: false },
    ];
    const project = {
      members: [member(mini, "app"), member(mini, "fork"), member(old, "app-old")],
    };
    expect(scopeBotFleetEnvironments(hosts, project)).toEqual([
      { environmentId: mini, label: "Mac mini", connected: true, projectIds: ["app", "fork"] },
      { environmentId: old, label: "Archduke", connected: false, projectIds: ["app-old"] },
    ]);
    expect(scopeBotFleetEnvironments(hosts, undefined)).toEqual([]);
    expect(scopeBotFleetEnvironments(hosts, null)).toBe(hosts);
  });

  it("offers New Bot only on connected hosts in the scoped Fleet", () => {
    const connectedTargets = [{ environmentId: air }, { environmentId: mini }];
    const selectedAirDropped: BotFleetEnvironment[] = [
      { environmentId: air, label: "MacBook Air", connected: false },
    ];
    expect(scopeBotFleetTargets(connectedTargets, selectedAirDropped)).toEqual([]);
    expect(scopeBotFleetTargets(connectedTargets, [])).toEqual([]);

    const projectHosts = scopeBotFleetEnvironments(environments, {
      members: [member(mini, "app")],
    });
    expect(scopeBotFleetTargets(connectedTargets, projectHosts)).toEqual([{ environmentId: mini }]);
    expect(scopeBotFleetTargets(connectedTargets, environments)).toEqual(connectedTargets);
  });

  it("counts only the chosen project's Bots across hosts, and every Bot unfiltered", () => {
    const catalogs = new Map([
      [
        air,
        catalog(
          [
            { id: "scout-air", name: "Scout", logicalBotId: "scout", projectId: "app-air" },
            { id: "janitor", name: "Janitor", projectId: "infra" },
          ],
          true,
        ),
      ],
      [
        mini,
        catalog(
          [{ id: "scout-mini", name: "Scout", logicalBotId: "scout", projectId: "app" }],
          true,
        ),
      ],
      [old, catalog([{ id: "sweeper", name: "Sweeper", projectId: "infra" }], true)],
    ]);
    const reads = new Map([
      [
        air,
        fleetRead([
          { botId: "scout-air", logicalBotId: "scout", totals: counts({ completed: 2 }) },
          { botId: "janitor", totals: counts({ failed: 3 }), lastProblem: run("failed", AT) },
        ]),
      ],
      [mini, fleetRead([{ botId: "scout-mini", logicalBotId: "scout" }])],
      [old, fleetRead([{ botId: "sweeper" }])],
    ]);
    const fleetFor = (hosts: readonly BotFleetEnvironment[]) => {
      const view = buildBotFleet(
        hosts.map(({ environmentId, connected, projectIds }) =>
          source({
            environmentId,
            connected,
            ...(projectIds === undefined ? {} : { projectIds }),
            catalog: AsyncResult.success(catalogs.get(environmentId)!),
            fleet: AsyncResult.success(reads.get(environmentId)!),
          }),
        ),
        query,
      );
      return { view, rows: buildBotFleetRows(view, hosts, "en") };
    };

    const project = { members: [member(air, "app-air"), member(mini, "app")] };
    const scoped = fleetFor(scopeBotFleetEnvironments(environments, project));
    expect(scoped.view.hosts.map((host) => host.environmentId)).toEqual([air, mini]);
    expect(scoped.rows.map((row) => [row.logicalBotId, row.environmentIds])).toEqual([
      ["scout", [mini, air]],
    ]);
    expect(scoped.view.totals.bots).toBe(1);
    expect(scoped.view.totals.runs.failed).toBe(0);
    expect(botsNeedingAttention(scoped.rows, null)).toEqual([]);
    expect(
      filterBotRows(scoped.rows, { query: "jan", state: null, environmentId: null }, environments),
    ).toEqual([]);

    const everything = fleetFor(scopeBotFleetEnvironments(environments, null));
    expect(everything.rows.map((row) => row.logicalBotId)).toEqual(["janitor", "scout", "sweeper"]);
    expect(everything.view.totals.runs.failed).toBe(3);
    expect(botsNeedingAttention(everything.rows, null).map((row) => row.logicalBotId)).toEqual([
      "janitor",
    ]);
  });
});
