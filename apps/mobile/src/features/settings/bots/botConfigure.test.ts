import {
  botHostKey,
  createBotConfigurationDraft,
  editBotField,
  reviewBotConfiguration,
  type BotConfigurationHost,
  type BotConfigurationProgress,
  type BotFieldLinks,
} from "@t3tools/client-runtime/bot-configuration";
import { EnvironmentId, ProjectId, ProviderInstanceId, type UltraBot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../../i18n/messages";
import {
  botFieldScopeIssues,
  botFieldScopes,
  botHostSaveState,
  botModelOptionValues,
  botScopeIssueText,
  canSendBotConfiguration,
  defaultBotFieldScope,
  fitBotModelOptions,
  parseBotLimit,
  previewBotFieldEdit,
  rebaseBotConfigurationDraft,
  startBotConfigurationDraft,
  summarizeBotField,
} from "./botConfigure";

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
    status?: BotConfigurationHost["status"];
    models?: BotConfigurationHost["models"];
  } = {},
): BotConfigurationHost => ({
  environmentId,
  bot: bot(options.bot),
  revision: 3,
  configPatchVersion: 1,
  links: options.links ?? {},
  status: options.status ?? "ready",
  models: options.models,
});

const key = (environmentId: EnvironmentId) => botHostKey({ environmentId, bot: bot() });

// A and C share instructions; B holds its own value.
const linkedAC = () => [
  host(envA, { links: { instructions: "g1" } }),
  host(envB, { bot: { instructions: "Check signing" } }),
  host(envC, { links: { instructions: "g1" } }),
];

describe("previewBotFieldEdit", () => {
  it("reports a link-only change on an unselected linked host without changing its value", () => {
    const hosts = linkedAC();
    const draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);

    const once = previewBotFieldEdit(draft, hosts, "instructions", "Ship it", "once");
    expect(once.selectedChanged).toEqual([key(envA), key(envB)]);
    expect(once.outsideChanged).toEqual([]);
    expect(once.outsideUnlinked).toEqual([key(envC)]);

    const plan = reviewBotConfiguration(
      editBotField(draft, "instructions", "Ship it", "once"),
      hosts,
      { newGroupId: () => "g2", newOperationId: () => "op" },
    );
    const patchC = plan.patches.find((patch) => patch.environmentId === envC);
    expect(patchC?.input.set).toBeUndefined();
    expect(patchC?.input.links).toEqual([{ field: "instructions", linkGroupId: null }]);
  });

  it("names a linked host outside the selection only when the edit includes linked hosts", () => {
    const hosts = linkedAC();
    const draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);
    const included = previewBotFieldEdit(draft, hosts, "instructions", "Ship it", "withLinked");
    expect(included.outsideChanged).toEqual([key(envC)]);
    expect(included.outsideUnlinked).toEqual([]);
  });

  it("writes nothing when the selection already holds the value unlinked", () => {
    const hosts = [host(envA), host(envB)];
    const draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);
    expect(
      previewBotFieldEdit(draft, hosts, "instructions", "Watch the queue", "once").writes,
    ).toBe(0);
    expect(previewBotFieldEdit(draft, hosts, "name", "  ", "once").invalid).toBe("required");
  });
});

describe("field scopes", () => {
  it("offers linked only for several hosts, and including linked hosts only when a link reaches outside", () => {
    const hosts = linkedAC();
    expect(botFieldScopes(hosts, [key(envB)], "instructions")).toEqual(["once"]);
    expect(botFieldScopes(hosts, [key(envA), key(envB)], "instructions")).toEqual([
      "once",
      "linked",
      "withLinked",
    ]);
    expect(botFieldScopes(hosts, [key(envA), key(envC)], "instructions")).toEqual([
      "once",
      "linked",
    ]);
  });

  it("defaults to linked only when the selection is exactly one link group", () => {
    const hosts = linkedAC();
    expect(defaultBotFieldScope(hosts, [key(envA), key(envC)], "instructions")).toBe("linked");
    expect(defaultBotFieldScope(hosts, [key(envA), key(envB)], "instructions")).toBe("once");
    expect(defaultBotFieldScope(hosts, [key(envA)], "instructions")).toBe("once");
  });

  it("summarizes mixed values and partial links for the selection", () => {
    const hosts = linkedAC();
    const summary = summarizeBotField(hosts, [key(envA), key(envB)], "instructions");
    expect(summary.same).toBe(false);
    expect(summary.link).toBe("partial");
    expect(summarizeBotField(hosts, [key(envA), key(envC)], "instructions")).toMatchObject({
      same: true,
      link: "linked",
      linkedCount: 2,
    });
  });
});

describe("drafts", () => {
  it("starts with only hosts that can take a patch selected", () => {
    const hosts = [host(envA), host(envB, { status: "denied" }), host(envC, { status: "offline" })];
    expect(startBotConfigurationDraft(hosts).selected).toEqual([key(envA)]);
  });

  it("rebases onto newer values, keeping edits and dropping vanished installations", () => {
    const hosts = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
      "name",
      "Scout 2",
      "linked",
    );
    const newer = [host(envA, { bot: { instructions: "Changed elsewhere" } })];
    const rebased = rebaseBotConfigurationDraft(draft, newer);
    expect(rebased.selected).toEqual([key(envA)]);
    expect(rebased.edits).toBe(draft.edits);
    expect(rebased.base.get(key(envA))?.values.instructions).toBe("Changed elsewhere");
  });
});

describe("values", () => {
  it("parses a runtime limit, with blank as unlimited", () => {
    expect(parseBotLimit("")).toBeUndefined();
    expect(parseBotLimit(" 45 ")).toBe(45);
    expect(parseBotLimit("0")).toBe("invalid");
    expect(parseBotLimit("1.5")).toBe("invalid");
  });

  it("keeps only model options every selected host offers", () => {
    const hosts = [
      host(envA, {
        models: [{ model: "gpt-b", options: [{ id: "effort", values: ["low", "high"] }] }],
      }),
      host(envB, { models: [{ model: "gpt-b", options: [{ id: "effort", values: ["high"] }] }] }),
    ];
    const offered = botModelOptionValues(hosts, [key(envA), key(envB)], "gpt-b");
    expect([...offered]).toEqual([["effort", ["high"]]]);
    expect(
      fitBotModelOptions({ model: "gpt-b", options: [{ id: "effort", value: "low" }] }, offered),
    ).toEqual({ model: "gpt-b" });
    expect(botModelOptionValues([...hosts, host(envC)], [key(envA), key(envC)], "gpt-b").size).toBe(
      0,
    );
  });
});

describe("save progress", () => {
  const hosts = [host(envA), host(envB)];
  const review = reviewBotConfiguration(
    editBotField(createBotConfigurationDraft(hosts, [key(envA), key(envB)]), "name", "New", "once"),
    hosts,
    { newGroupId: () => "g", newOperationId: () => "op" },
  );
  const progress = (overrides: Partial<BotConfigurationProgress>): BotConfigurationProgress => ({
    results: new Map(),
    deferred: [],
    retry: [],
    needsReview: [],
    applied: [],
    complete: false,
    review,
    ...overrides,
  });

  it("lets Retry send only while nothing needs a fresh review", () => {
    expect(canSendBotConfiguration(review, null)).toBe(true);
    expect(
      canSendBotConfiguration(
        review,
        progress({ applied: [key(envA)], retry: [review.patches[1]!] }),
      ),
    ).toBe(true);
    expect(canSendBotConfiguration(review, progress({ needsReview: [key(envB)] }))).toBe(false);
    expect(canSendBotConfiguration(review, progress({ complete: true }))).toBe(false);
  });

  it("reports each host's state from the progress", () => {
    const partial = progress({ applied: [key(envA)], retry: [review.patches[1]!] });
    expect(botHostSaveState(key(envA), partial)).toBe("saved");
    expect(botHostSaveState(key(envB), partial)).toBe("pending");
    expect(botHostSaveState(key(envB), progress({ needsReview: [key(envB)] }))).toBe("needsReview");
    expect(botHostSaveState(key(envA), null)).toBe("unsent");
  });
});

describe("scope guard", () => {
  const hidden = EnvironmentId.make("env-hidden");
  const visible = [host(envA, { links: { name: "g1" } }), host(envB)];
  const draft = createBotConfigurationDraft(visible, [key(envA), key(envB)]);

  it("blocks a linked field whose group has a member the filter hides, without naming its value", () => {
    const catalogs = [
      {
        environmentId: hidden,
        installations: [{ key: key(hidden), links: { name: "g1" } }],
        loading: false,
      },
    ];
    const issues = botFieldScopeIssues(draft, visible, catalogs, "name", "Renamed", "once");
    expect(issues).toEqual([
      { kind: "outside-scope", environmentId: hidden, field: "name", groupId: "g1" },
    ]);
    const text = botScopeIssueText(issues[0]!, () => "Hidden host", m);
    expect(text).toContain("Hidden host");
    expect(text).toContain("Widen the filter");
    expect(text).not.toContain("g1");
  });

  it("leaves unlinked fields editable and tells checking apart from unavailable", () => {
    const unread = [{ environmentId: hidden, installations: undefined, loading: true }];
    expect(botFieldScopeIssues(draft, visible, unread, "instructions", "New", "once")).toEqual([]);
    const [checking] = botFieldScopeIssues(draft, visible, unread, "name", "Renamed", "once");
    expect(botScopeIssueText(checking!, () => "Hidden host", m)).toContain("Checking");
    const [unavailable] = botFieldScopeIssues(
      draft,
      visible,
      [{ ...unread[0]!, loading: false }],
      "name",
      "Renamed",
      "once",
    );
    expect(botScopeIssueText(unavailable!, () => "Hidden host", m)).toContain("unavailable");
  });
});
