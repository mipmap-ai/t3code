import { AuthOrchestrationReadScope, EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { BotFleetResult, type BotFleetInput } from "@t3tools/contracts/botFleet";
import { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import {
  botFleetKey,
  botFleetReadInput,
  botFleetRefreshKey,
  buildBotFleet,
  createBotFleetAtoms,
  type BotFleetSource,
} from "./botFleet.ts";
import type { LogicalBotHealth } from "./botFleetHealth.ts";

const mini = EnvironmentId.make("env-mini");
const air = EnvironmentId.make("env-air");
const old = EnvironmentId.make("env-old");
const AT = "2026-12-20T12:00:00.000Z";
const decodeCatalog = Schema.decodeUnknownSync(ScheduledTaskListResult);
const decodeFleet = Schema.decodeUnknownSync(BotFleetResult);

const definition = (id: string, projectId = "project") => ({
  id,
  name: "Scout",
  description: "",
  instructions: "Look around",
  enabled: true,
  projectId,
  modelSelection: { instanceId: "codex", model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
  cloudMode: "any",
});

const task = (id: string, botId: string, overrides: Record<string, unknown> = {}) => ({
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
  ...overrides,
});

/** A `scheduledTasks.subscribe` value as a host sends it, decoded through the wire schema. */
const catalog = (
  bots: readonly { id: string; logicalBotId?: string; revision?: number; projectId?: string }[],
  features?: { fleetVersion?: number; configPatchVersion?: number },
  tasks: readonly ReturnType<typeof task>[] = [],
) =>
  decodeCatalog({
    bots: bots.map((bot) => definition(bot.id, bot.projectId)),
    ...(features === undefined
      ? {}
      : {
          botIdentities: bots.map((bot) => ({
            botId: bot.id,
            logicalBotId: bot.logicalBotId ?? bot.id,
            revision: bot.revision ?? 1,
            fieldLinks: [{ field: "instructions", linkGroupId: "scout-instructions" }],
          })),
          botFeatures: { skills: true, cloud: true, ...features },
        }),
    tasks,
  });

const fleetRead = (
  botIds: readonly string[],
  completed: number,
  version = 1,
  row: Record<string, unknown> = {},
) =>
  decodeFleet({
    version,
    generatedAt: AT,
    window: "24h",
    timeZone: "UTC",
    windowStart: "2026-12-19T12:00:00.000Z",
    windowEnd: AT,
    bucketStarts: Array.from(
      { length: 24 },
      (_, hour) => `2026-12-19T${String((12 + hour) % 24).padStart(2, "0")}:00:00.000Z`,
    ),
    coverage: { complete: true, since: AT, pendingRecords: 0, truncatedBots: 0, gaps: [] },
    bots: botIds.map((botId) => ({
      botId,
      logicalBotId: "scout",
      revision: 1,
      enabled: true,
      active: 0,
      queued: 0,
      totals: {
        completed,
        failed: 0,
        timedOut: 0,
        interrupted: 0,
        cancelled: 0,
        neverStarted: 0,
        refused: 0,
        dispatchFailed: 0,
      },
      buckets: [],
      latest: null,
      lastCompleted: null,
      lastProblem: null,
      lastDispatchProblem: null,
      fieldLinks: [],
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
const query = { window: "24h", timeZone: "UTC" } as const;

it("joins mirrors by stable identity and keeps older hosts out of the counts", () => {
  const view = buildBotFleet(
    [
      source({
        environmentId: mini,
        catalog: AsyncResult.success(
          catalog([{ id: "scout-mini", logicalBotId: "scout", revision: 4 }], {
            fleetVersion: 1,
            configPatchVersion: 1,
          }),
        ),
        fleet: AsyncResult.success(fleetRead(["scout-mini"], 3)),
      }),
      source({
        environmentId: air,
        catalog: AsyncResult.success(
          catalog([{ id: "scout-air", logicalBotId: "scout", revision: 2 }], { fleetVersion: 1 }),
        ),
        fleet: AsyncResult.success(fleetRead(["scout-air"], 2)),
      }),
      // Same name, no shared identity, and from before Fleet reads.
      source({ environmentId: old, catalog: AsyncResult.success(catalog([{ id: "scout-old" }])) }),
    ],
    query,
  );

  expect(view.bots.map((bot) => bot.logicalBotId)).toEqual(["scout", "scout-old"]);
  const [linked, legacy] = view.bots as [LogicalBotHealth, LogicalBotHealth];
  expect(linked.runs).toMatchObject({ completed: 5, complete: true, completionRate: 1 });
  expect(
    linked.installations.map((entry) => [entry.environmentId, entry.botId, entry.revision]),
  ).toEqual([
    [air, "scout-air", 2],
    [mini, "scout-mini", 4],
  ]);
  expect(linked.installations[0]!.fieldLinks).toEqual([
    { field: "instructions", linkGroupId: "scout-instructions" },
  ]);
  // Stale against the catalog's revision 4, so the next catalog change re-reads.
  expect(linked.installations[1]!.staleRead).toBe(true);
  expect(legacy.runs.gaps).toEqual(["unsupported"]);
  expect(view.totals.runs).toMatchObject({ completed: 5, gaps: ["unsupported"], complete: false });
  expect(view.hosts).toEqual([
    {
      environmentId: mini,
      reach: "live",
      fleetVersion: 1,
      configPatchVersion: 1,
      canPatch: true,
      loading: false,
    },
    {
      environmentId: air,
      reach: "live",
      fleetVersion: 1,
      configPatchVersion: null,
      canPatch: false,
      loading: false,
    },
    {
      environmentId: old,
      reach: "live",
      fleetVersion: null,
      configPatchVersion: null,
      canPatch: false,
      loading: false,
    },
  ]);
  expect(view.nameMatches).toEqual([["scout", "scout-old"]]);
});

it("decodes per-trigger evidence, and falls back to the per-Bot slots without it", () => {
  const run = (executionId: string, outcome: string, occurredAt: string) => ({
    executionId,
    outcome,
    occurredAt,
    triggerId: "hourly",
    origin: "schedule",
    configRevision: 1,
  });
  const failed = run("h1", "failed", "2026-12-20T11:00:00.000Z");
  const slots = { latest: failed, lastProblem: failed };
  const current = fleetRead(["scout"], 1, 1, {
    ...slots,
    latestByTrigger: [
      run("h2", "completed", "2026-12-20T11:30:00.000Z"),
      // An outcome from a newer host is skipped rather than failing the read.
      run("h3", "paused", "2026-12-20T11:45:00.000Z"),
    ],
  });
  expect(current.bots[0]!.latestByTrigger?.map((entry) => entry.executionId)).toEqual(["h2"]);
  const older = fleetRead(["scout"], 1, 1, slots);
  expect(older.bots[0]).not.toHaveProperty("latestByTrigger");

  const health = (read: ReturnType<typeof fleetRead>, tasks = [task("hourly", "scout")]) =>
    buildBotFleet(
      [
        source({
          environmentId: mini,
          catalog: AsyncResult.success(catalog([{ id: "scout" }], { fleetVersion: 1 }, tasks)),
          fleet: AsyncResult.success(read),
        }),
      ],
      query,
    ).bots[0]!;
  expect(health(current)).toMatchObject({ state: "healthy", issues: [] });
  expect(health(older)).toMatchObject({
    state: "degraded",
    issues: [{ cause: "run_failed", taskId: "hourly", detail: "failed" }],
  });
  // The trigger was deleted or disabled since it failed.
  expect(health(older, [])).toMatchObject({ state: "healthy", issues: [] });
  expect(health(older, [task("hourly", "scout", { enabled: false })]).state).toBe("healthy");
});

it("treats lost, refused and unseen hosts as unknown, and unusable reads as gaps", () => {
  const withFleet = catalog([{ id: "scout" }], { fleetVersion: 1 });
  const denial = new EnvironmentAuthorizationError({
    message: "denied",
    requiredScope: AuthOrchestrationReadScope,
  });
  const view = buildBotFleet(
    [
      // This client lost the link; the host may still be running.
      source({
        environmentId: mini,
        connected: false,
        catalog: AsyncResult.success(withFleet),
        fleet: AsyncResult.success(fleetRead(["scout"], 1)),
      }),
      source({
        environmentId: air,
        catalog: AsyncResult.failure(Cause.fail(denial), {
          previousSuccess: Option.some(AsyncResult.success(withFleet)),
        }),
      }),
      source({ environmentId: old }),
    ],
    query,
  );
  expect(view.hosts.map((host) => host.reach)).toEqual(["stale", "denied", "unseen"]);
  expect(view.bots[0]).toMatchObject({
    state: "unknown",
    issues: [
      { environmentId: air, cause: "host_denied" },
      { environmentId: mini, cause: "host_stale" },
    ],
    runs: { completed: 0, gaps: ["host_hidden"] },
  });
  expect(view.totals).toMatchObject({ hosts: 3, complete: false });

  // A host answering a version this client did not ask for is not counted.
  const mismatch = buildBotFleet(
    [
      source({
        environmentId: mini,
        catalog: AsyncResult.success(withFleet),
        fleet: AsyncResult.success(fleetRead(["scout"], 1, 2)),
      }),
    ],
    query,
  );
  expect(mismatch.bots[0]!.runs.gaps).toEqual(["unavailable"]);

  // A failed refresh keeps its last answer, which no longer counts; a refresh in flight still does.
  const refresh = (fleet: BotFleetSource["fleet"]) =>
    buildBotFleet(
      [source({ environmentId: mini, catalog: AsyncResult.success(withFleet), fleet })],
      query,
    ).bots[0]!.runs;
  const read = fleetRead(["scout"], 1);
  const done = AsyncResult.success(read);
  const lost = AsyncResult.failure(Cause.fail("timeout"), { previousSuccess: Option.some(done) });
  expect(refresh(lost)).toMatchObject({ completed: 0, gaps: ["unavailable"], complete: false });
  expect(refresh(AsyncResult.success(read, { waiting: true }))).toMatchObject({
    completed: 1,
    complete: true,
  });
});

it("keeps a Bot unknown, never healthy, while its Fleet read is failing", () => {
  const withTask = catalog([{ id: "scout" }], { fleetVersion: 1 }, [task("hourly", "scout")]);
  const run = (executionId: string, outcome: string, occurredAt: string) => ({
    executionId,
    outcome,
    occurredAt,
    triggerId: "hourly",
    origin: "schedule",
    configRevision: 1,
  });
  const view = (fleet: BotFleetSource["fleet"]) =>
    buildBotFleet(
      [source({ environmentId: mini, catalog: AsyncResult.success(withTask), fleet })],
      query,
    );
  const failing = AsyncResult.success(
    fleetRead(["scout"], 0, 1, {
      totals: { ...fleetRead(["scout"], 0).bots[0]!.totals, failed: 1 },
      lastProblem: run("h1", "failed", "2026-12-20T11:00:00.000Z"),
    }),
  );
  expect(view(failing).bots[0]).toMatchObject({
    state: "degraded",
    issues: [{ cause: "run_failed", taskId: "hourly" }],
  });

  // The refresh fails: the last answer no longer counts, and its problem is not forgotten as healthy.
  const unknown = {
    state: "unknown",
    issues: [{ cause: "data_unreported", state: "unknown", taskId: null, detail: "unavailable" }],
    runs: { complete: false, completionRate: null },
  };
  const lost = view(
    AsyncResult.failure(Cause.fail("timeout"), { previousSuccess: Option.some(failing) }),
  );
  expect(lost.bots[0]).toMatchObject(unknown);
  // The catalog is fully seen, but the run evidence is not.
  expect(lost.totals).toMatchObject({
    complete: true,
    states: { healthy: 0, unknown: 1 },
    runs: { complete: false },
  });

  const recovered = AsyncResult.success(
    fleetRead(["scout"], 1, 1, {
      latest: run("h2", "completed", "2026-12-20T11:30:00.000Z"),
      lastCompleted: run("h2", "completed", "2026-12-20T11:30:00.000Z"),
      lastProblem: run("h1", "failed", "2026-12-20T11:00:00.000Z"),
    }),
  );
  expect(view(recovered).bots[0]).toMatchObject({ state: "healthy", issues: [] });

  // A first read that fails, or has not answered yet, is just as unknown.
  expect(view(AsyncResult.failure(Cause.fail("timeout"))).bots[0]).toMatchObject(unknown);
  expect(view(AsyncResult.initial(true)).bots[0]).toMatchObject(unknown);
});

it("loads only while a host owes a read and has no usable answer", () => {
  const withFleet = AsyncResult.success(catalog([{ id: "scout" }], { fleetVersion: 1 }));
  const loading = (overrides: Partial<BotFleetSource>) =>
    buildBotFleet([source({ environmentId: mini, ...overrides })], query).hosts[0]!.loading;
  const pending = AsyncResult.initial(true);
  const done = AsyncResult.success(fleetRead(["scout"], 1));
  const refreshing = AsyncResult.success(done.value, { waiting: true });
  const failed = AsyncResult.failure<never, string>(Cause.fail("timeout"));
  const failedAfter = AsyncResult.failure(Cause.fail("timeout"), {
    previousSuccess: Option.some(done),
  });
  const otherVersion = AsyncResult.success(fleetRead(["scout"], 1, 2), { waiting: true });

  const switching = buildBotFleet(
    [source({ environmentId: mini, catalog: withFleet, fleet: refreshing })],
    { ...query, window: "7d" },
  );
  expect(switching.hosts[0]!.loading).toBe(true);
  expect(switching.timeline).toBeNull();
  expect(switching.totals.runs).toMatchObject({ completed: 0, complete: false });

  expect(loading({ catalog: pending })).toBe(true);
  expect(loading({ catalog: withFleet, fleet: pending })).toBe(true);
  expect(loading({ catalog: withFleet, fleet: otherVersion })).toBe(true);

  expect(loading({ catalog: withFleet, fleet: done })).toBe(false);
  expect(loading({ catalog: withFleet, fleet: refreshing })).toBe(false);
  expect(loading({ catalog: withFleet, fleet: failed })).toBe(false);
  expect(loading({ catalog: withFleet, fleet: failedAfter })).toBe(false);
  expect(loading({ catalog: AsyncResult.success(catalog([{ id: "scout" }])) })).toBe(false);
  expect(loading({ catalog: failed })).toBe(false);
  expect(loading({ connected: false, catalog: pending })).toBe(false);
  expect(loading({ connected: false, catalog: withFleet, fleet: pending })).toBe(false);
});

it("asks each host for one bounded Fleet read, only when it serves one", () => {
  const catalogs = new Map([
    [mini, catalog([{ id: "scout" }], { fleetVersion: 3, configPatchVersion: 1 })],
    [old, catalog([{ id: "scout" }])],
  ]);
  const asked: [EnvironmentId, BotFleetInput][] = [];
  const reads = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, BotFleetInput];
    asked.push([environmentId, input]);
    return Atom.make(AsyncResult.success(fleetRead(["scout"], 2)));
  });
  const atoms = createBotFleetAtoms({
    scheduledTasksLive: ({ environmentId }) =>
      Atom.make(AsyncResult.success(catalogs.get(environmentId)!)),
    botsFleet: ({ environmentId, input }) => reads(JSON.stringify([environmentId, input])),
    patchBotConfig: { permissionAtom: (environmentId) => Atom.make(environmentId === mini) },
  });
  const registry = AtomRegistry.make();
  const key = botFleetKey({
    environments: [
      { environmentId: old, connected: true },
      { environmentId: mini, connected: true },
    ],
    window: "24h",
    timeZone: "UTC",
  });
  const view = registry.get(atoms(key));
  registry.get(atoms(key));
  registry.get(
    atoms(
      botFleetKey({
        environments: [{ environmentId: mini, connected: false }],
        window: "7d",
        timeZone: "UTC",
      }),
    ),
  );

  expect(asked).toEqual([[mini, { version: 1, window: "24h", timeZone: "UTC" }]]);
  expect(view.bots[0]!.runs).toMatchObject({ completed: 2, gaps: ["unsupported"] });
  expect(view.hosts.map((host) => [host.environmentId, host.canPatch])).toEqual([
    [mini, true],
    [old, false],
  ]);
  registry.dispose();
});

it("re-reads a host's Fleet when another client stops or answers its run", () => {
  const runThread = (activeRunId: string | null, pending: boolean, itemCount = 1) => ({
    id: ThreadId.make("thread-snow"),
    activeRunId: activeRunId === null ? null : RunId.make(activeRunId),
    pendingRuntimeRequest: pending ? ({} as never) : null,
    itemCount,
  });
  const threads = Atom.make([runThread("run-1", true)]);
  // The host's live counts; a read returns whatever they are when it runs.
  let live = { active: 1, awaitingInput: 1 };
  let reads = 0;
  const fleet = Atom.make(() => {
    reads += 1;
    return AsyncResult.success(fleetRead(["scout"], 0, 1, live));
  });
  const atoms = createBotFleetAtoms(
    {
      scheduledTasksLive: () =>
        Atom.make(AsyncResult.success(catalog([{ id: "scout" }], { fleetVersion: 1 }))),
      botsFleet: () => fleet,
      patchBotConfig: { permissionAtom: () => Atom.make(false) },
    },
    { environmentThreadsAtom: () => threads },
  );
  const registry = AtomRegistry.make();
  const view = atoms(
    botFleetKey({ environments: [{ environmentId: mini, connected: true }], ...query }),
  );
  const release = registry.mount(view);
  const runs = () => registry.get(view).bots[0]!.runs;
  expect(runs()).toMatchObject({ active: 1, awaitingInput: 1 });

  // Streaming on the same run changes nothing the Fleet counts, so it asks for no read.
  registry.set(threads, [runThread("run-1", true, 40)]);
  expect(reads).toBe(1);

  live = { active: 1, awaitingInput: 0 };
  registry.set(threads, [runThread("run-1", false, 41)]);
  expect(runs()).toMatchObject({ active: 1, awaitingInput: 0 });

  // Stopped from the desktop: the count clears now, not at the next minute's refresh.
  live = { active: 0, awaitingInput: 0 };
  registry.set(threads, [runThread(null, false, 41)]);
  expect(runs()).toMatchObject({ active: 0, awaitingInput: 0 });
  expect(reads).toBe(3);

  release();
  registry.dispose();
});

it("counts only Bots in each host's chosen projects", () => {
  const view = buildBotFleet(
    [
      source({
        environmentId: mini,
        projectIds: ["alpha"],
        catalog: AsyncResult.success(
          catalog(
            [
              { id: "scout-mini", logicalBotId: "scout", projectId: "alpha" },
              // Same name, unrelated identity, outside the chosen project.
              { id: "other", projectId: "beta" },
            ],
            { fleetVersion: 1 },
            [task("hourly", "other", { projectId: "beta" })],
          ),
        ),
        fleet: AsyncResult.success(fleetRead(["scout-mini", "other"], 3)),
      }),
      source({
        environmentId: air,
        projectIds: ["gamma"],
        catalog: AsyncResult.success(
          catalog([{ id: "scout-air", logicalBotId: "scout", projectId: "gamma" }], {
            fleetVersion: 1,
          }),
        ),
        fleet: AsyncResult.success(fleetRead(["scout-air"], 2)),
      }),
      source({
        environmentId: old,
        projectIds: [],
        catalog: AsyncResult.success(
          catalog([{ id: "scout-old", logicalBotId: "scout" }], { fleetVersion: 1 }),
        ),
        fleet: AsyncResult.success(fleetRead(["scout-old"], 7)),
      }),
    ],
    query,
  );

  expect(view.bots.map((bot) => bot.logicalBotId)).toEqual(["scout"]);
  expect(view.bots[0]!.installations.map((entry) => [entry.environmentId, entry.botId])).toEqual([
    [air, "scout-air"],
    [mini, "scout-mini"],
  ]);
  expect(view.nameMatches).toEqual([]);
  expect(view.totals).toMatchObject({
    bots: 1,
    installations: 2,
    hosts: 3,
    complete: true,
    states: { healthy: 1 },
    runs: { completed: 5, complete: true },
  });
  expect(view.hosts.map((host) => host.environmentId)).toEqual([mini, air, old]);
});

it("keeps project filters in the Fleet key and the hosts it reads", () => {
  const unfiltered = { environmentId: mini, connected: true };
  const base = { window: "24h", timeZone: "UTC" } as const;
  expect(botFleetKey({ ...base, environments: [unfiltered] })).toBe(
    JSON.stringify([[[mini, true]], "24h", "UTC"]),
  );
  expect(botFleetKey({ ...base, environments: [{ ...unfiltered, projectIds: undefined }] })).toBe(
    botFleetKey({ ...base, environments: [unfiltered] }),
  );
  expect(botFleetKey({ ...base, environments: [{ ...unfiltered, projectIds: ["b", "a"] }] })).toBe(
    botFleetKey({ ...base, environments: [{ ...unfiltered, projectIds: ["a", "b"] }] }),
  );
  expect(botFleetKey({ ...base, environments: [{ ...unfiltered, projectIds: [] }] })).not.toBe(
    botFleetKey({ ...base, environments: [unfiltered] }),
  );

  const catalogs = new Map([
    [
      mini,
      catalog(
        [
          { id: "scout", projectId: "alpha" },
          { id: "other", projectId: "beta" },
        ],
        { fleetVersion: 1 },
      ),
    ],
    [air, catalog([{ id: "scout-air", projectId: "alpha" }], { fleetVersion: 1 })],
  ]);
  const asked: EnvironmentId[] = [];
  const atoms = createBotFleetAtoms({
    scheduledTasksLive: ({ environmentId }) =>
      Atom.make(AsyncResult.success(catalogs.get(environmentId)!)),
    botsFleet: ({ environmentId }) => {
      asked.push(environmentId);
      return Atom.make(AsyncResult.success(fleetRead(["scout", "other", "scout-air"], 1)));
    },
    patchBotConfig: { permissionAtom: () => Atom.make(false) },
  });
  const registry = AtomRegistry.make();
  const view = registry.get(
    atoms(
      botFleetKey({
        ...base,
        environments: [
          { ...unfiltered, projectIds: ["alpha"] },
          { environmentId: air, connected: true, projectIds: [] },
        ],
      }),
    ),
  );
  expect(view.bots.map((bot) => bot.installations.map((entry) => entry.botId))).toEqual([
    ["scout"],
  ]);
  expect(view.totals).toMatchObject({ hosts: 2, runs: { completed: 1 } });
  // Filtering never adds a read: each host still gets its one Fleet read.
  expect(asked.sort()).toEqual([air, mini]);
  registry.dispose();
});

it("re-reads a host's Fleet only when its Bots or revisions change", () => {
  const key = (bots: Parameters<typeof catalog>[0]) =>
    botFleetRefreshKey(AsyncResult.success(catalog(bots, { fleetVersion: 1 })));
  expect(key([{ id: "a" }, { id: "b", revision: 2 }])).toBe(
    key([{ id: "b", revision: 2 }, { id: "a" }]),
  );
  expect(key([{ id: "a" }])).not.toBe(key([{ id: "a", revision: 2 }]));
  expect(key([{ id: "a" }])).not.toBe(key([{ id: "a" }, { id: "b" }]));
  expect(botFleetReadInput(catalog([]), query)).toBeNull();
});
