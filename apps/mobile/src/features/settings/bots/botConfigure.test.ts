import {
  botHostKey,
  createBotConfigurationDraft,
  editBotField,
  resolveLinkRepair,
  reviewBotConfiguration,
  saveBotConfiguration,
  type BotConfigurationPatch,
  type BotConfigurationHost,
  type BotConfigurationProgress,
  type BotFieldLinks,
} from "@t3tools/client-runtime/bot-configuration";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { BotConfigPatchResult } from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "vite-plus/test";

import { mSource } from "gt-react-native";
import {
  beginBotConfigureSave,
  botConfigureReviewExit,
  botConfigureReviewOutdated,
  botFieldScopeIssues,
  botFieldScopes,
  botHostSaveState,
  botModelOptionValues,
  botPendingRepairs,
  botRemainingHosts,
  botRepairReach,
  botReviewSignature,
  botScopeIssueText,
  botStrandedHosts,
  botTextCandidate,
  canSendBotConfiguration,
  canStopBotConfigureRetry,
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
    revision?: number;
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
    // Bots grouped only by name are never offered a link.
    expect(botFieldScopes(hosts, [key(envA), key(envB)], "instructions", false)).toEqual([
      "keepLinks",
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
    const text = botScopeIssueText(issues[0]!, () => "Hidden host", mSource);
    expect(text).toContain("Hidden host");
    expect(text).toContain("Widen the filter");
    expect(text).not.toContain("g1");
  });

  it("leaves unlinked fields editable and tells checking apart from unavailable", () => {
    const unread = [{ environmentId: hidden, installations: undefined, loading: true }];
    expect(botFieldScopeIssues(draft, visible, unread, "instructions", "New", "once")).toEqual([]);
    const [checking] = botFieldScopeIssues(draft, visible, unread, "name", "Renamed", "once");
    expect(botScopeIssueText(checking!, () => "Hidden host", mSource)).toContain("Checking");
    const [unavailable] = botFieldScopeIssues(
      draft,
      visible,
      [{ ...unread[0]!, loading: false }],
      "name",
      "Renamed",
      "once",
    );
    expect(botScopeIssueText(unavailable!, () => "Hidden host", mSource)).toContain("unavailable");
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
    expect(beginBotConfigureSave(session, hosts, 0)).toMatchObject({ saving: true });
    expect(beginBotConfigureSave(open({ saving: true }), hosts, 0)).toBeNull();
    expect(beginBotConfigureSave(session, hosts, 1)).toBeNull();
    expect(beginBotConfigureSave(open({ review: null }), hosts, 0)).toBeNull();
    expect(
      beginBotConfigureSave(
        { ...session, progress: answered(session, { needsReview: [key(envA)] }) },
        hosts,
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

describe("review freshness before the first send", () => {
  // A and B are selected and linked on name; C is a third installation outside the selection.
  const hosts = [
    host(envA, { links: { name: "g1" } }),
    host(envB, { links: { name: "g1" } }),
    host(envC),
  ];
  const staged = editBotField(
    createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
    "name",
    "New",
    "linked",
  );
  let counter = 0;
  const uuids = {
    newGroupId: () => `group-${++counter}`,
    newOperationId: () => `op-${++counter}`,
  };
  const frozen = (): BotConfigureSession => ({
    logicalBotId: "scout",
    draft: staged,
    review: reviewBotConfiguration(staged, hosts, uuids),
    progress: null,
    saving: false,
  });
  const replace = (environmentId: EnvironmentId, next: BotConfigurationHost) =>
    hosts.map((entry) => (entry.environmentId === environmentId ? next : entry));

  it("matches the live plan when nothing moved, whatever ids or host order it was planned with", () => {
    const session = frozen();
    expect(botConfigureReviewOutdated(session, hosts)).toBe(false);
    expect(botConfigureReviewOutdated(session, [...hosts].reverse())).toBe(false);
    expect(beginBotConfigureSave(session, hosts, 0)).toMatchObject({ saving: true });
  });

  it("ignores a freshly generated link group but not a different existing one", () => {
    const split = [host(envA), host(envB), host(envC)];
    const draft = editBotField(
      createBotConfigurationDraft(split, [key(envA), key(envB)]),
      "name",
      "New",
      "linked",
    );
    const first = reviewBotConfiguration(draft, split, uuids);
    const second = reviewBotConfiguration(draft, split, uuids);
    expect(first.patches[0]?.input.links?.[0]?.linkGroupId).not.toBe(
      second.patches[0]?.input.links?.[0]?.linkGroupId,
    );
    expect(botReviewSignature(first)).toBe(botReviewSignature(second));

    const regrouped = split.map((entry) => ({ ...entry, links: { name: "g9" } }));
    expect(botReviewSignature(reviewBotConfiguration(draft, regrouped, uuids))).not.toBe(
      botReviewSignature(first),
    );
  });

  it.each([
    ["changes revision", host(envB, { links: { name: "g1" }, revision: 4 })],
    ["loses permission", host(envB, { links: { name: "g1" }, status: "denied" })],
    ["stops reporting settings", host(envB, { links: { name: "g1" }, status: "stale" })],
    ["goes offline", host(envB, { links: { name: "g1" }, status: "offline" })],
    ["changes its value", host(envB, { links: { name: "g1" }, bot: { name: "Renamed" } })],
    ["leaves the link group", host(envB)],
  ])("refuses to send when host B %s, keeping the edits for a fresh review", (_label, moved) => {
    const session = frozen();
    const live = replace(envB, moved);
    expect(botConfigureReviewOutdated(session, live)).toBe(true);
    expect(beginBotConfigureSave(session, live, 0)).toBeNull();

    const again = reviewBotConfigureAgain(session, live, uuids);
    expect(again.draft.edits).toBe(staged.edits);
    expect(again.draft.selected).toEqual(staged.selected);
    expect(botConfigureReviewOutdated(again, live)).toBe(false);
  });

  it("refuses to send when a host outside the selection joins a touched link group", () => {
    const live = replace(envC, host(envC, { links: { name: "g1" } }));
    expect(botConfigureReviewOutdated(frozen(), live)).toBe(true);
    expect(beginBotConfigureSave(frozen(), live, 0)).toBeNull();
  });

  it("refuses to send when a selected installation leaves the view", () => {
    const live = hosts.filter((entry) => entry.environmentId !== envB);
    expect(botConfigureReviewOutdated(frozen(), live)).toBe(true);
    expect(beginBotConfigureSave(frozen(), live, 0)).toBeNull();
  });

  it("does not re-plan a partial save: Retry keeps the exact review it already sent", () => {
    const session = frozen();
    const review = session.review!;
    const partial: BotConfigureSession = {
      ...session,
      progress: {
        results: new Map(),
        deferred: [],
        retry: [review.patches[1]!],
        needsReview: [],
        applied: [key(envA)],
        complete: false,
        review,
      },
    };
    const live = replace(envB, host(envB, { links: { name: "g1" }, revision: 4 }));
    expect(botConfigureReviewOutdated(partial, live)).toBe(false);
    expect(beginBotConfigureSave(partial, live, 0)?.review).toBe(review);
    expect(reviewBotConfigureAgain(partial, live, uuids)).toBe(partial);
  });
});

describe("Retry with a reviewed installation out of view", () => {
  const hosts = [host(envA), host(envB)];
  const staged = editBotField(
    createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
    "name",
    "New",
    "once",
  );
  let counter = 0;
  const uuids = {
    newGroupId: () => `group-${++counter}`,
    newOperationId: () => `op-${++counter}`,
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

  /** A saved, B sent but its reply lost, so B's exact operation waits for Retry. */
  const lostReply = async () => {
    const review = reviewBotConfiguration(staged, hosts, uuids);
    const progress = await saveBotConfiguration(
      review,
      hosts,
      async (patch) => {
        if (patch.environmentId === envB) throw new Error("connection lost");
        return applied(patch);
      },
      uuids,
    );
    const session: BotConfigureSession = {
      logicalBotId: "scout",
      draft: staged,
      review,
      progress,
      saving: false,
    };
    return { review, progress, session };
  };

  it("holds Retry while B is gone, keeping progress and B's operation instead of asking for a fresh review", async () => {
    const { progress, session } = await lostReply();
    expect(progress.applied).toEqual([key(envA)]);
    const live = [host(envA, { revision: 4, bot: { name: "New" } })];

    expect(beginBotConfigureSave(session, live, 0)).toBeNull();
    expect(botHostSaveState(key(envB), progress, [key(envB)])).toBe("missing");
    expect(botHostSaveState(key(envA), progress, [key(envB)])).toBe("saved");
    expect(reviewBotConfigureAgain(session, live, uuids)).toBe(session);
    expect(progress.needsReview).toEqual([]);
  });

  it("never sends to an installation that came back under another Bot id", async () => {
    const { session } = await lostReply();
    const replaced = host(envB, { bot: { id: "scout-2" } });
    const live = [host(envA, { revision: 4, bot: { name: "New" } }), replaced];

    expect(botHostKey(replaced)).not.toBe(key(envB));
    expect(beginBotConfigureSave(session, live, 0)).toBeNull();
  });

  it("retries B's exact operation once that installation returns, without resending A", async () => {
    const { review, progress, session } = await lostReply();
    const live = [host(envA, { revision: 4, bot: { name: "New" } }), host(envB)];
    const started = beginBotConfigureSave(session, live, 0);
    expect(started?.review).toBe(review);

    const sent: BotConfigurationPatch[] = [];
    const next = await saveBotConfiguration(
      review,
      live,
      async (patch) => {
        sent.push(patch);
        return applied(patch);
      },
      uuids,
      progress,
    );
    expect(sent).toEqual([review.patches.find((patch) => patch.environmentId === envB)]);
    expect(next.complete).toBe(true);
    expect(settleBotConfigureSave(started!, review, next).progress).toBe(next);
  });
});

describe("stopping Retry while an installation stays out of view", () => {
  const hosts = [host(envA), host(envB)];
  const staged = editBotField(
    createBotConfigurationDraft(hosts, [key(envA), key(envB)]),
    "name",
    "New",
    "once",
  );
  const savedA = host(envA, { revision: 4, bot: { name: "New" } });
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
  const partial = async (failing: EnvironmentId) => {
    const review = reviewBotConfiguration(staged, hosts, ids);
    const progress = await saveBotConfiguration(
      review,
      hosts,
      async (patch) => {
        if (patch.environmentId === failing) throw new Error("connection lost");
        return applied(patch);
      },
      ids,
    );
    const session: BotConfigureSession = {
      logicalBotId: "scout",
      draft: staged,
      review,
      progress,
      saving: false,
    };
    return session;
  };

  it("offers a way out only after partial progress, while nothing is saving or needs review", async () => {
    const session = await partial(envB);
    expect(botStrandedHosts(session, [savedA])).toEqual([key(envB)]);
    expect(botStrandedHosts(session, [savedA, host(envB)])).toEqual([]);
    expect(botStrandedHosts({ ...session, saving: true }, [savedA])).toEqual([]);
    expect(botStrandedHosts({ ...session, progress: null }, [savedA])).toEqual([]);
    expect(
      botStrandedHosts(
        { ...session, progress: { ...session.progress!, needsReview: [key(envA)] } },
        [savedA],
      ),
    ).toEqual([]);
  });

  it("names a deferred link repair whose installation was removed", async () => {
    // C shares A and B's link but is offline, so its unlink is deferred; then C disappears.
    const linked = [
      host(envA, { links: { name: "g1" } }),
      host(envB, { links: { name: "g1" } }),
      host(envC, { links: { name: "g1" }, status: "offline" }),
    ];
    const draft = editBotField(
      createBotConfigurationDraft(linked, [key(envA), key(envB)]),
      "name",
      "New",
      "once",
    );
    const review = reviewBotConfiguration(draft, linked, ids);
    const progress = await saveBotConfiguration(
      review,
      linked,
      async (patch) => applied(patch),
      ids,
    );
    expect(progress.complete).toBe(false);
    expect(progress.deferred.map((repair) => repair.environmentId)).toEqual([envC]);
    const session: BotConfigureSession = {
      logicalBotId: "scout",
      draft,
      review,
      progress,
      saving: false,
    };

    expect(botStrandedHosts(session, linked)).toEqual([]);
    expect(botStrandedHosts(session, linked.slice(0, 2))).toEqual([key(envC)]);
  });

  it("holds C's link repair while saved A is hidden, then sends only C once A is shown", async () => {
    // A and C share g1; A and B save, offline C's unlink is deferred, then A leaves the view.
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
    const review = reviewBotConfiguration(draft, linked, ids);
    const sent: BotConfigurationPatch[] = [];
    const record = async (patch: BotConfigurationPatch) => {
      sent.push(patch);
      return applied(patch);
    };
    const progress = await saveBotConfiguration(review, linked, record, ids);
    expect(sent.map(({ environmentId }) => environmentId)).toEqual([envA, envB]);
    expect(progress.applied).toEqual([key(envA), key(envB)]);
    expect(progress.deferred.map((repair) => repair.environmentId)).toEqual([envC]);
    const session: BotConfigureSession = {
      logicalBotId: "scout",
      draft,
      review,
      progress,
      saving: false,
    };

    const saved = (environmentId: EnvironmentId) =>
      host(environmentId, { revision: 4, bot: { instructions: "Triage" } });
    const narrow = [saved(envB), host(envC, { links: { instructions: "g1" } })];
    expect(beginBotConfigureSave(session, narrow, 0)).toBeNull();
    expect(botHostSaveState(key(envA), progress, [key(envA)])).toBe("saved");
    expect(reviewBotConfigureAgain(session, narrow, ids)).toBe(session);
    expect(botStrandedHosts(session, narrow)).toEqual([key(envA)]);
    expect(canStopBotConfigureRetry(session, session, narrow)).toBe(true);

    const back = [saved(envA), ...narrow];
    const started = beginBotConfigureSave(session, back, 0);
    expect(started?.review).toBe(review);
    sent.length = 0;
    const next = await saveBotConfiguration(review, back, record, ids, progress);
    expect(sent.map(({ environmentId, input }) => [environmentId, input.links])).toEqual([
      [envC, [{ field: "instructions", linkGroupId: null }]],
    ]);
    expect(next.complete).toBe(true);
  });

  it("refuses a confirmation that outlived its session, its progress or the missing host", async () => {
    const session = await partial(envB);
    expect(canStopBotConfigureRetry(session, session, [savedA])).toBe(true);
    expect(canStopBotConfigureRetry(session, null, [savedA])).toBe(false);
    expect(canStopBotConfigureRetry(session, { ...session, saving: true }, [savedA])).toBe(false);
    expect(canStopBotConfigureRetry(session, { ...session }, [savedA])).toBe(false);
    expect(canStopBotConfigureRetry(session, session, [savedA, host(envB)])).toBe(false);
  });

  it("keeps the frozen progress for B's exact Retry when the user keeps waiting", async () => {
    const session = await partial(envB);
    const { review, progress } = session;
    expect(beginBotConfigureSave(session, [savedA], 0)).toBeNull();

    const live = [savedA, host(envB)];
    const started = beginBotConfigureSave(session, live, 0);
    expect(started?.review).toBe(review);
    const sent: BotConfigurationPatch[] = [];
    const next = await saveBotConfiguration(
      review!,
      live,
      async (patch) => {
        sent.push(patch);
        return applied(patch);
      },
      ids,
      progress!,
    );
    expect(sent).toEqual([review!.patches.find((patch) => patch.environmentId === envB)]);
    expect(next.complete).toBe(true);
  });
});

describe("clearing typed fields", () => {
  it("stages nothing over differing values until the user types or taps Clear", () => {
    expect(botTextCandidate("limitMinutes", "", false)).toBeNull();
    expect(botTextCandidate("description", "", false)).toBeNull();
  });

  it("clears the limit to unlimited and the description to empty once chosen", () => {
    expect(botTextCandidate("limitMinutes", "", true)).toEqual({ value: undefined });
    expect(botTextCandidate("description", "", true)).toEqual({ value: "" });
    expect(botTextCandidate("limitMinutes", "30", true)).toEqual({ value: 30 });
    expect(botTextCandidate("limitMinutes", "soon", true)).toBeNull();
  });

  it("writes a clear only to hosts that still hold a value", () => {
    const hosts = [host(envA, { bot: { limitMinutes: 20 } }), host(envB)];
    const draft = createBotConfigurationDraft(hosts, [key(envA), key(envB)]);
    const preview = previewBotFieldEdit(draft, hosts, "limitMinutes", undefined, "once");
    expect(preview.selectedChanged).toEqual([key(envA)]);
    const review = reviewBotConfiguration(
      editBotField(draft, "limitMinutes", undefined, "once"),
      hosts,
      ids,
    );
    expect(review.patches.map((patch) => patch.input)).toMatchObject([
      { botId: "scout", clear: ["limitMinutes"] },
    ]);
  });
});

describe("deferred repair reach", () => {
  const repair = {
    environmentId: envC,
    botId: "scout",
    links: [{ field: "name" as const, from: "g1" }],
  };

  it("tells a denied survivor apart from an offline or vanished one", () => {
    const at = (status: BotConfigurationHost["status"]) => [
      host(envA),
      host(envC, { links: { name: "g1" }, status }),
    ];
    expect(botRepairReach(repair, at("denied"))).toBe("denied");
    expect(botRepairReach(repair, at("offline"))).toBe("offline");
    expect(botRepairReach(repair, at("stale"))).toBe("stale");
    expect(botRepairReach(repair, at("ready"))).toBe("ready");
    expect(botRepairReach(repair, [host(envA)])).toBe("missing");
  });
});
