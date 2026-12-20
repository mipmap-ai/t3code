import {
  botConfigurationHosts,
  botHostKey,
  createBotConfigurationDraft,
  editBotField,
  type BotConfigurationHost,
  type BotConfigurationPatch,
  type BotFieldLinks,
} from "@t3tools/client-runtime/bot-configuration";
import {
  botConfigurationScopeIssues,
  botConfigurationScopeKey,
  createBotConfigurationScopeAtom,
} from "@t3tools/client-runtime/bot-configuration-scope";
import { buildBotFleet } from "@t3tools/client-runtime/bot-fleet";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type BotConfigPatchResult,
  type ScheduledTaskListResult,
  type UltraBot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  botFieldImpact,
  botFieldScopes,
  botSavePause,
  botSaveStates,
  commonBotModels,
  defaultBotFieldScope,
  deferredBotHostKeys,
  enabledBotEnvironments,
  fitBotModelOptions,
  freezeBotReview,
  initialBotSelection,
  isBotReviewOutdated,
  rebaseBotConfigurationDraft,
  toggleBotSelection,
  unavailableBotSelection,
  unseenBotReviewHosts,
} from "./botConfigure.logic.ts";
import {
  hasUnsavedBotConfiguration,
  readBotConfigureSession,
  runBotConfigureSave,
  setBotConfigureSession,
} from "./botConfigureSession.ts";
import {
  buildBotFleetRows,
  scopeBotFleetEnvironments,
  type BotFleetEnvironment,
  type BotFleetProjectScope,
} from "./botFleetPresentation.logic.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");

const bot = (overrides: Partial<UltraBot> = {}): UltraBot => ({
  id: "scout",
  name: "Scout",
  description: "",
  instructions: "Watch the queue",
  enabled: true,
  projectId: ProjectId.make("project"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-a" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
  ...overrides,
});

const host = (
  environmentId: EnvironmentId,
  options: {
    bot?: Partial<UltraBot>;
    links?: BotFieldLinks;
    revision?: number;
    status?: BotConfigurationHost["status"];
    models?: BotConfigurationHost["models"];
  } = {},
): BotConfigurationHost => ({
  environmentId,
  bot: bot(options.bot),
  revision: options.revision ?? 3,
  configPatchVersion: 1,
  links: options.links ?? {},
  status: options.status ?? "ready",
  models: options.models,
});

const key = (environmentId: EnvironmentId) => botHostKey({ environmentId, bot: bot() });

const counter = () => {
  let group = 0;
  let operation = 0;
  return { newGroupId: () => `group-${++group}`, newOperationId: () => `op-${++operation}` };
};

const applied = (patch: BotConfigurationPatch): BotConfigPatchResult => ({
  status: "applied",
  version: 1,
  operationId: patch.input.operationId,
  botId: patch.input.botId,
  revision: patch.input.expectedRevision + 1,
  changedFields: Object.keys(patch.input.set ?? {}),
  linkChangedFields: [],
  appliedAt: "2026-12-20T00:00:00.000Z",
  replayed: false,
});

describe("Configure selection", () => {
  it("starts on every editable installation, or the one the user came from", () => {
    const hosts = [host(envA), host(envB, { status: "offline" }), host(envC)];
    expect(initialBotSelection(hosts)).toEqual([key(envA), key(envC)]);
    expect(initialBotSelection(hosts, envC)).toEqual([key(envC)]);
    // An unreachable preferred host falls back to every editable one.
    expect(initialBotSelection(hosts, envB)).toEqual([key(envA), key(envC)]);
  });

  it("never moves staged edits to other destinations or empties the selection", () => {
    const hosts = [host(envA), host(envB), host(envC, { status: "denied" })];
    const draft = createBotConfigurationDraft(hosts, [key(envA)]);
    expect(toggleBotSelection(draft, hosts, key(envA))).toBeNull();
    expect(toggleBotSelection(draft, hosts, key(envC))).toBeNull();
    expect(toggleBotSelection(draft, hosts, key(envB))?.selected).toEqual([key(envA), key(envB)]);
    const edited = editBotField(draft, "instructions", "New", "once");
    expect(toggleBotSelection(edited, hosts, key(envB))).toBeNull();
  });

  it("lets a staged edit drop only an unavailable destination, keeping its edits and base", () => {
    const hosts = [host(envA), host(envB), host(envC)];
    const edited = editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "name",
      "Sentinel",
      "once",
    );
    const later = [host(envA), host(envB, { status: "denied" })];
    expect(unavailableBotSelection(edited, later)).toEqual([key(envB), key(envC)]);
    expect(toggleBotSelection(edited, later, key(envA))).toBeNull();
    const dropped = toggleBotSelection(edited, later, key(envC))!;
    expect(dropped.selected).toEqual([key(envA), key(envB)]);
    expect(dropped.edits).toBe(edited.edits);
    expect(dropped.base).toBe(edited.base);
  });
});

describe("link choices", () => {
  const linkedAC = () => [
    host(envA, { links: { instructions: "g1" } }),
    host(envB),
    host(envC, { links: { instructions: "g1" } }),
  ];

  it("offers linking only for several hosts and widening only when a link reaches outside", () => {
    const hosts = linkedAC();
    expect(botFieldScopes(hosts, [key(envB)], "instructions")).toEqual(["once"]);
    expect(botFieldScopes(hosts, [key(envA), key(envB)], "instructions")).toEqual([
      "once",
      "linked",
      "withLinked",
    ]);
    expect(defaultBotFieldScope(hosts, [key(envA), key(envC)], "instructions")).toBe("linked");
    expect(defaultBotFieldScope(hosts, [key(envA), key(envB)], "instructions")).toBe("once");
  });

  it("shows a link-only change on C when A and B are edited, without touching C's value", () => {
    const hosts = linkedAC();
    const draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);
    const impact = botFieldImpact(draft, hosts, "instructions", "Triage", "once");
    expect(impact).toMatchObject({
      changes: true,
      outsideValue: [],
      outsideLinkOnly: [key(envC)],
      issues: [],
    });
    const { review } = freezeBotReview(
      editBotField(draft, "instructions", "Triage", "once"),
      hosts,
      counter(),
    );
    const cPatch = review.patches.find(({ environmentId }) => environmentId === envC);
    expect(cPatch?.input.set).toBeUndefined();
    expect(cPatch?.input.links).toEqual([{ field: "instructions", linkGroupId: null }]);

    const widened = botFieldImpact(draft, hosts, "instructions", "Triage", "withLinked");
    expect(widened.outsideValue).toEqual([key(envC)]);
  });

  it("reports an unchanged value as nothing to stage", () => {
    const hosts = [host(envA), host(envB)];
    const draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);
    expect(botFieldImpact(draft, hosts, "instructions", "Watch the queue", "once").changes).toBe(
      false,
    );
  });
});

describe("models", () => {
  it("offers only models and option values every target accepts", () => {
    const hosts = [
      host(envA, {
        models: [
          { model: "gpt-a", options: [{ id: "effort", values: ["low", "high"] }] },
          { model: "gpt-b" },
        ],
      }),
      host(envB, { models: [{ model: "gpt-a", options: [{ id: "effort", values: ["high"] }] }] }),
      host(envC),
    ];
    expect(commonBotModels(hosts, [key(envA), key(envB)])).toEqual({
      models: [{ model: "gpt-a", options: [{ id: "effort", values: ["high"] }] }],
      unreported: [],
    });
    expect(commonBotModels(hosts, [key(envA), key(envC)])).toEqual({
      models: [],
      unreported: [key(envC)],
    });
    const { models } = commonBotModels(hosts, [key(envA), key(envB)]);
    expect(
      fitBotModelOptions({ model: "gpt-a", options: [{ id: "effort", value: "low" }] }, models),
    ).toEqual({ model: "gpt-a" });
  });
});

describe("review and save", () => {
  it("marks a review outdated when a host changes after it was shown", () => {
    const hosts = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
      "instructions",
      "New",
      "linked",
    );
    const frozen = freezeBotReview(draft, hosts, counter());
    expect(isBotReviewOutdated(frozen, draft, hosts)).toBe(false);
    const moved = [host(envA), host(envB, { bot: { instructions: "Other" }, revision: 4 })];
    expect(isBotReviewOutdated(frozen, draft, moved)).toBe(true);
    // Review again keeps the staged value but plans from what each host holds now.
    const rebased = rebaseBotConfigurationDraft(draft, moved);
    expect(rebased.edits).toEqual(draft.edits);
    expect(freezeBotReview(rebased, moved, counter()).review.ready).toBe(true);
  });

  it("retries only unanswered hosts with the same operations and reports conflicts", async () => {
    const id = "logical-retry";
    const hosts = [host(envA), host(envB), host(envC)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "name",
      "Sentinel",
      "once",
    );
    const frozen = freezeBotReview(draft, hosts, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    expect(hasUnsavedBotConfiguration()).toBe(true);

    const sent: BotConfigurationPatch[] = [];
    const flaky = async (patch: BotConfigurationPatch) => {
      sent.push(patch);
      if (patch.environmentId === envB) throw new Error("socket closed");
      if (patch.environmentId === envC)
        return {
          status: "conflict",
          version: 1,
          operationId: patch.input.operationId,
          botId: patch.input.botId,
          expectedRevision: 3,
          currentRevision: 5,
        } satisfies BotConfigPatchResult;
      return applied(patch);
    };
    const describe = (error: unknown) => String(error);
    expect(await runBotConfigureSave(id, hosts, flaky, counter(), describe, false)).toBe(
      "incomplete",
    );
    const progress = readBotConfigureSession(id)!.progress!;
    expect(Object.fromEntries(botSaveStates(frozen.review, progress))).toEqual({
      [key(envA)]: { kind: "saved" },
      [key(envB)]: { kind: "waiting" },
      [key(envC)]: { kind: "conflict" },
    });
    // After a conflict nothing more is sent until the user reviews again.
    sent.length = 0;
    await runBotConfigureSave(
      id,
      hosts,
      async (patch) => applied(patch),
      counter(),
      describe,
      false,
    );
    expect(sent).toEqual([]);
    setBotConfigureSession(id, null);
  });

  it("resends a lost reply unchanged and finishes without touching saved hosts", async () => {
    const id = "logical-lost-reply";
    const hosts = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "limitMinutes",
      30,
      "linked",
    );
    const frozen = freezeBotReview(draft, hosts, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    const first: BotConfigurationPatch[] = [];
    await runBotConfigureSave(
      id,
      hosts,
      async (patch) => {
        first.push(patch);
        if (patch.environmentId === envB) throw new Error("timeout");
        return applied(patch);
      },
      counter(),
      String,
      false,
    );
    const retried: BotConfigurationPatch[] = [];
    expect(
      await runBotConfigureSave(
        id,
        hosts,
        async (patch) => {
          retried.push(patch);
          return applied(patch);
        },
        counter(),
        String,
        false,
      ),
    ).toBe("complete");
    expect(retried).toEqual([first.find(({ environmentId }) => environmentId === envB)]);
    expect(readBotConfigureSession(id)).toBeNull();
  });

  it("tells an offline link repair apart from one whose reply was lost", async () => {
    const id = "logical-deferred";
    const offline = [
      host(envA, { links: { instructions: "g1" } }),
      host(envB),
      host(envC, { links: { instructions: "g1" }, status: "offline" }),
    ];
    const draft = editBotField(
      createBotConfigurationDraft(offline, [key(envA), key(envB)]),
      "instructions",
      "Triage",
      "once",
    );
    const frozen = freezeBotReview(draft, offline, counter());
    // The offline host is link-only, and the review must still call it out as deferred.
    expect(frozen.review.hosts.find((entry) => entry.key === key(envC))).toMatchObject({
      linkOnly: true,
    });
    expect([...deferredBotHostKeys(frozen.review, null)]).toEqual([key(envC)]);
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });

    const sent: BotConfigurationPatch[] = [];
    await runBotConfigureSave(
      id,
      offline,
      async (patch) => {
        sent.push(patch);
        return applied(patch);
      },
      counter(),
      String,
      false,
    );
    expect(sent.map(({ environmentId }) => environmentId)).toEqual([envA, envB]);
    const waiting = readBotConfigureSession(id)!.progress!;
    expect(botSavePause(waiting)).toBe("waiting");
    expect(botSaveStates(frozen.review, waiting).get(key(envC))).toEqual({ kind: "link-pending" });

    const back = [offline[0]!, offline[1]!, host(envC, { links: { instructions: "g1" } })];
    sent.length = 0;
    await runBotConfigureSave(
      id,
      back,
      async (patch) => {
        sent.push(patch);
        throw new Error("timeout");
      },
      counter(),
      String,
      false,
    );
    const lost = readBotConfigureSession(id)!.progress!;
    expect(botSavePause(lost)).toBe("interrupted");
    expect(botSaveStates(frozen.review, lost).get(key(envC))).toEqual({ kind: "waiting" });
    expect([...deferredBotHostKeys(frozen.review, lost)]).toEqual([key(envC)]);

    const resent: BotConfigurationPatch[] = [];
    expect(
      await runBotConfigureSave(
        id,
        back,
        async (patch) => {
          resent.push(patch);
          return applied(patch);
        },
        counter(),
        String,
        false,
      ),
    ).toBe("complete");
    expect(resent).toEqual(sent);
  });

  it("sends nothing while a hidden link member blocks the edit, or while a save runs", async () => {
    const id = "logical-blocked";
    const hosts = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "name",
      "Sentinel",
      "once",
    );
    const frozen = freezeBotReview(draft, hosts, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    const sent: BotConfigurationPatch[] = [];
    const record = async (patch: BotConfigurationPatch) => {
      sent.push(patch);
      return applied(patch);
    };
    expect(await runBotConfigureSave(id, hosts, record, counter(), String, true)).toBe("skipped");
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: true, failure: null });
    expect(await runBotConfigureSave(id, hosts, record, counter(), String, false)).toBe("skipped");
    expect(sent).toEqual([]);
    setBotConfigureSession(id, null);
  });
});

// ── Settings scope ──────────────────────────────────────────────────────────

const presentation = (label: string, enabled = true) => ({ entry: { enabled, target: { label } } });

/** One "scout" installation per host, the way a host's live catalog lists it. */
const catalogOf = (
  options: { readonly projectId?: string; readonly links?: BotFieldLinks } = {},
): ScheduledTaskListResult => ({
  bots: [bot({ projectId: ProjectId.make(options.projectId ?? "project") })],
  botIdentities: [
    {
      botId: "scout",
      logicalBotId: "scout",
      revision: 3,
      fieldLinks: Object.entries(options.links ?? {}).map(([field, linkGroupId]) => ({
        field: field as keyof BotFieldLinks,
        linkGroupId: linkGroupId!,
      })),
    },
  ],
  botFeatures: { skills: true, cloud: false, fleetVersion: 1, configPatchVersion: 1 },
  tasks: [],
});

/**
 * What Configure sees: the Settings-scoped Fleet's configuration hosts, plus every enabled host's
 * catalog for the guard, as the Nitro hook composes them.
 */
const scopedConfiguration = (
  catalogs: ReadonlyMap<EnvironmentId, ScheduledTaskListResult>,
  presentations: Parameters<typeof enabledBotEnvironments>[0],
  inScope: readonly EnvironmentId[],
  project: BotFleetProjectScope | null = null,
) => {
  const enabled = enabledBotEnvironments(presentations);
  const environments = scopeBotFleetEnvironments(
    inScope
      .filter((environmentId) => enabled.has(environmentId))
      .map((environmentId): BotFleetEnvironment => ({
        environmentId,
        label: enabled.get(environmentId)!,
        connected: true,
      })),
    project,
  );
  const live = (environmentId: EnvironmentId) => AsyncResult.success(catalogs.get(environmentId)!);
  const view = buildBotFleet(
    environments.map(({ environmentId, projectIds }) => ({
      environmentId,
      connected: true,
      projectIds,
      catalog: live(environmentId),
      fleet: null,
      canPatch: true,
    })),
    { window: "7d" },
  );
  const row = buildBotFleetRows(view, environments).find(
    (entry) => entry.logicalBotId === "scout",
  )!;
  const registry = AtomRegistry.make();
  const scopeCatalogs = registry.get(
    createBotConfigurationScopeAtom(
      {
        scheduledTasksLive: ({ environmentId }) => Atom.make(live(environmentId)),
      },
      () => Atom.make("connected" as const),
    )(botConfigurationScopeKey(enabled.keys())),
  );
  registry.dispose();
  return {
    enabled,
    hosts: botConfigurationHosts(row.health, view.hosts, new Map()),
    scopeCatalogs,
  };
};

describe("Settings scope", () => {
  const linkedAC = { instructions: "g1" } satisfies BotFieldLinks;
  const presentations = new Map([
    [envA, presentation("Mini")],
    [envB, presentation("Air")],
    [envC, presentation("Studio")],
    [EnvironmentId.make("env-off"), presentation("Old laptop", false)],
  ]);

  it("blocks an edit linked to a host the scope hides, without reading that host's values", async () => {
    const catalogs = new Map([
      [envA, catalogOf({ links: linkedAC })],
      [envB, catalogOf()],
      [envC, catalogOf({ links: linkedAC })],
    ]);
    const { enabled, hosts, scopeCatalogs } = scopedConfiguration(catalogs, presentations, [
      envA,
      envB,
    ]);
    expect(hosts.map(botHostKey)).toEqual([key(envA), key(envB)]);
    expect(scopeCatalogs.map(({ environmentId }) => environmentId)).toEqual([envA, envB, envC]);

    const draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);
    const linked = editBotField(draft, "instructions", "Watch the release", "linked");
    const issues = botConfigurationScopeIssues(linked, hosts, scopeCatalogs);
    expect(issues).toEqual([
      { kind: "outside-scope", environmentId: envC, field: "instructions", groupId: "g1" },
    ]);
    expect(enabled.get(issues[0]!.environmentId)).toBe("Studio");
    // The plan itself never reaches C; only the guard knows it exists.
    expect(freezeBotReview(linked, hosts, counter()).review.hosts.map((h) => h.key)).toEqual([
      key(envA),
      key(envB),
    ]);

    const id = "logical-scope-host";
    const frozen = freezeBotReview(linked, hosts, counter());
    setBotConfigureSession(id, {
      draft: linked,
      frozen,
      progress: null,
      saving: false,
      failure: null,
    });
    const sent: BotConfigurationPatch[] = [];
    const record = async (patch: BotConfigurationPatch) => {
      sent.push(patch);
      return applied(patch);
    };
    expect(await runBotConfigureSave(id, hosts, record, counter(), String, issues.length > 0)).toBe(
      "skipped",
    );
    expect(sent).toEqual([]);
    setBotConfigureSession(id, null);

    // A field the hidden host is not linked on stays editable for the visible hosts.
    const named = editBotField(draft, "name", "Sentinel", "once");
    expect(botConfigurationScopeIssues(named, hosts, scopeCatalogs)).toEqual([]);
  });

  it("blocks an edit linked to an installation the project filter hides", () => {
    const catalogs = new Map([
      [envA, catalogOf({ links: linkedAC })],
      [envB, catalogOf({ projectId: "side", links: linkedAC })],
      [envC, catalogOf()],
    ]);
    const project: BotFleetProjectScope = {
      members: [envA, envB, envC].map((environmentId) => ({
        project: { environmentId, id: "project" },
      })),
    };
    const { hosts, scopeCatalogs } = scopedConfiguration(
      catalogs,
      presentations,
      [envA, envB, envC],
      project,
    );
    expect(hosts.map(botHostKey)).toEqual([key(envA), key(envC)]);
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA), key(envC)]),
      "instructions",
      "Watch the release",
      "once",
    );
    expect(botConfigurationScopeIssues(draft, hosts, scopeCatalogs)).toEqual([
      { kind: "outside-scope", environmentId: envB, field: "instructions", groupId: "g1" },
    ]);
  });

  it("keeps a reviewed destination that leaves the view, so it blocks until dropped", async () => {
    const catalogs = new Map([
      [envA, catalogOf()],
      [envB, catalogOf()],
      [envC, catalogOf()],
    ]);
    const wide = scopedConfiguration(catalogs, presentations, [envA, envB, envC]).hosts;
    const narrow = scopedConfiguration(catalogs, presentations, [envA, envC]).hosts;
    const draft = editBotField(
      createBotConfigurationDraft(wide, [key(envA), key(envB)]),
      "name",
      "Sentinel",
      "once",
    );
    const id = "logical-scope-narrowed";
    const frozen = freezeBotReview(draft, wide, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    const sent: BotConfigurationPatch[] = [];
    const record = async (patch: BotConfigurationPatch) => {
      sent.push(patch);
      return applied(patch);
    };

    expect(isBotReviewOutdated(frozen, draft, narrow)).toBe(true);
    expect(unseenBotReviewHosts(frozen.review, null, narrow)).toEqual([key(envB)]);
    expect(await runBotConfigureSave(id, narrow, record, counter(), String, false)).toBe("skipped");
    expect(sent).toEqual([]);

    const rebased = rebaseBotConfigurationDraft(draft, narrow);
    expect(rebased.selected).toEqual([key(envA), key(envB)]);
    expect(rebased.base.get(key(envB))).toEqual(draft.base.get(key(envB)));
    const blocked = freezeBotReview(rebased, narrow, counter()).review;
    expect(blocked.ready).toBe(false);
    expect(blocked.issues).toContainEqual({ kind: "missing", key: key(envB) });
    expect(blocked.patches).toEqual([]);

    const restaged = toggleBotSelection(rebased, narrow, key(envB))!;
    const review = freezeBotReview(restaged, narrow, counter()).review;
    expect(review.ready).toBe(true);
    expect(review.patches.map(({ environmentId }) => environmentId)).toEqual([envA]);
    setBotConfigureSession(id, null);
  });

  it("keeps a destination that lost permission, so the review blocks on it", () => {
    const hosts = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "name",
      "Sentinel",
      "once",
    );
    const denied = [host(envA), host(envB, { status: "denied" })];
    const rebased = rebaseBotConfigurationDraft(draft, denied);
    expect(rebased.selected).toEqual([key(envA), key(envB)]);
    const review = freezeBotReview(rebased, denied, counter()).review;
    expect(review.ready).toBe(false);
    expect(review.issues).toContainEqual({ kind: "denied", key: key(envB) });
  });

  it("holds a partial save's retry while a reviewed host is out of view", async () => {
    const catalogs = new Map([
      [envA, catalogOf()],
      [envB, catalogOf()],
    ]);
    const wide = scopedConfiguration(catalogs, presentations, [envA, envB]).hosts;
    const narrow = scopedConfiguration(catalogs, presentations, [envA]).hosts;
    const draft = editBotField(
      createBotConfigurationDraft(wide, wide.map(botHostKey)),
      "name",
      "Sentinel",
      "once",
    );
    const id = "logical-scope-retry";
    const frozen = freezeBotReview(draft, wide, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    const first: BotConfigurationPatch[] = [];
    await runBotConfigureSave(
      id,
      wide,
      async (patch) => {
        first.push(patch);
        if (patch.environmentId === envB) throw new Error("timeout");
        return applied(patch);
      },
      counter(),
      String,
      false,
    );
    const progress = readBotConfigureSession(id)!.progress!;
    expect(unseenBotReviewHosts(frozen.review, progress, narrow)).toEqual([key(envB)]);

    const retried: BotConfigurationPatch[] = [];
    const record = async (patch: BotConfigurationPatch) => {
      retried.push(patch);
      return applied(patch);
    };
    expect(await runBotConfigureSave(id, narrow, record, counter(), String, false)).toBe("skipped");
    expect(retried).toEqual([]);
    expect(await runBotConfigureSave(id, wide, record, counter(), String, false)).toBe("complete");
    expect(retried).toEqual([first.find(({ environmentId }) => environmentId === envB)]);
  });

  it("never revives or overwrites a session discarded while its save was running", async () => {
    const hosts = [host(envA)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA)]),
      "name",
      "Sentinel",
      "once",
    );
    const id = "logical-discarded";
    const frozen = freezeBotReview(draft, hosts, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saving = runBotConfigureSave(
      id,
      hosts,
      async () => {
        await gate;
        throw new Error("socket closed");
      },
      counter(),
      String,
      false,
    );
    setBotConfigureSession(id, null);
    release();
    expect(await saving).toBe("incomplete");
    expect(readBotConfigureSession(id)).toBeNull();
  });
});
