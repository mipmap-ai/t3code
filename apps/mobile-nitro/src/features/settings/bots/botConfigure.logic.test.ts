import {
  botConfigurationHosts,
  botHostKey,
  createBotConfigurationDraft,
  editBotField,
  missingBotReviewHosts,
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
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { BotConfigPatchResult } from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTaskListResult, UltraBot } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "@effect/vitest";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { m } from "../../../i18n/messages.ts";
import {
  BOT_CLEAR_VALUES,
  botFieldImpact,
  botFieldScopes,
  botRepairFooterText,
  botRepairStatusText,
  botRepairWait,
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
  botTextInput,
  botUnseenNotice,
  rebaseBotConfigurationDraft,
  toggleBotSelection,
  unavailableBotSelection,
} from "./botConfigure.logic.ts";
import {
  botConfigureReviewAction,
  botConfigureSessionKey,
  discardBotConfigureSession,
  hasUnsavedBotConfiguration,
  openBotConfigureSession,
  readBotConfigureSession,
  reviewBotConfigureAgain,
  runBotConfigureSave,
  setBotConfigureSession,
  stageBotConfigureDraft,
  type BotConfigureSession,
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
    // Bots grouped only by name are never offered a link.
    expect(botFieldScopes(hosts, [key(envA), key(envB)], "instructions", false)).toEqual([
      "keepLinks",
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

  it("reopens unfinished same-name work, and starts an entry over when nothing is staged", () => {
    const pair = 'same-name:["a","b"]';
    const trio = 'same-name:["a","b","c"]';
    const hosts = [host(envA), host(envB)];
    const clean = createBotConfigurationDraft(hosts, [key(envA)]);
    const session = { frozen: null, progress: null, saving: false, failure: null };
    setBotConfigureSession(pair, { ...session, draft: clean });
    expect(openBotConfigureSession(pair)).toBe(pair);
    expect(readBotConfigureSession(pair)).toBeNull();

    const draft = editBotField(clean, "limitMinutes", 45, "once");
    setBotConfigureSession(pair, { ...session, draft });
    expect(openBotConfigureSession(trio)).toBe(pair);
    expect(readBotConfigureSession(pair)?.draft).toBe(draft);
    expect(openBotConfigureSession("c")).toBe("c");
    setBotConfigureSession(pair, null);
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
  disconnected: readonly EnvironmentId[] = [],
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
      connected: !disconnected.includes(environmentId),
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
    expect(missingBotReviewHosts(frozen.review, null, narrow)).toEqual([key(envB)]);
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
    expect(missingBotReviewHosts(frozen.review, progress, narrow)).toEqual([key(envB)]);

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

  it("holds a deferred repair's Retry while a saved link member is hidden, then sends only the repair", async () => {
    const catalogs = new Map([
      [envA, catalogOf({ links: linkedAC })],
      [envB, catalogOf()],
      [envC, catalogOf({ links: linkedAC })],
    ]);
    const first = scopedConfiguration(catalogs, presentations, [envA, envB, envC], null, [envC]);
    expect(first.hosts.find((h) => h.environmentId === envC)?.status).toBe("stale");
    const draft = editBotField(
      createBotConfigurationDraft(first.hosts, [key(envA), key(envB)]),
      "instructions",
      "Triage",
      "once",
    );
    expect(botConfigurationScopeIssues(draft, first.hosts, first.scopeCatalogs)).toEqual([]);
    const id = "logical-hidden-saved-member";
    const frozen = freezeBotReview(draft, first.hosts, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    const sent: BotConfigurationPatch[] = [];
    const record = async (patch: BotConfigurationPatch) => {
      sent.push(patch);
      return applied(patch);
    };
    await runBotConfigureSave(id, first.hosts, record, counter(), String, false);
    expect(sent.map(({ environmentId }) => environmentId)).toEqual([envA, envB]);
    const waiting = readBotConfigureSession(id)!;
    expect(waiting.progress!.applied).toEqual([key(envA), key(envB)]);
    expect(deferredBotHostKeys(frozen.review, waiting.progress)).toEqual(new Set([key(envC)]));

    // A, saved and unlinked, leaves the view just as C reconnects still on g1.
    const saved = (): ScheduledTaskListResult => {
      const catalog = catalogOf();
      return {
        ...catalog,
        bots: [bot({ instructions: "Triage" })],
        botIdentities: [{ ...catalog.botIdentities![0]!, revision: 4 }],
      };
    };
    const after = new Map([...catalogs, [envA, saved()], [envB, saved()]]);
    const narrow = scopedConfiguration(after, presentations, [envB, envC]).hosts;
    expect(missingBotReviewHosts(frozen.review, waiting.progress, narrow)).toEqual([key(envA)]);
    expect(botConfigureReviewAction({ ...waiting, frozen }, false)).toBe("retry");
    expect(botUnseenNotice(waiting.progress, [key(envA)])).toEqual({
      kind: "retry",
      owed: [],
      saved: [key(envA)],
    });
    expect(reviewBotConfigureAgain(id, narrow, counter(), true)).toBe(false);
    expect(stageBotConfigureDraft(id, draft, null)).toBe(false);
    sent.length = 0;
    expect(await runBotConfigureSave(id, narrow, record, counter(), String, false)).toBe("skipped");
    expect(sent).toEqual([]);
    expect(readBotConfigureSession(id)).toBe(waiting);

    const back = scopedConfiguration(after, presentations, [envA, envB, envC]).hosts;
    expect(missingBotReviewHosts(frozen.review, waiting.progress, back)).toEqual([]);
    expect(await runBotConfigureSave(id, back, record, counter(), String, false)).toBe("complete");
    expect(sent.map(({ environmentId, input }) => [environmentId, input.links])).toEqual([
      [envC, [{ field: "instructions", linkGroupId: null }]],
    ]);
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
    expect(await saving).toBe("superseded");
    expect(readBotConfigureSession(id)).toBeNull();
  });

  it("refuses a fresh review while a retry is in flight, even when a host leaves the view", async () => {
    const id = "logical-inflight-review";
    const wide = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(wide, wide.map(botHostKey)),
      "name",
      "Sentinel",
      "once",
    );
    const frozen = freezeBotReview(draft, wide, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    await runBotConfigureSave(
      id,
      wide,
      async (patch) => {
        if (patch.environmentId === envB) throw new Error("timeout");
        return applied(patch);
      },
      counter(),
      String,
      false,
    );
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const retrying = runBotConfigureSave(
      id,
      wide,
      async (patch) => {
        await gate;
        return applied(patch);
      },
      counter(),
      String,
      false,
    );
    // envB drops out of the Settings scope while its resent patch is still unanswered.
    const narrow = [wide[0]!];
    expect(reviewBotConfigureAgain(id, narrow, counter(), true)).toBe(false);
    expect(readBotConfigureSession(id)!.frozen).toBe(frozen);
    release();
    expect(await retrying).toBe("complete");
    expect(readBotConfigureSession(id)).toBeNull();
  });

  it("reports a save whose session was replaced as superseded, leaving the new session alone", async () => {
    const id = "logical-replaced";
    const hosts = [host(envA)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA)]),
      "name",
      "Sentinel",
      "once",
    );
    setBotConfigureSession(id, {
      draft,
      frozen: freezeBotReview(draft, hosts, counter()),
      progress: null,
      saving: false,
      failure: null,
    });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saving = runBotConfigureSave(
      id,
      hosts,
      async (patch) => {
        await gate;
        return applied(patch);
      },
      counter(),
      String,
      false,
    );
    const replacement = {
      draft,
      frozen: freezeBotReview(draft, hosts, counter()),
      progress: null,
      saving: false,
      failure: null,
    };
    setBotConfigureSession(id, replacement);
    release();
    expect(await saving).toBe("superseded");
    expect(readBotConfigureSession(id)).toBe(replacement);
    setBotConfigureSession(id, null);
  });
});

describe("missing installation after a partial save", () => {
  const reviewing = (id: string) => {
    const session = readBotConfigureSession(id)!;
    return { ...session, frozen: session.frozen! };
  };
  const record = (sent: BotConfigurationPatch[]) => async (patch: BotConfigurationPatch) => {
    sent.push(patch);
    return applied(patch);
  };

  it("keeps a missing deferred link repair outside the selection until it returns", async () => {
    const id = "logical-missing-repair";
    const linked = [
      host(envA, { links: { instructions: "g1" } }),
      host(envB),
      host(envC, { links: { instructions: "g1" }, status: "offline" }),
    ];
    const draft = editBotField(
      createBotConfigurationDraft(linked, [key(envA), key(envB)]),
      "instructions",
      "Triage",
      "once",
    );
    const frozen = freezeBotReview(draft, linked, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    const sent: BotConfigurationPatch[] = [];
    await runBotConfigureSave(id, linked, record(sent), counter(), String, false);
    expect(sent.map(({ environmentId }) => environmentId)).toEqual([envA, envB]);
    const waiting = readBotConfigureSession(id)!;
    expect(waiting.progress!.applied).toEqual([key(envA), key(envB)]);

    const without = linked.slice(0, 2);
    expect(missingBotReviewHosts(frozen.review, waiting.progress, without)).toEqual([key(envC)]);
    // Retry is the only way on, and it stays disabled while C is out of view.
    expect(botConfigureReviewAction(reviewing(id), false)).toBe("retry");
    expect(reviewBotConfigureAgain(id, without, counter(), true)).toBe(false);
    expect(stageBotConfigureDraft(id, draft, null)).toBe(false);
    expect(readBotConfigureSession(id)).toBe(waiting);
    sent.length = 0;
    expect(await runBotConfigureSave(id, without, record(sent), counter(), String, false)).toBe(
      "skipped",
    );
    expect(sent).toEqual([]);

    const back = [...without, host(envC, { links: { instructions: "g1" } })];
    expect(await runBotConfigureSave(id, back, record(sent), counter(), String, false)).toBe(
      "complete",
    );
    expect(sent.map(({ environmentId, input }) => [environmentId, input.links])).toEqual([
      [envC, [{ field: "instructions", linkGroupId: null }]],
    ]);
  });

  it("resends a lost reply's exact operation once its installation returns", async () => {
    const id = "logical-missing-lost-reply";
    const hosts = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "name",
      "Sentinel",
      "once",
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
    const partial = readBotConfigureSession(id)!;
    const narrow = [hosts[0]!];
    expect(missingBotReviewHosts(frozen.review, partial.progress, narrow)).toEqual([key(envB)]);
    expect(botConfigureReviewAction(reviewing(id), false)).toBe("retry");
    expect(reviewBotConfigureAgain(id, narrow, counter(), true)).toBe(false);
    expect(reviewBotConfigureAgain(id, narrow, counter(), false)).toBe(false);
    expect(readBotConfigureSession(id)).toBe(partial);

    const retried: BotConfigurationPatch[] = [];
    expect(await runBotConfigureSave(id, narrow, record(retried), counter(), String, false)).toBe(
      "skipped",
    );
    expect(await runBotConfigureSave(id, hosts, record(retried), counter(), String, false)).toBe(
      "complete",
    );
    expect(retried).toEqual([first.find(({ environmentId }) => environmentId === envB)]);
  });

  it("still offers a fresh review after a genuine conflict", async () => {
    const id = "logical-missing-conflict";
    const hosts = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "name",
      "Sentinel",
      "once",
    );
    const frozen = freezeBotReview(draft, hosts, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    await runBotConfigureSave(
      id,
      hosts,
      async (patch) =>
        patch.environmentId === envB
          ? ({
              status: "conflict",
              version: 1,
              operationId: patch.input.operationId,
              botId: patch.input.botId,
              expectedRevision: 3,
              currentRevision: 4,
            } satisfies BotConfigPatchResult)
          : applied(patch),
      counter(),
      String,
      false,
    );
    expect(readBotConfigureSession(id)!.progress!.needsReview).toEqual([key(envB)]);
    expect(botConfigureReviewAction(reviewing(id), false)).toBe("review-again");
    const moved = [host(envA, { revision: 4 }), host(envB, { revision: 4 })];
    expect(reviewBotConfigureAgain(id, moved, counter(), true)).toBe(true);
    const fresh = readBotConfigureSession(id)!;
    expect(fresh.progress).toBeNull();
    expect(fresh.frozen).not.toBe(frozen);
    setBotConfigureSession(id, null);
  });

  it("explains a hidden unanswered host without offering Retry once another needs review", async () => {
    const id = "logical-missing-and-conflict";
    const hosts = [host(envA), host(envB), host(envC)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, hosts.map(botHostKey)),
      "name",
      "Sentinel",
      "once",
    );
    const frozen = freezeBotReview(draft, hosts, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    await runBotConfigureSave(
      id,
      hosts,
      async (patch) => {
        if (patch.environmentId === envB) throw new Error("timeout");
        return patch.environmentId === envA
          ? ({
              status: "conflict",
              version: 1,
              operationId: patch.input.operationId,
              botId: patch.input.botId,
              expectedRevision: 3,
              currentRevision: 4,
            } satisfies BotConfigPatchResult)
          : applied(patch);
      },
      counter(),
      String,
      false,
    );
    const progress = readBotConfigureSession(id)!.progress!;
    expect(progress.needsReview).toEqual([key(envA)]);
    const narrow = [hosts[0]!, hosts[2]!];
    const unseen = missingBotReviewHosts(frozen.review, progress, narrow);
    expect(unseen).toEqual([key(envB)]);
    expect(botConfigureReviewAction(reviewing(id), false)).toBe("review-again");
    expect(botUnseenNotice(progress, unseen)).toEqual({ kind: "review", hosts: [key(envB)] });
    setBotConfigureSession(id, null);
  });

  it("ignores a discard confirmed on an earlier session or while saving", () => {
    const id = "logical-stale-discard";
    const hosts = [host(envA)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA)]),
      "name",
      "Sentinel",
      "once",
    );
    const opened: BotConfigureSession = {
      draft,
      frozen: freezeBotReview(draft, hosts, counter()),
      progress: null,
      saving: false,
      failure: null,
    };
    setBotConfigureSession(id, opened);
    const later = { ...opened, frozen: freezeBotReview(draft, hosts, counter()) };
    setBotConfigureSession(id, later);
    expect(botConfigureSessionKey(later)).not.toBe(botConfigureSessionKey(opened));
    expect(discardBotConfigureSession(id, opened)).toBe(false);
    const saving = { ...later, saving: true };
    setBotConfigureSession(id, saving);
    expect(discardBotConfigureSession(id, saving)).toBe(false);
    expect(readBotConfigureSession(id)).toBe(saving);
    const idle = { ...later };
    setBotConfigureSession(id, idle);
    expect(discardBotConfigureSession(id, idle)).toBe(true);
    expect(readBotConfigureSession(id)).toBeNull();
  });
});

describe("clearing text fields", () => {
  it("keeps an empty box over differing values untouched and clears only on request", () => {
    expect(botTextInput("description", "", true)).toBeNull();
    expect(botTextInput("limitMinutes", "", true)).toBeNull();
    expect(botTextInput("limitMinutes", "  ", true)).toBeNull();
    expect(botTextInput("description", "", false)).toEqual({ value: "" });
    expect(botTextInput("limitMinutes", "", false)).toEqual({ value: undefined });
    expect(botTextInput("limitMinutes", "15", true)).toEqual({ value: 15 });

    const hosts = [
      host(envA, { bot: { description: "Old notes", limitMinutes: 30 } }),
      host(envB, { bot: { description: "", limitMinutes: null } }),
    ];
    const draft = createBotConfigurationDraft(hosts, hosts.map(botHostKey));
    const cleared = editBotField(
      editBotField(draft, "description", BOT_CLEAR_VALUES.description, "once"),
      "limitMinutes",
      BOT_CLEAR_VALUES.limitMinutes,
      "once",
    );
    const review = freezeBotReview(cleared, hosts, counter()).review;
    expect(review.ready).toBe(true);
    // Only the host that held a value is written, and nothing else on it changes.
    expect(
      review.patches.map(({ environmentId, input }) => [environmentId, input.set, input.clear]),
    ).toEqual([[envA, { description: "" }, ["limitMinutes"]]]);
  });
});

describe("pending link repairs", () => {
  const linked = (status: BotConfigurationHost["status"]) => [
    host(envA, { links: { instructions: "g1" } }),
    host(envB),
    host(envC, { links: { instructions: "g1" }, status }),
  ];
  const deferredReview = (hosts: BotConfigurationHost[]) =>
    freezeBotReview(
      editBotField(
        createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
        "instructions",
        "Triage",
        "once",
      ),
      hosts,
      counter(),
    ).review;

  it("never calls a view-only, denied or outdated installation offline", () => {
    const hosts = linked("denied");
    expect([...deferredBotHostKeys(deferredReview(hosts), null)]).toEqual([key(envC)]);
    expect(botRepairWait(key(envC), hosts, null)).toBe("denied");
    for (const saved of [false, true])
      expect(botRepairFooterText("denied", saved, m)).not.toMatch(/offline|reconnect/i);
    expect(botRepairStatusText("denied", m)).not.toMatch(/offline|reconnect/i);
    expect(botRepairFooterText("offline", true, m)).toMatch(/^Offline\./);
    // Live but too old to take patches needs an update, not access.
    const old = [
      ...hosts.slice(0, 2),
      { ...host(envC, { links: { instructions: "g1" } }), configPatchVersion: undefined },
    ];
    expect(botRepairWait(key(envC), old, null)).toBe("outdated");
    expect(botRepairStatusText("outdated", m)).not.toBe(botRepairStatusText("denied", m));
    for (const saved of [false, true])
      expect(botRepairFooterText("outdated", saved, m)).not.toMatch(/permission|access|offline/i);
  });

  it("tells offline, reconnecting, back, lost reply and out of view apart", async () => {
    expect(botRepairWait(key(envC), linked("offline"), null)).toBe("offline");
    expect(botRepairWait(key(envC), linked("stale"), null)).toBe("reconnecting");
    expect(botRepairWait(key(envC), linked("ready"), null)).toBe("ready");
    expect(botRepairWait(key(envC), linked("ready").slice(0, 2), null)).toBe("missing");

    const id = "logical-repair-wait";
    const offline = linked("offline");
    const draft = editBotField(
      createBotConfigurationDraft(offline, [key(envA), key(envB)]),
      "instructions",
      "Triage",
      "once",
    );
    const frozen = freezeBotReview(draft, offline, counter());
    setBotConfigureSession(id, { draft, frozen, progress: null, saving: false, failure: null });
    await runBotConfigureSave(
      id,
      offline,
      async (patch) => applied(patch),
      counter(),
      String,
      false,
    );
    const back = linked("ready");
    expect(botRepairWait(key(envC), back, readBotConfigureSession(id)!.progress)).toBe("ready");
    await runBotConfigureSave(
      id,
      back,
      async () => {
        throw new Error("timeout");
      },
      counter(),
      String,
      false,
    );
    const lost = readBotConfigureSession(id)!.progress;
    expect(botRepairWait(key(envC), back, lost)).toBe("lost");
    // Offline again after the lost reply: it needs to reconnect before Retry can resend.
    expect(botRepairWait(key(envC), offline, lost)).toBe("offline");
    const waits = [
      "lost",
      "ready",
      "offline",
      "reconnecting",
      "denied",
      "outdated",
      "missing",
    ] as const;
    const copy = waits.flatMap((wait) => [
      botRepairStatusText(wait, m),
      botRepairFooterText(wait, false, m),
      botRepairFooterText(wait, true, m),
    ]);
    for (const text of copy) expect(text).not.toMatch(/automatic|by itself|when it reconnects/i);
    // Retry only exists once a save has run.
    for (const wait of ["denied", "outdated", "missing"] as const) {
      expect(botRepairFooterText(wait, false, m)).not.toMatch(/retry/i);
      expect(botRepairFooterText(wait, true, m)).toMatch(/retry/i);
    }
    setBotConfigureSession(id, null);
  });
});
