import {
  botHostKey,
  createBotConfigurationDraft,
  editBotField,
  resolveLinkRepair,
  reviewBotConfiguration,
  type BotConfigurationHost,
  type BotConfigurationProgress,
  type BotFieldLinks,
} from "@t3tools/client-runtime/bot-configuration";
import { EnvironmentId, ProjectId, ProviderInstanceId, type UltraBot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { m } from "../../../i18n/messages";
import {
  beginBotConfigureSave,
  botConfigureReviewExit,
  botFieldScopeIssues,
  botFieldScopes,
  botHostSaveState,
  botModelOptionValues,
  botPendingRepairs,
  botRemainingHosts,
  botScopeIssueText,
  canSendBotConfiguration,
  changeBotConfigureDraft,
  defaultBotFieldScope,
  discardBotConfigurationEdits,
  fitBotModelOptions,
  freezeBotConfigureReview,
  parseBotLimit,
  previewBotFieldEdit,
  rebaseBotConfigurationDraft,
  reviewBotConfigureAgain,
  settleBotConfigureSave,
  startBotConfigurationDraft,
  summarizeBotField,
  toggleBotConfigurationHost,
  type BotConfigureSession,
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

const ids = { newGroupId: () => "g", newOperationId: () => "op" };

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

  it("rebases onto newer values, keeping edits and a vanished target the review still reports", () => {
    const hosts = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
      "name",
      "Scout 2",
      "linked",
    );
    const newer = [host(envA, { bot: { instructions: "Changed elsewhere" } })];
    const rebased = rebaseBotConfigurationDraft(draft, newer);
    expect(rebased.selected).toEqual([key(envA), key(envB)]);
    expect(rebased.edits).toBe(draft.edits);
    expect(rebased.base.get(key(envA))?.values.instructions).toBe("Changed elsewhere");
    // The linked edit is not quietly narrowed to one host (which would write it unlinked).
    const review = reviewBotConfiguration(rebased, newer, ids);
    expect(review.ready).toBe(false);
    expect(review.issues).toContainEqual({ kind: "missing", key: key(envB) });
    expect(review.patches).toEqual([]);
  });

  it("never turns a vanished selection into an empty ready review", () => {
    const hosts = [host(envA), host(envB)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envB)]),
      "name",
      "Scout 2",
      "once",
    );
    const review = reviewBotConfiguration(
      rebaseBotConfigurationDraft(draft, [host(envA)]),
      [host(envA)],
      ids,
    );
    expect(review.ready).toBe(false);
    expect(canSendBotConfiguration(review, null)).toBe(false);
  });

  it("drops vanished targets only once the user discards and chooses again", () => {
    const hosts = [host(envA), host(envB), host(envC)];
    const draft = editBotField(
      createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
      "name",
      "Scout 2",
      "linked",
    );
    const newer = [host(envA, { bot: { name: "Renamed elsewhere" } }), host(envC)];
    expect(toggleBotConfigurationHost(draft, newer, key(envC))).toBe(draft);

    const discarded = discardBotConfigurationEdits(draft, newer);
    expect(discarded.edits).toEqual({});
    expect(discarded.selected).toEqual([key(envA)]);
    expect(discarded.base.get(key(envA))?.values.name).toBe("Renamed elsewhere");
    expect(toggleBotConfigurationHost({ ...draft, edits: {} }, newer, key(envC)).selected).toEqual([
      key(envA),
      key(envC),
    ]);

    const allGone = createBotConfigurationDraft(hosts, [key(envB)]);
    expect(discardBotConfigurationEdits(allGone, newer).selected).toEqual([key(envA), key(envC)]);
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

describe("session transitions", () => {
  const hosts = [host(envA), host(envB)];
  const staged = editBotField(
    createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
    "name",
    "New",
    "once",
  );
  const open = (overrides: Partial<BotConfigureSession> = {}): BotConfigureSession => ({
    logicalBotId: "scout",
    draft: staged,
    review: reviewBotConfiguration(staged, hosts, ids),
    progress: null,
    saving: false,
    ...overrides,
  });
  const answered = (
    session: BotConfigureSession,
    overrides: Partial<BotConfigurationProgress>,
  ): BotConfigurationProgress => ({
    results: new Map(),
    deferred: [],
    retry: [],
    needsReview: [],
    applied: [],
    complete: false,
    review: session.review!,
    ...overrides,
  });
  const restage = (session: BotConfigureSession) =>
    changeBotConfigureDraft(session, (draft) => editBotField(draft, "name", "Other", "once"));

  it("keeps the draft and frozen review while saving, after a partial save and after completion", () => {
    const saving = open({ saving: true });
    const partial = open();
    const withPartial = {
      ...partial,
      progress: answered(partial, { applied: [key(envA)], retry: [partial.review!.patches[1]!] }),
    };
    const done = { ...partial, progress: answered(partial, { complete: true }) };
    for (const session of [saving, withPartial, done]) {
      expect(restage(session)).toBe(session);
      expect(freezeBotConfigureReview(session, hosts, ids)).toBe(session);
      expect(reviewBotConfigureAgain(session, hosts, ids)).toBe(session);
    }
    const editable = open();
    expect(restage(editable).review).toBeNull();
    expect(freezeBotConfigureReview(editable, hosts, ids).review).not.toBe(editable.review);
  });

  it("plans again only once a host needs a fresh review", () => {
    const session = open();
    const conflicted = { ...session, progress: answered(session, { needsReview: [key(envB)] }) };
    const next = reviewBotConfigureAgain(conflicted, hosts, ids);
    expect(next.progress).toBeNull();
    expect(next.review).not.toBe(session.review);
    expect(next.draft.edits).toBe(staged.edits);
  });

  it("starts a save only for a sendable review with no scope issues", () => {
    const session = open();
    expect(beginBotConfigureSave(session, 0)).toMatchObject({ saving: true });
    expect(beginBotConfigureSave(open({ saving: true }), 0)).toBeNull();
    expect(beginBotConfigureSave(session, 1)).toBeNull();
    expect(beginBotConfigureSave(open({ review: null }), 0)).toBeNull();
    expect(
      beginBotConfigureSave(
        { ...session, progress: answered(session, { needsReview: [key(envA)] }) },
        0,
      ),
    ).toBeNull();
  });

  it("always ends saving, but attaches progress only to the review it was sent for", () => {
    const sent = open({ saving: true });
    const progress = answered(sent, { applied: [key(envA), key(envB)], complete: true });
    expect(settleBotConfigureSave(sent, sent.review!, progress)).toMatchObject({
      saving: false,
      progress,
    });
    const replaced = open({ saving: true, review: reviewBotConfiguration(staged, hosts, ids) });
    expect(settleBotConfigureSave(replaced, sent.review!, progress)).toMatchObject({
      saving: false,
      progress: null,
    });
    expect(settleBotConfigureSave(sent, sent.review!)).toMatchObject({
      saving: false,
      progress: null,
    });
  });

  it("holds Review while saving and starts fresh after leaving a finished save", () => {
    const session = open();
    expect(botConfigureReviewExit(open({ saving: true }))).toBe("wait");
    expect(
      botConfigureReviewExit({ ...session, progress: answered(session, { complete: true }) }),
    ).toBe("restart");
    expect(botConfigureReviewExit(session)).toBe("leave");
    expect(botConfigureReviewExit(null)).toBe("leave");
  });
});

describe("link repairs", () => {
  // A and B are selected; C shares their link but is offline, so its unlink waits.
  const hosts = [
    host(envA, { links: { name: "g1" } }),
    host(envB, { links: { name: "g1" } }),
    host(envC, { links: { name: "g1" }, status: "offline" }),
  ];
  const review = reviewBotConfiguration(
    editBotField(createBotConfigurationDraft(hosts, [key(envA), key(envB)]), "name", "New", "once"),
    hosts,
    ids,
  );
  const [repair] = review.deferred;

  it("shows the save's own repairs once it has answers", () => {
    expect(repair?.environmentId).toBe(envC);
    const finished: BotConfigurationProgress = {
      results: new Map(),
      deferred: [],
      retry: [],
      needsReview: [],
      applied: [key(envA), key(envB), key(envC)],
      complete: true,
      review,
    };
    expect(botPendingRepairs(review, null)).toBe(review.deferred);
    expect(botPendingRepairs(review, finished)).toEqual([]);
  });

  it("counts a lost repair once though it is both retried and deferred", () => {
    const resolved = resolveLinkRepair(
      repair!,
      host(envC, { links: { name: "g1" } }),
      () => "op-repair",
    );
    if (resolved.status !== "send") throw new Error("expected a repair patch");
    expect(
      botRemainingHosts({
        results: new Map(),
        deferred: [repair!],
        retry: [resolved.patch],
        needsReview: [],
        applied: [key(envA), key(envB)],
        complete: false,
        review,
      }),
    ).toBe(1);
  });
});
