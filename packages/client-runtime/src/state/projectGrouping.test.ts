import {
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerConfig, ServerProvider, ServerProviderAuth } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, type M } from "gt-i18n";
import { describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import {
  chooseFallbackLoadBalancedEnvironment,
  chooseLoadBalancedEnvironment,
  findMatchingBalancedProvider,
  hasSharedRepository,
  pickBalancedProject,
  resolveBalancedModelSelection,
} from "../load-balancing.ts";
import {
  isNeverAuto,
  neverAutoEnvironments,
  neverAutoSaveTarget,
  startNeverAutoMigration,
} from "../neverAuto.ts";
import { projectHasReadyProvider, resolveNewThreadProject } from "./newThreadProject.ts";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  isRepositoryRootProject,
  isSubfolderOfRepositoryGroup,
  resolveGroupDefaultProject,
  resolveScratchProjectScopeKey,
  type ProjectGroupingSettings,
} from "./projectGrouping.ts";

const environmentId = EnvironmentId.make("environment");

describe("load balancing shared project machines", () => {
  const now = 100_000;
  const resources = {
    sampledAt: now,
    cpuUtilization: 0.2,
    cpuCount: 8,
    availableMemoryBytes: 8_000,
    totalMemoryBytes: 16_000,
  };

  it("offers Auto only for a live repository copy on another machine", () => {
    const here = makeProject("one", "/one");
    const there = makeProject("two", "/two", { environmentId: EnvironmentId.make("other") });
    const unidentified = { ...there, repositoryIdentity: null };
    const none = new Set<EnvironmentId>();
    expect(hasSharedRepository(here, [here], none)).toBe(false);
    expect(hasSharedRepository(here, [here, unidentified], none)).toBe(false);
    expect(hasSharedRepository(here, [here, there], none)).toBe(true);
    expect(hasSharedRepository(here, [here, there], new Set([there.environmentId]))).toBe(false);
  });
  it("compares machines by free capacity, favoring one that stays online until it is saturated", () => {
    const candidates = [
      { environmentId: "busy", resources: { ...resources, cpuUtilization: 0.9 } },
      { environmentId: "idle", resources },
      { environmentId: "smaller", resources: { ...resources, cpuCount: 4 } },
    ];
    expect(chooseLoadBalancedEnvironment(candidates, now)).toBe("idle");
    expect(chooseLoadBalancedEnvironment([candidates[0]!, candidates[2]!], now)).toBe("smaller");
    const laptop = {
      environmentId: "laptop",
      resources: { ...resources, cpuUtilization: 0.05, availableMemoryBytes: 15_000 },
      alwaysOn: false,
    };
    const halfBusy = { ...resources, cpuUtilization: 0.5 };
    const saturated = { ...resources, cpuUtilization: 0.94, availableMemoryBytes: 1_000 };
    const mini = (load: typeof resources) => ({ environmentId: "mini", resources: load });
    expect(chooseLoadBalancedEnvironment([laptop, mini(halfBusy)], now)).toBe("mini");
    expect(chooseLoadBalancedEnvironment([mini(saturated), laptop], now)).toBe("laptop");
  });

  it("weighs a machine's recent history against a momentary lull", () => {
    const hour = { memoryAvailableShare: 0.5, coveredMs: 60 * 60_000 };
    const usuallyBusy = {
      ...resources,
      history: { ...hour, cpuUtilization: 0.9, constrainedShare: 0.6 },
    };
    const steady = {
      ...resources,
      cpuUtilization: 0.35,
      history: { ...hour, cpuUtilization: 0.35, constrainedShare: 0 },
    };
    const candidates = [
      { environmentId: "usually-busy", resources: usuallyBusy },
      { environmentId: "steady", resources: steady },
    ];
    expect(chooseLoadBalancedEnvironment(candidates, now)).toBe("steady");
    // A minute of history barely counts yet.
    const fresh = { ...usuallyBusy, history: { ...usuallyBusy.history, coveredMs: 60_000 } };
    expect(
      chooseLoadBalancedEnvironment([{ ...candidates[0]!, resources: fresh }, candidates[1]!], now),
    ).toBe("usually-busy");
  });

  it("routes around critical pressure and outstanding reservations on otherwise idle hosts", () => {
    const load = { running: 2, parked: 4, capacity: 2, constrained: true, critical: false };
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "critical",
            resources: { ...resources, autopilot: { ...load, critical: true } },
          },
          { environmentId: "backlog", resources: { ...resources, autopilot: load } },
          { environmentId: "ready", resources },
        ],
        now,
      ),
    ).toBe("ready");
  });

  it("rejects stale, unknown, saturated and full machines", () => {
    expect(
      chooseLoadBalancedEnvironment(
        [
          {
            environmentId: "stale",
            resources: { ...resources, sampledAt: now - 15_001 },
          },
          { environmentId: "unknown", resources: null },
          {
            environmentId: "no-cpu-sample",
            resources: { ...resources, cpuUtilization: null },
          },
          {
            environmentId: "cpu-full",
            resources: { ...resources, cpuUtilization: 0.95 },
          },
          {
            environmentId: "memory-full",
            resources: { ...resources, availableMemoryBytes: 100 },
          },
          {
            environmentId: "disk-full",
            resources: { ...resources, diskFreeBytes: 0, diskTotalBytes: 460_000 },
          },
        ],
        now,
      ),
    ).toBeNull();
  });

  it("falls back to the least-loaded eligible machine when every host is busy or critical so Autopilot can queue the run", () => {
    const busy = { ...resources, cpuUtilization: 0.97 };
    const critical = {
      ...resources,
      autopilot: { running: 4, parked: 3, capacity: 4, constrained: true, critical: true },
    };
    const criticalLighter = {
      ...resources,
      autopilot: { running: 2, parked: 0, capacity: 4, constrained: true, critical: true },
    };
    expect(chooseFallbackLoadBalancedEnvironment([], now)).toBeNull();
    // Prefers a non-critical saturated host over a critically stalled one.
    expect(
      chooseFallbackLoadBalancedEnvironment(
        [
          { environmentId: "critical", resources: critical },
          { environmentId: "busy", resources: busy },
        ],
        now,
      ),
    ).toBe("busy");
    // A run waits on a critical host, but fails once the disk is full.
    expect(
      chooseFallbackLoadBalancedEnvironment(
        [
          {
            environmentId: "disk-full",
            resources: { ...resources, diskFreeBytes: 0, diskTotalBytes: 460_000 },
          },
          { environmentId: "critical", resources: critical },
        ],
        now,
      ),
    ).toBe("critical");
    // When every host is critical, prefers the one with the shorter queue.
    expect(
      chooseFallbackLoadBalancedEnvironment(
        [
          { environmentId: "heavy", resources: critical },
          { environmentId: "lighter", resources: criticalLighter },
        ],
        now,
      ),
    ).toBe("lighter");
    // Still picks a connected eligible candidate when telemetry timed out.
    expect(
      chooseFallbackLoadBalancedEnvironment(
        [
          { environmentId: "laptop", resources: null, alwaysOn: false },
          { environmentId: "mini", resources: null, alwaysOn: true },
        ],
        now,
      ),
    ).toBe("mini");
  });

  const instanceId = ProviderInstanceId.make("codex");
  const config = {
    scratchWorkspaceRoot: "/scratch",
    environment: {},
    providers: [
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        availability: "available",
        models: [{ slug: "model" }],
      },
    ],
  } as unknown as ServerConfig;

  it("never picks a machine excluded from Auto, even the draft's own", async () => {
    const own = EnvironmentId.make("own");
    const spare = EnvironmentId.make("spare");
    const here = makeProject("here", "/here", { environmentId: own });
    const there = makeProject("there", "/there", { environmentId: spare });
    const pick = (...excluded: ReadonlyArray<EnvironmentId>) =>
      pickBalancedProject({
        now: () => now,
        project: here,
        projects: [here, there],
        selection: { instanceId, model: "model" },
        connected: new Set([own, spare]),
        excluded: new Set(excluded),
        config: () => config,
        read: async (id) => ({ ...resources, cpuCount: id === own ? 16 : 4 }),
      });
    expect(await pick()).toBe(here);
    expect(await pick(own)).toBe(there);
    expect(await pick(own, spare)).toBeNull();
  });

  /** An older server has no capability, and its settings decode without a choice. */
  const machine = (neverAuto: boolean | null, older = false) =>
    ({
      environment: { capabilities: older ? {} : { neverAuto: true } },
      settings: { ...DEFAULT_SERVER_SETTINGS, neverAuto },
    }) as unknown as ServerConfig;

  it("follows a machine's own Never auto, and this client's exclusion only until it has one", () => {
    expect(isNeverAuto(machine(true), false)).toBe(true);
    expect(isNeverAuto(machine(false), true)).toBe(false);
    for (const undecided of [machine(null), machine(null, true), null]) {
      expect(isNeverAuto(undecided, true)).toBe(true);
      expect(isNeverAuto(undecided, false)).toBe(false);
    }
    const [on, off, unloaded, open] = ["on", "off", "unloaded", "open"].map((id) =>
      EnvironmentId.make(id),
    ) as [EnvironmentId, EnvironmentId, EnvironmentId, EnvironmentId];
    const configs = new Map([
      [on, machine(true)],
      [off, machine(false)],
      [open, machine(null)],
    ]);
    expect(neverAutoEnvironments(configs, [off, unloaded])).toEqual(new Set([unloaded, on]));
  });

  it("saves Never auto on the machine unless it is only this client's to change", () => {
    const target = (
      config: ServerConfig | null,
      client: { offline?: true; limited?: true; excludedHere?: true } = {},
    ) =>
      neverAutoSaveTarget({
        config,
        connected: !client.offline,
        canWriteSettings: !client.limited,
        excludedHere: client.excludedHere === true,
      });
    expect(target(machine(null))).toBe("machine");
    expect(target(machine(null), { offline: true })).toBe("disconnected");
    expect(target(null)).toBe("disconnected");
    expect(target(machine(null, true), { offline: true, limited: true })).toBe("client");
    expect(target(machine(null), { limited: true })).toBe("forbidden");
    expect(target(machine(true), { limited: true, excludedHere: true })).toBe("forbidden");
    expect(target(machine(null), { limited: true, excludedHere: true })).toBe("client");
  });

  const session = (scope: string) =>
    AsyncResult.success({ authenticated: true, scopes: [scope] } as unknown as AuthSessionState);
  const migrateNeverAuto = (excludedHere: ReadonlyArray<EnvironmentId>) => {
    const current = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(new Map());
    const opened = Atom.make<ServerConfig | null>(null);
    const access = Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial());
    const save = vi.fn((_registry: unknown, _input: unknown) => Effect.fail("refused"));
    const registry = AtomRegistry.make();
    const stop = startNeverAutoMigration(registry, {
      excludedHereAtom: Atom.make(excludedHere),
      serverConfigsAtom: current,
      initialConfigValueAtom: () => opened,
      sessionStateAtom: () => access,
      updateSettings: { label: "save", run: save },
    });
    return {
      saves: () => save.mock.calls.map(([, input]) => input),
      show: (config: ServerConfig) => registry.set(current, new Map([[environmentId, config]])),
      open: (config: ServerConfig | null) => registry.set(opened, config),
      grant: (scope: string) => registry.set(access, session(scope)),
      stop,
    };
  };

  it("hands this client's exclusion to the machine once per connection, even if that fails", () => {
    const client = migrateNeverAuto([environmentId]);
    // Before the connection opens, the value comes from the cache.
    client.show(machine(null));
    client.grant(AuthSettingsWriteScope);
    expect(client.saves()).toEqual([]);
    client.open(machine(null));
    const save = { environmentId, input: { patch: { neverAuto: true } } };
    expect(client.saves()).toEqual([save]);
    client.show(machine(null));
    client.grant(AuthSettingsWriteScope);
    expect(client.saves()).toEqual([save]);
    client.open(null);
    client.open(machine(null));
    expect(client.saves()).toEqual([save, save]);
    client.stop();
  });

  it.each([
    { name: "someone chose since it connected", current: machine(false), opened: machine(null) },
    { name: "someone chose before it reconnected", current: machine(null), opened: machine(false) },
    { name: "the server is older", current: machine(null, true), opened: machine(null, true) },
    { name: "it may not change settings", scope: AuthOrchestrationReadScope },
    { name: "it never excluded the machine", excludedHere: [] },
  ])(
    "leaves the machine's Never auto alone when $name",
    ({ current = machine(null), opened = machine(null), scope, excludedHere }) => {
      const client = migrateNeverAuto(excludedHere ?? [environmentId]);
      client.grant(scope ?? AuthSettingsWriteScope);
      client.show(current);
      client.open(opened);
      expect(client.saves()).toEqual([]);
      client.stop();
    },
  );

  it("does not wait out a machine that hangs once another one has answered", async () => {
    vi.useFakeTimers();
    try {
      const projects = ["hanging", "ready"].map((id) =>
        makeProject(id, "/", { environmentId: EnvironmentId.make(id) }),
      );
      const picked = vi.fn();
      void pickBalancedProject({
        now: () => now,
        project: projects[0]!,
        projects,
        selection: { instanceId, model: "model" },
        connected: new Set(projects.map((project) => project.environmentId)),
        excluded: new Set(),
        config: () => config,
        read: (id) => (id === "hanging" ? new Promise(() => {}) : Promise.resolve(resources)),
      }).then(picked);
      await vi.advanceTimersByTimeAsync(499);
      expect(picked).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(picked).toHaveBeenCalledExactlyOnceWith(projects[1]);
    } finally {
      vi.useRealTimers();
    }
  });

  const signedIn = (
    auth: Omit<ServerProviderAuth, "status">,
    usedPercent?: number,
    id = "codex",
    minute = 0,
  ) =>
    ({
      ...config.providers[0],
      instanceId: ProviderInstanceId.make(id),
      auth: { status: "authenticated", ...auth },
      ...(usedPercent !== undefined && {
        usageLimits: {
          checkedAt: `1970-01-01T00:0${minute}:00.000Z`,
          windows: [{ id: "primary", kind: "session", label: "Session", usedPercent }],
        },
      }),
    }) as ServerProvider;
  const codex = (email: string, usedPercent?: number, id?: string, minute?: number) =>
    signedIn({ type: "chatgpt", email }, usedPercent, id, minute);
  const apiKey = (id?: string) => signedIn({ type: "apiKey" }, undefined, id);
  const claude = (plan: string, usedPercent: number) => ({
    ...signedIn({ type: plan }, usedPercent),
    driver: ProviderDriverKind.make("claudeAgent"),
  });
  const hub: UsageLimitSourceSnapshots[number] = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy",
    label: "Hub",
    origin: "http://hub:8317",
    checkedAt: "1970-01-01T00:00:00.000Z",
    accounts: [
      {
        id: "account",
        driver: ProviderDriverKind.make("codex"),
        usageLimits: { checkedAt: "1970-01-01T00:00:00.000Z", windows: [] },
      },
    ],
  };
  const usageLimitSources = [
    hub,
    { ...hub, origin: "http://mixed-hub:8317", unreadProviders: ["vertex"] },
  ];

  it.each([
    {
      name: "passes over a used-up account while another machine can run the model",
      big: [codex("a@x.test", 100)],
      small: [codex("b@x.test", 40)],
      picks: ["small", "codex"],
    },
    {
      name: "would rather queue on a busy machine than be refused by a used-up account",
      big: [codex("a@x.test", 100)],
      small: [codex("b@x.test", 40)],
      smallCpu: 0.97,
      picks: ["small", "codex"],
    },
    {
      name: "does not hold unknown usage against a machine",
      big: [codex("a@x.test")],
      small: [codex("b@x.test", 40)],
      picks: ["big", "codex"],
    },
    {
      name: "goes by load alone when every account is used up",
      big: [codex("a@x.test", 100)],
      small: [codex("b@x.test", 100)],
      picks: ["big", "codex"],
    },
    {
      name: "goes by load alone when both use one account, however old a reading is",
      big: [codex("a@x.test", 100, "codex", 1)],
      small: [codex("a@x.test", 40)],
      picks: ["big", "codex"],
    },
    {
      name: "switches to an instance with usage left on the same machine",
      big: [codex("a@x.test", 100), codex("c@x.test", 40, "codex_2")],
      small: [codex("b@x.test", 40)],
      picks: ["big", "codex_2"],
    },
    {
      name: "keeps a used-up subscription rather than an API key or an address of unknown billing",
      big: [codex("a@x.test", 100), apiKey("codex_2")],
      small: [
        signedIn({ type: "chatgpt", endpoint: "http://elsewhere:8317" }),
        signedIn({ type: "chatgpt", endpoint: "http://mixed-hub:8317" }, undefined, "codex_2"),
      ],
      picks: ["big", "codex"],
    },
    {
      name: "keeps a subscription on a busy machine when the idle one has an API key",
      big: [codex("a@x.test")],
      bigCpu: 0.97,
      small: [apiKey("codex_2")],
      picks: ["big", "codex"],
    },
    {
      name: "keeps an API key on a busy machine when the idle one has a subscription",
      big: [apiKey()],
      bigCpu: 0.97,
      small: [codex("b@x.test", 40)],
      picks: ["big", "codex"],
    },
    {
      name: "keeps unknown billing on a busy machine when the idle one has an API key",
      big: [signedIn({})],
      bigCpu: 0.97,
      small: [apiKey()],
      picks: ["big", "codex"],
    },
    {
      name: "does not leave a used-up account for unknown billing",
      big: [signedIn({}, 100)],
      small: [signedIn({}, 40)],
      picks: ["big", "codex"],
    },
    {
      name: "leaves a used-up Claude plan for another one",
      big: [claude("max", 100)],
      small: [claude("team", 40)],
      picks: ["small", "codex"],
    },
    {
      name: "leaves a used-up subscription for the accounts behind a hub",
      big: [codex("a@x.test", 100)],
      small: [signedIn({ type: "apiKey", endpoint: "http://hub:8317" })],
      picks: ["small", "codex"],
    },
  ])("$name", async ({ big, bigCpu = 0.2, small, smallCpu = 0.2, picks }) => {
    const providers = new Map([
      [EnvironmentId.make("big"), big],
      [EnvironmentId.make("small"), small],
    ]);
    const projects = [...providers.keys()].map((id) => makeProject(id, "/", { environmentId: id }));
    const selection = { instanceId, model: "model" };
    const picked = await pickBalancedProject({
      now: () => now,
      project: projects[0]!,
      projects,
      selection,
      connected: new Set(providers.keys()),
      excluded: new Set(),
      config: (id) => ({ ...config, providers: providers.get(id)!, usageLimitSources }),
      read: async (id) =>
        id === "big"
          ? { ...resources, cpuCount: 16, cpuUtilization: bigCpu }
          : { ...resources, cpuUtilization: smallCpu },
    });
    const { instanceId: runsOn } = resolveBalancedModelSelection({
      selection,
      source: { providers: big, usageLimitSources },
      targetProviders: providers.get(picked!.environmentId)!,
      targetProjectId: null,
      targetUsage: { sources: usageLimitSources, now },
    });
    expect([picked?.environmentId, runsOn]).toEqual(picks);
  });

  it("tries the next machine when the best cannot open its scratch folder", async () => {
    const cpuCounts = new Map([
      [EnvironmentId.make("smallest"), 4],
      [EnvironmentId.make("best"), 16],
      [EnvironmentId.make("second"), 8],
    ]);
    const opened: Array<string> = [];
    const picked = await pickBalancedProject({
      now: () => now,
      project: makeProject("draft", "/draft", { isScratch: true }),
      projects: [],
      selection: { instanceId, model: "model" },
      connected: new Set(cpuCounts.keys()),
      excluded: new Set(),
      config: () => config,
      read: async (id) => ({ ...resources, cpuCount: cpuCounts.get(id)! }),
      openScratch: async (id) => {
        opened.push(id);
        return id === "best" ? null : makeProject("scratch", "/scratch", { environmentId: id });
      },
    });
    expect(picked?.environmentId).toBe("second");
    expect(opened).toEqual(["best", "second"]);
  });

  it("matches an enabled same-driver provider instance across hosts and remaps modelSelection", () => {
    const makeProvider = (
      instanceId: string,
      driver: string,
      overrides: Partial<ServerProvider> = {},
    ): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      availability: "available",
      version: null,
      checkedAt: "2026-12-15T14:00:00.000Z",
      models: [
        { slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      ...overrides,
    });
    const miniProviders = [makeProvider("antigravity", "antigravity")];
    const airProviders = [
      makeProvider("antigravity", "antigravity", { enabled: false }),
      makeProvider("antigravity_easyproxy", "antigravity"),
    ];
    const matchedOnAir = findMatchingBalancedProvider({
      source: { providers: miniProviders },
      providers: airProviders,
      projectId: null,
      preferredInstanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      model: "gemini-4-neon",
      usage: { sources: [] },
    });
    expect(matchedOnAir?.instanceId).toBe("antigravity_easyproxy");

    const remapped = resolveBalancedModelSelection({
      selection: {
        instanceId: ProviderInstanceId.make("antigravity"),
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "medium" }],
      },
      source: { providers: miniProviders },
      targetProviders: airProviders,
      targetProjectId: null,
      targetUsage: { sources: [], now },
    });
    expect(remapped).toEqual({
      instanceId: ProviderInstanceId.make("antigravity_easyproxy"),
      model: "gemini-4-neon",
      options: [{ id: "thought_level", value: "medium" }],
    });

    // A list still loading cannot rule the model out, but never beats a provider that has it.
    const checking = makeProvider("antigravity", "antigravity", {
      installed: false,
      status: "warning",
      auth: { status: "unknown" },
      models: [],
    });
    const withoutModel = makeProvider("antigravity", "antigravity", {
      models: [{ slug: "gemini-3", name: "Gemini 3", isCustom: false, capabilities: null }],
    });
    const match = (providers: ServerProvider[], keepPreferred = false) =>
      findMatchingBalancedProvider({
        source: { providers: miniProviders },
        providers,
        projectId: null,
        preferredInstanceId: ProviderInstanceId.make("antigravity"),
        driver: ProviderDriverKind.make("antigravity"),
        model: "gemini-4-neon",
        keepPreferred,
        usage: { sources: [] },
      })?.instanceId ?? null;
    expect(match([checking])).toBe("antigravity");
    expect(match([checking, airProviders[1]!])).toBe("antigravity_easyproxy");
    // On the draft's own host that would swap the account the user picked.
    expect(match([checking, airProviders[1]!], true)).toBe("antigravity");
    expect(match([withoutModel, airProviders[1]!], true)).toBe("antigravity_easyproxy");
    expect(match([withoutModel])).toBeNull();
  });
});
const repositoryIdentity = {
  canonicalKey: "github.com/t3tools/t3code",
  locator: {
    source: "git-remote" as const,
    remoteName: "upstream",
    remoteUrl: "https://github.com/t3tools/t3code.git",
  },
  provider: SourceControlProviderKind.make("github"),
  owner: "t3tools",
  name: "t3code",
  displayName: "T3 Code",
};

function makeProject(
  id: string,
  workspaceRoot: string,
  overrides: Partial<EnvironmentProject> = {},
): EnvironmentProject {
  return {
    environmentId,
    id: ProjectId.make(id),
    title: id,
    workspaceRoot,
    repositoryIdentity,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function settings(
  mode: ProjectGroupingSettings["sidebarProjectGroupingMode"],
  overrides: ProjectGroupingSettings["sidebarProjectGroupingOverrides"] = {},
): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode: mode,
    sidebarProjectGroupingOverrides: overrides,
  };
}

describe("buildProjectGroups", () => {
  it.each(["repository"] as const)(
    "coalesces scratch homes in %s mode without merging ordinary same-title projects",
    (mode) => {
      const remoteEnvironmentId = EnvironmentId.make("remote");
      const projects = [
        makeProject("scratch-local", "/local/scratch", {
          title: "No project",
          isScratch: true,
          repositoryIdentity: null,
        }),
        makeProject("scratch-remote", "/remote/scratch", {
          title: "No project",
          environmentId: remoteEnvironmentId,
          isScratch: true,
        }),
        makeProject("scratch-duplicate", "/remote/scratch/", {
          title: "No project",
          environmentId: remoteEnvironmentId,
          isScratch: true,
          repositoryIdentity: null,
          updatedAt: "2026-07-02T00:00:00.000Z",
        }),
        makeProject("ordinary", "/ordinary", { title: "No project" }),
        makeProject("reserved-collision", "/other", {
          title: "No project",
          repositoryIdentity: { ...repositoryIdentity, canonicalKey: "\0no-project" },
        }),
      ];
      const groups = buildProjectGroups({
        projects,
        groupScratchProjects: true,
        settings: settings(mode, { [derivePhysicalProjectKey(projects[0]!)]: "separate" }),
        preferredEnvironmentId: remoteEnvironmentId,
      });
      expect(groups).toHaveLength(3);
      const scratch = groups.find((group) => group.representative.isScratch)!;
      expect(scratch.label).toBe("No project");
      expect(scratch.representative.id).toBe(projects[2]?.id);
      expect(scratch.members).toHaveLength(2);
      expect(scratch.memberProjectRefs).toEqual(
        projects.slice(0, 3).map((project) => ({
          environmentId: project.environmentId,
          projectId: project.id,
        })),
      );
      expect(resolveScratchProjectScopeKey(derivePhysicalProjectKey(projects[1]!), projects)).toBe(
        scratch.key,
      );
      expect(resolveScratchProjectScopeKey(derivePhysicalProjectKey(projects[3]!), projects)).toBe(
        derivePhysicalProjectKey(projects[3]!),
      );
      expect(groups.filter((group) => !group.representative.isScratch)).toHaveLength(2);
    },
  );

  it("translates default scratch names in separate groups and keeps custom titles", () => {
    const bracketed: M = (encodedMsg, options) => {
      const english = mSource(encodedMsg, options);
      return `[${english}]` as typeof english;
    };
    const groups = buildProjectGroups(
      {
        projects: [
          makeProject("scratch-default", "/scratch/a", {
            title: "No project",
            isScratch: true,
            repositoryIdentity: null,
          }),
          makeProject("scratch-named", "/scratch/b", {
            title: "Sketches",
            hasCustomTitle: true,
            isScratch: true,
            repositoryIdentity: null,
          }),
          makeProject("scratch-reset", "/scratch/c", {
            title: "No project",
            hasCustomTitle: true,
            isScratch: true,
            repositoryIdentity: null,
          }),
        ],
        settings: settings("repository"),
      },
      bracketed,
    );
    expect(groups.map((group) => group.label)).toEqual([
      "[No project]",
      "Sketches",
      "[No project]",
    ]);
  });

  it("preserves every physical clone as a selectable member in repository modes", () => {
    const projects = [
      makeProject("t3code", "/work/t3code"),
      makeProject("t3code-2", "/work/t3code-2"),
      makeProject("t3code-3", "/work/t3code-3"),
    ];

    for (const mode of ["repository", "repository_path"] as const) {
      const groups = buildProjectGroups({ projects, settings: settings(mode) });
      expect(groups).toHaveLength(1);
      expect(groups[0]?.members.map((member) => member.project.id)).toEqual([
        "t3code",
        "t3code-2",
        "t3code-3",
      ]);
      expect(groups[0]?.memberProjectRefs).toHaveLength(3);
    }
  });

  it("represents a repository group by its root checkout, even when it was added last", () => {
    const remoteEnvironmentId = EnvironmentId.make("remote");
    const local = { ...repositoryIdentity, rootPath: "/work/workspace" };
    const remote = { ...repositoryIdentity, rootPath: "/srv/workspace" };
    const archivedTool = makeProject("old-tool", "/work/workspace/_archive/old-tool", {
      repositoryIdentity: local,
    });
    const app = makeProject("app-a", "/work/workspace/app-a", { repositoryIdentity: local });
    const remoteApp = makeProject("remote-app", "/srv/workspace/app-a", {
      environmentId: remoteEnvironmentId,
      repositoryIdentity: remote,
    });
    const remoteRoot = makeProject("remote-root", "/srv/workspace", {
      environmentId: remoteEnvironmentId,
      repositoryIdentity: remote,
    });
    const root = makeProject("workspace", "/work/workspace", { repositoryIdentity: local });
    const representativeOf = (
      projects: ReadonlyArray<EnvironmentProject>,
      preferredEnvironmentId: EnvironmentId | null = null,
    ) =>
      buildProjectGroups({ projects, settings: settings("repository"), preferredEnvironmentId })[0]
        ?.representative.id;

    expect(representativeOf([archivedTool, app, root])).toBe("workspace");
    expect(representativeOf([archivedTool, app, remoteApp, remoteRoot, root], environmentId)).toBe(
      "workspace",
    );
    expect(
      representativeOf([archivedTool, app, remoteApp, remoteRoot, root], remoteEnvironmentId),
    ).toBe("remote-root");
    // A local root is not worth leaving the current environment for.
    expect(representativeOf([archivedTool, root, remoteApp], remoteEnvironmentId)).toBe(
      "remote-app",
    );
    expect(representativeOf([archivedTool, app])).toBe("old-tool");

    const archivedRoot = { ...root, archivedAt: "2026-04-01T00:00:00.000Z" };
    expect(representativeOf([archivedRoot, app, remoteRoot])).toBe("remote-root");
    expect(representativeOf([archivedRoot, remoteApp], environmentId)).toBe("remote-app");
    expect(
      representativeOf(
        [archivedRoot, { ...remoteApp, archivedAt: "2026-04-01T00:00:00.000Z" }],
        environmentId,
      ),
    ).toBe("workspace");

    // A new thread with no current or last-used project starts from the first project's group.
    const all = [archivedTool, app, remoteApp, remoteRoot, root];
    expect(resolveGroupDefaultProject(archivedTool, all, settings("repository")).id).toBe(
      "workspace",
    );
    expect(resolveGroupDefaultProject(remoteApp, all, settings("repository")).id).toBe(
      "remote-root",
    );
    expect(resolveGroupDefaultProject(archivedTool, all, settings("separate")).id).toBe("old-tool");
  });

  it("moves a new thread off a machine only once none of its providers can run it", () => {
    const local = makeProject("local", "/work/demo", { repositoryIdentity });
    const remote = makeProject("remote", "/srv/demo", {
      environmentId: EnvironmentId.make("remote"),
      repositoryIdentity,
    });
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-04-01T00:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    };
    const opensOn = (localProvider: ServerProvider, remoteConnected = true) =>
      resolveNewThreadProject({
        project: local,
        projects: [local, remote],
        settings: settings("repository"),
        hasReadyProvider: (project) =>
          project === local
            ? projectHasReadyProvider(true, { providers: [localProvider] }, project.id)
            : projectHasReadyProvider(remoteConnected, { providers: [provider] }, project.id),
      }).id;

    const disabled = { ...provider, enabled: false };
    expect(opensOn(provider)).toBe("local");
    expect(opensOn(disabled)).toBe("remote");
    expect(opensOn(disabled, false)).toBe("local");
    // A restarted server reports this until its first check finishes.
    const unchecked = { installed: false, status: "warning", auth: { status: "unknown" } } as const;
    expect(opensOn({ ...provider, ...unchecked })).toBe("local");
    // The check finished, but found no account to run a model on. Old models stay listed.
    const model = { slug: "old", name: "Old", isCustom: false, capabilities: null };
    const checked = { ...provider, ...unchecked, installed: true, version: "1.0.0" };
    expect(opensOn(checked)).toBe("remote");
    expect(opensOn({ ...checked, models: [model] })).toBe("remote");
    expect(opensOn({ ...checked, models: [model], modelsRetained: true })).toBe("local");
  });

  it("groups UNC checkouts against git's forward-slash UNC repository root", () => {
    const uncIdentity = {
      ...repositoryIdentity,
      rootPath: "//localhost/C$/work/workspace",
    };
    const root = makeProject("workspace", "\\\\localhost\\C$\\work\\workspace", {
      repositoryIdentity: uncIdentity,
    });
    const web = makeProject("web", "\\\\LOCALHOST\\C$\\WORK\\WORKSPACE\\apps\\web", {
      repositoryIdentity: uncIdentity,
    });
    const api = makeProject("api", "\\\\localhost\\C$\\work\\workspace\\apps\\api", {
      repositoryIdentity: uncIdentity,
    });

    const groups = buildProjectGroups({
      projects: [root, web, api],
      settings: settings("repository_path"),
    });
    expect(groups.map((group) => group.key)).toEqual([
      "github.com/t3tools/t3code",
      "github.com/t3tools/t3code::apps/web",
      "github.com/t3tools/t3code::apps/api",
    ]);
    expect(isRepositoryRootProject(root)).toBe(true);
    expect(isRepositoryRootProject(web)).toBe(false);
    expect(isSubfolderOfRepositoryGroup("github.com/t3tools/t3code", web)).toBe(true);
  });

  it("does not treat other shares, sibling folders or POSIX `//` roots as UNC repository members", () => {
    const uncIdentity = { ...repositoryIdentity, rootPath: "//localhost/C$/work/workspace" };
    const cases = [
      makeProject("other-share", "\\\\localhost\\D$\\work\\workspace\\apps\\web", {
        repositoryIdentity: uncIdentity,
      }),
      makeProject("sibling-prefix", "\\\\localhost\\C$\\work\\workspace-extra\\apps\\web", {
        repositoryIdentity: uncIdentity,
      }),
      makeProject("posix-double-slash", "/work/workspace/apps/web", {
        repositoryIdentity: { ...repositoryIdentity, rootPath: "//work/workspace" },
      }),
    ];
    for (const project of cases) {
      expect(isSubfolderOfRepositoryGroup("github.com/t3tools/t3code", project)).toBe(false);
    }
  });

  it("keeps a fork apart from its upstream checkout and labels it by its own remote", () => {
    const fork = makeProject("fork", "/work/t3code-fork", {
      repositoryIdentity: {
        ...repositoryIdentity,
        origin: {
          canonicalKey: "github.com/julius/t3code-fork",
          displayName: "julius/t3code-fork",
        },
      },
    });
    const forkWorktree = makeProject("fork-2", "/work/t3code-fork-2", {
      repositoryIdentity: fork.repositoryIdentity,
    });
    const projects = [makeProject("t3code", "/work/t3code"), fork, forkWorktree];

    const groups = buildProjectGroups({ projects, settings: settings("repository") });
    expect(groups.map((group) => group.key)).toEqual([
      "github.com/t3tools/t3code",
      "github.com/julius/t3code-fork",
    ]);
    expect(groups[1]?.members.map((member) => member.project.id)).toEqual(["fork", "fork-2"]);
    expect(groups[1]?.label).toBe("julius/t3code-fork");
  });

  it("applies a physical-project override without dropping its siblings", () => {
    const first = makeProject("t3code", "/work/t3code");
    const second = makeProject("t3code-2", "/work/t3code-2");
    const third = makeProject("t3code-3", "/work/t3code-3");
    const groups = buildProjectGroups({
      projects: [first, second, third],
      settings: settings("repository", {
        [derivePhysicalProjectKey(second)]: "separate",
      }),
    });

    expect(groups).toHaveLength(2);
    expect(groups.flatMap((group) => group.members.map((member) => member.project.id))).toEqual([
      "t3code",
      "t3code-3",
      "t3code-2",
    ]);
  });

  it("dedupes stale registrations at one physical path using the freshest project", () => {
    const stale = makeProject("stale", "/work/t3code", {
      repositoryIdentity: null,
      updatedAt: "2026-07-01T00:00:00.000Z",
    });
    const fresh = makeProject("fresh", "/work/t3code/", {
      updatedAt: "2026-07-02T00:00:00.000Z",
    });

    const groups = buildProjectGroups({
      projects: [stale, fresh],
      settings: settings("repository"),
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.members).toHaveLength(1);
    expect(groups[0]?.representative.id).toBe("fresh");
    expect(groups[0]?.memberProjectRefs).toHaveLength(2);
  });
});

describe("project pins and archives", () => {
  const at = "2026-07-02T00:00:00.000Z";
  const remote = EnvironmentId.make("remote");
  const group = (...projects: EnvironmentProject[]) =>
    buildProjectGroups({ projects, settings: settings("repository") })[0]!;

  it("keeps a project visible while its machines disagree", () => {
    const local = makeProject("local", "/work/t3code");
    const other = makeProject("remote", "/work/t3code", { environmentId: remote });
    const partial = group({ ...local, pinnedAt: at, archivedAt: at }, other);
    expect(partial).toMatchObject({ pinned: true, archived: false });
    expect(group({ ...local, archivedAt: at }, { ...other, archivedAt: at }).archived).toBe(true);
  });
});
