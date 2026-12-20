import {
  botHostKey,
  createBotConfigurationDraft,
  editBotField,
  type BotConfigurationHost,
  type BotConfigurationPatch,
  type BotFieldLinks,
} from "@t3tools/client-runtime/bot-configuration";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type BotConfigPatchResult,
  type UltraBot,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  botFieldImpact,
  botFieldScopes,
  botSaveStates,
  commonBotModels,
  defaultBotFieldScope,
  fitBotModelOptions,
  freezeBotReview,
  initialBotSelection,
  isBotReviewOutdated,
  rebaseBotConfigurationDraft,
  toggleBotSelection,
} from "./botConfigure.logic.ts";
import {
  hasUnsavedBotConfiguration,
  readBotConfigureSession,
  runBotConfigureSave,
  setBotConfigureSession,
} from "./botConfigureSession.ts";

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
