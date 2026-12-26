import {
  botHostKey,
  editBotField,
  missingBotReviewHosts,
  revertBotField,
  reviewBotConfiguration,
  saveBotConfiguration,
  sharedBotValues,
  type BotConfigurationHost,
  type BotConfigurationPatch,
  type BotConfigurationProgress,
  type BotFieldLinks,
  type SharedBotField,
} from "@t3tools/client-runtime/bot-configuration";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { BotConfigPatchResult } from "@t3tools/contracts/botFleet";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  canRetrySave,
  canReviewAgain,
  compareReview,
  CONFIGURE_SECTIONS,
  configureFieldState,
  configureSelectionLocked,
  createSaveGuard,
  defaultFieldScope,
  discardSummary,
  displayFieldValue,
  hasKeptConfigureSession,
  keptConfigureKey,
  heldRetryHosts,
  initialConfigureSelection,
  installationKeyLabel,
  landSaveProgress,
  linkEnvironmentLabel,
  modelChoices,
  previewFieldEdit,
  progressRows,
  rebaseConfigureDraft,
  releaseConfigureSelection,
  repairWaits,
  reportedProviders,
  reviewFingerprint,
  reviewRows,
  reviewWritesAnything,
  scopeChoices,
  selectAllConfigureHosts,
  startConfigureSession,
  toggleConfigureHost,
} from "./botConfigure.logic";
import { mSource } from "gt-react";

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
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: 45,
  ...overrides,
});

const host = (
  environmentId: EnvironmentId,
  options: {
    bot?: Partial<UltraBot>;
    links?: BotFieldLinks;
    revision?: number;
    status?: BotConfigurationHost["status"];
    configPatchVersion?: number | undefined;
    models?: BotConfigurationHost["models"];
  } = {},
): BotConfigurationHost => ({
  environmentId,
  bot: bot(options.bot),
  revision: options.revision ?? 3,
  configPatchVersion: "configPatchVersion" in options ? options.configPatchVersion : 1,
  links: options.links ?? {},
  status: options.status ?? "ready",
  models: options.models,
});

const key = (environmentId: EnvironmentId) => botHostKey({ environmentId, bot: bot() });
const ids = () => {
  let next = 0;
  return { newGroupId: () => `group-${++next}`, newOperationId: () => `op-${++next}` };
};

// A and B differ on the runtime limit; A and C share it through one link group.
const fleet = () => [
  host(envA, { links: { limitMinutes: "limit" } }),
  host(envB, { bot: { limitMinutes: 30 } }),
  host(envC, { links: { limitMinutes: "limit" } }),
];

describe("Configure selection", () => {
  it("starts with every writable host and never with offline, denied or outdated ones", () => {
    const hosts = [
      host(envA),
      host(envB, { status: "offline" }),
      host(envC, { configPatchVersion: undefined }),
    ];
    expect(initialConfigureSelection(hosts)).toEqual([key(envA)]);
    expect(startConfigureSession(hosts).draft.selected).toEqual([key(envA)]);
  });

  it("keeps at least one live host selected, but always lets a vanished host go", () => {
    const hosts = [host(envA), host(envB)];
    const draft = startConfigureSession(hosts).draft;
    const one = toggleConfigureHost(draft, hosts, key(envB));
    expect(one.selected).toEqual([key(envA)]);
    expect(toggleConfigureHost(one, hosts, key(envA))).toBe(one);
    // envC stopped running the Bot after it was chosen; it is the only destination left.
    const stranded = { ...one, selected: [key(envC)] };
    expect(toggleConfigureHost(stranded, hosts, key(envC)).selected).toEqual([]);
  });

  it("never moves staged edits to other destinations until they are discarded", () => {
    const hosts = fleet();
    const start = { ...startConfigureSession(hosts).draft, selected: [key(envA), key(envC)] };
    expect(configureSelectionLocked(start, false)).toBe(false);
    expect(configureSelectionLocked(start, true)).toBe(true);
    const staged = editBotField(start, "limitMinutes", 60, "linked");
    expect(configureSelectionLocked(staged, false)).toBe(true);
    expect(toggleConfigureHost(staged, hosts, key(envB))).toBe(staged);
    expect(toggleConfigureHost(staged, hosts, key(envC))).toBe(staged);
    expect(selectAllConfigureHosts(staged, hosts)).toBe(staged);
    expect(selectAllConfigureHosts(start, hosts).selected).toEqual(hosts.map(botHostKey));
  });

  it("discarding edits to change destinations rebases on live hosts and drops vanished ones", () => {
    const hosts = fleet();
    const staged = editBotField(
      { ...startConfigureSession(hosts).draft, selected: [key(envB), "env-gone:scout"] },
      "limitMinutes",
      60,
      "once",
    );
    const live = [hosts[0]!, host(envB, { bot: { limitMinutes: 50 } }), hosts[2]!];
    const released = releaseConfigureSelection(staged, live);
    expect(released.edits).toEqual({});
    expect(released.selected).toEqual([key(envB)]);
    expect(released.base.get(key(envB))?.values.limitMinutes).toBe(50);
    const edited = editBotField(released, "limitMinutes", 60, "once");
    expect(reviewBotConfiguration(edited, live, ids()).issues).toEqual([]);
    // Nothing live left in the selection: start again from every writable host.
    const gone = { ...staged, selected: ["env-gone:scout"] };
    expect(releaseConfigureSelection(gone, live).selected).toEqual(live.map(botHostKey));
  });
});

describe("Configure description", () => {
  const hosts = () => [
    host(envA, { bot: { description: "Triage inbound issues" }, links: { description: "about" } }),
    host(envB, { bot: { description: "Sort the queue" } }),
    host(envC, { bot: { description: "Triage inbound issues" }, links: { description: "about" } }),
  ];
  const selected = [key(envA), key(envB)];

  it("is a shared General field", () => {
    expect(CONFIGURE_SECTIONS.find((section) => section.key === "general")?.fields).toEqual([
      "name",
      "description",
    ]);
  });

  it("accepts an explicit empty value and writes only the description", () => {
    const draft = { ...startConfigureSession(hosts()).draft, selected };
    const preview = previewFieldEdit(draft, hosts(), "description", "", "once");
    expect(preview.invalid).toBeNull();
    expect(preview.changes.toSorted()).toEqual(selected.toSorted());
    expect(preview.linkEnds).toEqual([key(envC)]);
    const review = reviewBotConfiguration(
      editBotField(draft, "description", "", "once"),
      hosts(),
      ids(),
    );
    expect(review.ready).toBe(true);
    const patchOn = (environmentId: EnvironmentId) =>
      review.patches.find((patch) => patch.environmentId === environmentId)!.input;
    expect(patchOn(envA).set).toEqual({ description: "" });
    expect(patchOn(envB).set).toEqual({ description: "" });
    expect(patchOn(envA).links).toEqual([{ field: "description", linkGroupId: null }]);
    // envC stays out of the edit: its link ends, its own description is not written.
    expect(patchOn(envC).set).toBeUndefined();
    expect(patchOn(envC).links).toEqual([{ field: "description", linkGroupId: null }]);
    for (const patch of review.patches) expect(patch.input.clear).toBeUndefined();
    expect(previewFieldEdit(draft, hosts(), "name", "", "once").invalid).toBe("required");
  });
});

describe("Configure field state", () => {
  it("reports differing values and links among the selection only", () => {
    const hosts = fleet();
    const state = configureFieldState(hosts, [key(envA), key(envB)], "limitMinutes");
    expect(state.differs).toBe(true);
    expect(state.link).toBe("partial");
    expect(state.outsideLinked).toEqual([key(envC)]);
    expect(scopeChoices(state, [key(envA), key(envB)])).toEqual(["once", "linked", "withLinked"]);
    // Bots grouped only by name are never offered a link.
    expect(scopeChoices(state, [key(envA), key(envB)], false)).toEqual(["keepLinks"]);
    expect(defaultFieldScope(state, [key(envA), key(envB)])).toBe("once");
  });

  it("defaults to linked only when the selection is exactly one link group", () => {
    const hosts = fleet();
    const selected = [key(envA), key(envC)];
    const state = configureFieldState(hosts, selected, "limitMinutes");
    expect(state).toMatchObject({ differs: false, link: "linked", outsideLinked: [] });
    expect(defaultFieldScope(state, selected)).toBe("linked");
    const alone = configureFieldState(hosts, [key(envA)], "limitMinutes");
    expect(scopeChoices(alone, [key(envA)])).toEqual(["once", "withLinked"]);
    expect(defaultFieldScope(alone, [key(envA)])).toBe("once");
  });
});

describe("Configure field preview", () => {
  const selected = [key(envA), key(envB)];
  const draft = () => ({ ...startConfigureSession(fleet()).draft, selected });

  it("shows the link-only change on an unselected linked host before approval", () => {
    const preview = previewFieldEdit(draft(), fleet(), "limitMinutes", 60, "once");
    expect(preview.changes.toSorted()).toEqual(selected.toSorted());
    expect(preview.alsoChanges).toEqual([]);
    expect(preview.linkEnds).toEqual([key(envC)]);
    expect(preview.hosts.find((entry) => entry.key === key(envC))).toMatchObject({
      outsideSelection: true,
      linkOnly: true,
      values: [],
    });
  });

  it("writes the linked host's value only when the edit includes linked hosts", () => {
    const preview = previewFieldEdit(draft(), fleet(), "limitMinutes", 60, "withLinked");
    expect(preview.alsoChanges).toEqual([key(envC)]);
    expect(preview.linkEnds).toEqual([]);
  });

  it("treats a blank limit as an explicit clear and refuses bad or no-op values", () => {
    const cleared = previewFieldEdit(draft(), fleet(), "limitMinutes", undefined, "once");
    expect(cleared.invalid).toBeNull();
    expect(cleared.hosts.find((entry) => entry.key === key(envB))?.values[0]).toMatchObject({
      field: "limitMinutes",
      from: 30,
      to: undefined,
    });
    expect(previewFieldEdit(draft(), fleet(), "limitMinutes", 1.5, "once").invalid).toBe("invalid");
    expect(previewFieldEdit(draft(), fleet(), "name", " ", "once").invalid).toBe("required");
    const same = { ...startConfigureSession(fleet()).draft, selected: [key(envA), key(envC)] };
    expect(previewFieldEdit(same, fleet(), "limitMinutes", 45, "linked").noop).toBe(true);
  });

  it("ignores other staged fields so each editor previews its own field", () => {
    const staged = editBotField(draft(), "name", "Ranger", "once");
    const preview = previewFieldEdit(staged, fleet(), "limitMinutes", 60, "once");
    expect(preview.hosts.flatMap((entry) => entry.values.map((value) => value.field))).toEqual([
      "limitMinutes",
      "limitMinutes",
    ]);
  });
});

describe("Configure review", () => {
  const current =
    (hosts: readonly BotConfigurationHost[]) => (entry: string, field: SharedBotField) => {
      const match = hosts.find((candidate) => botHostKey(candidate) === entry);
      return match ? sharedBotValues(match.bot)[field] : undefined;
    };
  const edited = () =>
    editBotField(
      { ...startConfigureSession(fleet()).draft, selected: [key(envA), key(envB)] },
      "limitMinutes",
      60,
      "once",
    );

  it("lays out every host per changed field, untouched fields left out", () => {
    const hosts = fleet();
    const review = reviewBotConfiguration(edited(), hosts, ids());
    const rows = reviewRows(review, hosts, current(hosts));
    expect(rows.map((row) => row.field)).toEqual(["limitMinutes"]);
    const [cellA, cellB, cellC] = rows[0]!.cells;
    expect(cellA!.change).toMatchObject({ from: 45, to: 60, valueChanges: true });
    expect(cellA!.change!.linkFrom).toEqual([key(envC)]);
    expect(cellA!.change!.linkTo).toEqual([]);
    expect(cellB!.change).toMatchObject({ from: 30, to: 60, linkFrom: [], linkTo: [] });
    expect(cellC).toMatchObject({ outsideSelection: true });
    expect(cellC!.change).toMatchObject({ from: 45, to: 45, valueChanges: false, linkTo: [] });
  });

  it("shows every field as it stands when asked, unchanged ones with their current links", () => {
    const hosts = fleet();
    const review = reviewBotConfiguration(edited(), hosts, ids());
    const rows = reviewRows(review, hosts, current(hosts), true);
    expect(rows.map((row) => row.field)).toEqual(CONFIGURE_SECTIONS.flatMap((s) => s.fields));
    const name = rows.find((row) => row.field === "name")!;
    expect(name.cells.every((cell) => cell.change === null && cell.current === "Scout")).toBe(true);
    const limit = rows.find((row) => row.field === "limitMinutes")!;
    expect(limit.cells[0]!.change).toMatchObject({ from: 45, to: 60 });
  });

  it("compares current settings read-only, with nothing to save even when edits are staged", () => {
    const hosts = fleet();
    const comparison = compareReview(edited(), hosts);
    expect(reviewWritesAnything(comparison)).toBe(false);
    expect(comparison.patches).toEqual([]);
    const rows = reviewRows(comparison, hosts, current(hosts), true);
    const limit = rows.find((row) => row.field === "limitMinutes")!;
    expect(limit.cells.map((cell) => [cell.current, cell.currentLinks, cell.change])).toEqual([
      [45, [key(envC)], null],
      [30, [], null],
      [45, [key(envA)], null],
    ]);
    expect(reviewWritesAnything(reviewBotConfiguration(edited(), hosts, ids()))).toBe(true);
  });

  it("matches a frozen review to live hosts regardless of generated ids, until a revision moves", () => {
    const hosts = fleet();
    const frozen = reviewBotConfiguration(edited(), hosts, ids());
    const again = reviewBotConfiguration(edited(), hosts, {
      newGroupId: () => "other",
      newOperationId: () => "other",
    });
    expect(reviewFingerprint(frozen, hosts)).toBe(reviewFingerprint(again, hosts));
    const moved = [hosts[0]!, host(envB, { bot: { limitMinutes: 30 }, revision: 4 }), hosts[2]!];
    expect(reviewFingerprint(frozen, moved)).not.toBe(
      reviewFingerprint(reviewBotConfiguration(edited(), moved, ids()), moved),
    );
  });

  it("rebases on live hosts while keeping the edits and the chosen destinations", () => {
    const draft = edited();
    const live = [
      host(envA, { links: { limitMinutes: "limit" } }),
      host(envB, { bot: { limitMinutes: 50 } }),
      fleet()[2]!,
    ];
    expect(reviewBotConfiguration(draft, live, ids()).issues).toContainEqual({
      kind: "drift",
      key: key(envB),
      field: "limitMinutes",
    });
    const rebased = rebaseConfigureDraft(draft, live);
    expect(rebased.selected).toEqual(draft.selected);
    expect(rebased.edits).toBe(draft.edits);
    expect(reviewBotConfiguration(rebased, live, ids()).ready).toBe(true);
  });
});

describe("Configure save progress", () => {
  const applied = (operationId: string): BotConfigPatchResult => ({
    status: "applied",
    version: 1,
    operationId,
    botId: "scout",
    revision: 4,
    changedFields: ["limitMinutes"],
    linkChangedFields: [],
    appliedAt: "2026-12-20T00:00:00.000Z",
    replayed: false,
  });

  it("retries only unanswered hosts and stops retrying after a conflict", () => {
    const hosts = fleet();
    const review = reviewBotConfiguration(
      editBotField(
        { ...startConfigureSession(hosts).draft, selected: [key(envA), key(envB)] },
        "limitMinutes",
        60,
        "once",
      ),
      hosts,
      ids(),
    );
    const [first, second] = review.patches;
    const partial: BotConfigurationProgress = {
      results: new Map([[key(first!.environmentId), applied(first!.input.operationId)]]),
      deferred: [],
      retry: review.patches.slice(1),
      needsReview: [],
      applied: [key(first!.environmentId)],
      complete: false,
    };
    expect(canRetrySave(partial)).toBe(true);
    expect(progressRows(review, partial, hosts).map((row) => row.state.kind)).toEqual(
      review.hosts.map((entry) => (entry.key === key(first!.environmentId) ? "saved" : "pending")),
    );

    const conflicted: BotConfigurationProgress = {
      ...partial,
      results: new Map([
        ...partial.results,
        [
          key(second!.environmentId),
          {
            status: "conflict",
            version: 1,
            operationId: second!.input.operationId,
            botId: "scout",
            expectedRevision: 3,
            currentRevision: 5,
          },
        ],
      ]),
      retry: [],
      needsReview: [key(second!.environmentId)],
    };
    expect(canRetrySave(conflicted)).toBe(false);
    // A real refusal is the one partial save that is replanned from live hosts.
    expect(canReviewAgain({ saving: false, progress: conflicted })).toBe(true);
    expect(canReviewAgain({ saving: true, progress: conflicted })).toBe(false);
    expect(canReviewAgain({ saving: false, progress: partial })).toBe(false);
    expect(
      progressRows(review, conflicted, hosts).find((row) => row.key === key(second!.environmentId))
        ?.state,
    ).toEqual({ kind: "conflict" });
  });

  it("holds a lost reply's host as missing while it is gone, then Retry resends its operation", async () => {
    const hosts = [host(envA), host(envB)];
    const review = reviewBotConfiguration(
      editBotField(startConfigureSession(hosts).draft, "limitMinutes", 60, "once"),
      hosts,
      ids(),
    );
    const sent: string[] = [];
    let dropB = true;
    const send = async (patch: BotConfigurationPatch) => {
      sent.push(patch.input.operationId);
      if (patch.environmentId === envB && dropB) {
        dropB = false;
        throw new Error("reply lost");
      }
      return applied(patch.input.operationId);
    };
    const first = await saveBotConfiguration(review, hosts, send, ids());
    expect(first.retry).toEqual([review.patches[1]]);
    const stateOfB = (live: readonly BotConfigurationHost[]) =>
      progressRows(review, first, live).find((row) => row.key === key(envB))?.state;

    for (const live of [[hosts[0]!], [hosts[0]!, host(envB, { bot: { id: "replacement" } })]]) {
      expect(missingBotReviewHosts(review, first, live)).toEqual([key(envB)]);
      expect(stateOfB(live)).toEqual({ kind: "missing" });
    }
    expect(canRetrySave(first)).toBe(true);
    // Replanning now would drop B's frozen operation, so only Retry or a deliberate discard remain.
    expect(canReviewAgain({ saving: false, progress: first })).toBe(false);
    expect(discardSummary(first)).toEqual({
      applied: [key(envA)],
      unconfirmed: [key(envB)],
      linksLeft: [],
    });

    expect(missingBotReviewHosts(review, first, hosts)).toEqual([]);
    expect(stateOfB(hosts)).toEqual({ kind: "pending" });
    const retried = await saveBotConfiguration(review, hosts, send, ids(), first);
    const [opA, opB] = review.patches.map((patch) => patch.input.operationId);
    expect(sent).toEqual([opA, opB, opB]);
    expect(retried).toMatchObject({ complete: true, needsReview: [] });
  });
});

describe("Configure link repairs", () => {
  // Leaving A and B independent ends C's link with A; C can't take the write, so it is deferred.
  const reviewWith = (status: BotConfigurationHost["status"]) => {
    const hosts = fleet().map((entry) =>
      entry.environmentId === envC ? { ...entry, status } : entry,
    );
    const review = reviewBotConfiguration(
      editBotField(
        { ...startConfigureSession(hosts).draft, selected: [key(envA), key(envB)] },
        "limitMinutes",
        60,
        "once",
      ),
      hosts,
      ids(),
    );
    return { hosts, review };
  };

  it("says a denied survivor needs access and an offline one needs to reconnect, then Retry", () => {
    const denied = reviewWith("denied");
    expect(denied.review.deferred.map((repair) => repair.environmentId)).toEqual([envC]);
    expect(repairWaits(denied.review.deferred, denied.hosts)).toEqual({
      unreachable: [],
      denied: [key(envC)],
      retry: [],
    });
    const offline = reviewWith("offline");
    expect(repairWaits(offline.review.deferred, offline.hosts).unreachable).toEqual([key(envC)]);

    const progress: BotConfigurationProgress = {
      results: new Map(),
      deferred: denied.review.deferred,
      retry: [],
      needsReview: [],
      applied: [key(envA), key(envB)],
      complete: false,
      review: denied.review,
    };
    const waiting = (hosts: readonly BotConfigurationHost[]) =>
      progressRows(denied.review, progress, hosts).find((row) => row.key === key(envC))?.state;
    expect(waiting(denied.hosts)).toEqual({ kind: "waiting", reason: "denied" });
    expect(waiting(offline.hosts)).toEqual({ kind: "waiting", reason: "unreachable" });
    expect(waiting(fleet())).toEqual({ kind: "waiting", reason: "retry" });
    expect(waiting(fleet().filter((entry) => entry.environmentId !== envC))).toEqual({
      kind: "missing",
    });
    expect(canRetrySave(progress)).toBe(true);
  });

  it("keeps an outside host's deferred link end through its absence and sends it once it's back", async () => {
    const { hosts, review } = reviewWith("offline");
    const sent: string[] = [];
    const send = async (patch: BotConfigurationPatch): Promise<BotConfigPatchResult> => {
      sent.push(`${patch.environmentId}:${patch.input.operationId}`);
      return {
        status: "applied",
        version: 1,
        operationId: patch.input.operationId,
        botId: patch.input.botId,
        revision: 4,
        changedFields: [],
        linkChangedFields: ["limitMinutes"],
        appliedAt: "2026-12-20T00:00:00.000Z",
        replayed: false,
      };
    };
    const first = await saveBotConfiguration(review, hosts, send, ids());
    expect(first).toMatchObject({ applied: [key(envA), key(envB)], needsReview: [] });
    expect(first.deferred.map((repair) => repair.environmentId)).toEqual([envC]);
    expect(sent.map((entry) => entry.split(":")[0])).toEqual([envA, envB]);

    // C leaves entirely: Retry waits and Review again is refused, so C's repair isn't lost.
    const withoutC = hosts.filter((entry) => entry.environmentId !== envC);
    expect(missingBotReviewHosts(review, first, withoutC)).toEqual([key(envC)]);
    expect(canRetrySave(first)).toBe(true);
    expect(canReviewAgain({ saving: false, progress: first })).toBe(false);
    expect(discardSummary(first)).toEqual({
      applied: [key(envA), key(envB)],
      unconfirmed: [],
      linksLeft: [key(envC)],
    });

    const back = fleet();
    expect(missingBotReviewHosts(review, first, back)).toEqual([]);
    const lost = await saveBotConfiguration(
      review,
      back,
      async (patch) => {
        await send(patch);
        throw new Error("lost repair reply");
      },
      ids(),
      first,
    );
    expect(discardSummary(lost)).toEqual({
      applied: [key(envA), key(envB)],
      unconfirmed: [key(envC)],
      linksLeft: [],
    });
    const retried = await saveBotConfiguration(review, back, send, ids(), lost);
    expect(sent.map((entry) => entry.split(":")[0])).toEqual([envA, envB, envC, envC]);
    expect(sent[3]).toBe(sent[2]);
    expect(retried).toMatchObject({ complete: true, deferred: [] });
  });
  it("holds Retry while a saved member of the repaired group is hidden, then sends only C", async () => {
    // A and C share one limit group; A and B were saved once, ending C's link while C was offline.
    const { hosts, review } = reviewWith("offline");
    const sent: EnvironmentId[] = [];
    const send = async (patch: BotConfigurationPatch): Promise<BotConfigPatchResult> => {
      sent.push(patch.environmentId);
      return {
        status: "applied",
        version: 1,
        operationId: patch.input.operationId,
        botId: patch.input.botId,
        revision: 4,
        changedFields: [],
        linkChangedFields: ["limitMinutes"],
        appliedAt: "2026-12-20T00:00:00.000Z",
        replayed: false,
      };
    };
    const first = await saveBotConfiguration(review, hosts, send, ids());
    expect(first).toMatchObject({ applied: [key(envA), key(envB)], needsReview: [] });
    expect(first.deferred.map((repair) => repair.environmentId)).toEqual([envC]);

    // The scope now shows B and C; C is back online and A, already saved, is out of view.
    const [liveA, liveB, liveC] = fleet();
    const narrowed = [liveB!, liveC!];
    expect(missingBotReviewHosts(review, first, narrowed)).toEqual([key(envA)]);
    expect(heldRetryHosts(review, first, narrowed)).toEqual({ owed: [], hidden: [key(envA)] });
    expect(
      progressRows(review, first, narrowed).find((row) => row.key === key(envA))?.state,
    ).toEqual({ kind: "saved", hidden: true });
    // Progress is kept: Retry stays the way forward and nothing is replanned.
    expect(canRetrySave(first)).toBe(true);
    expect(canReviewAgain({ saving: false, progress: first })).toBe(false);

    const restored = [liveA!, liveB!, liveC!];
    expect(missingBotReviewHosts(review, first, restored)).toEqual([]);
    expect(heldRetryHosts(review, first, restored)).toEqual({ owed: [], hidden: [] });
    const retried = await saveBotConfiguration(review, restored, send, ids(), first);
    expect(sent).toEqual([envA, envB, envC]);
    expect(retried).toMatchObject({ complete: true, needsReview: [], deferred: [] });
  });

  it("still asks for a fresh review when a shown member really moved", async () => {
    const { hosts, review } = reviewWith("offline");
    const first = await saveBotConfiguration(
      review,
      hosts,
      async (patch) => ({
        status: "applied",
        version: 1,
        operationId: patch.input.operationId,
        botId: patch.input.botId,
        revision: 4,
        changedFields: [],
        linkChangedFields: ["limitMinutes"],
        appliedAt: "2026-12-20T00:00:00.000Z",
        replayed: false,
      }),
      ids(),
    );
    // B joined another group elsewhere after it was saved: a real move, so Retry sends nothing.
    const moved = fleet().map((entry) =>
      entry.environmentId === envB ? { ...entry, links: { limitMinutes: "elsewhere" } } : entry,
    );
    const retried = await saveBotConfiguration(
      review,
      moved,
      async () => {
        throw new Error("nothing should be sent");
      },
      ids(),
      first,
    );
    expect(retried.needsReview).toContain(key(envB));
    expect(canReviewAgain({ saving: false, progress: retried })).toBe(true);
    expect(
      progressRows(review, retried, moved).find((row) => row.key === key(envB))?.state.kind,
    ).not.toBe("missing");
  });
});

describe("Configure session handoffs", () => {
  const progress = (complete: boolean): BotConfigurationProgress => ({
    results: new Map(),
    deferred: [],
    retry: [],
    needsReview: [],
    applied: [key(envA)],
    complete,
  });

  it("lands a late save only on the session that started it", () => {
    const hosts = fleet();
    const draft = editBotField(startConfigureSession(hosts).draft, "limitMinutes", 60, "once");
    const review = reviewBotConfiguration(draft, hosts, ids());
    const saving = { draft, stage: "review" as const, review, progress: null, saving: true };

    expect(landSaveProgress(saving, review, progress(false))).toMatchObject({
      saving: false,
      progress: progress(false),
    });
    expect(landSaveProgress(saving, review, progress(true))).toBeNull();
    expect(landSaveProgress(saving, review, null)).toMatchObject({ saving: false, progress: null });

    // Discarded, or replaced by a newer review: a late reply leaves it alone.
    expect(landSaveProgress(undefined, review, progress(true))).toBeUndefined();
    const newer = { ...saving, review: reviewBotConfiguration(draft, hosts, ids()) };
    expect(landSaveProgress(newer, review, progress(true))).toBeUndefined();
    expect(landSaveProgress(newer, review, null)).toBeUndefined();
  });

  it("refuses to replan while saving and allows it before anything is sent", () => {
    expect(canReviewAgain({ saving: false, progress: null })).toBe(true);
    expect(canReviewAgain({ saving: true, progress: null })).toBe(false);
  });

  it("reopens unfinished same-name work after the group gains or loses an environment", () => {
    const group = (...ids: string[]) => `same-name:${JSON.stringify(ids)}`;
    const start = startConfigureSession(fleet());
    const staged = { ...start, draft: editBotField(start.draft, "limitMinutes", 60, "once") };
    const sessions = new Map([
      [group("a", "b"), staged],
      [group("x", "y"), start],
    ]);
    expect(keptConfigureKey(sessions, group("a", "b", "c"))).toBe(group("a", "b"));
    expect(keptConfigureKey(sessions, "b")).toBe(group("a", "b"));
    expect(keptConfigureKey(sessions, group("x", "y"))).toBeUndefined();
    expect(keptConfigureKey(sessions, "c")).toBeUndefined();
  });

  it("keeps only staged, reviewed or saving work past a narrowed scope", () => {
    const hosts = fleet();
    const start = startConfigureSession(hosts);
    const staged = editBotField(start.draft, "limitMinutes", 60, "once");
    const review = reviewBotConfiguration(staged, hosts, ids());

    // Clean Compare, a selection change, a reverted last edit and a released selection hold nothing.
    expect(hasKeptConfigureSession(undefined)).toBe(false);
    expect(hasKeptConfigureSession(start)).toBe(false);
    expect(hasKeptConfigureSession({ ...start, stage: "compare" })).toBe(false);
    expect(
      hasKeptConfigureSession({
        ...start,
        draft: toggleConfigureHost(start.draft, hosts, key(envB)),
      }),
    ).toBe(false);
    expect(
      hasKeptConfigureSession({ ...start, draft: revertBotField(staged, "limitMinutes") }),
    ).toBe(false);
    expect(
      hasKeptConfigureSession({ ...start, draft: releaseConfigureSelection(staged, hosts) }),
    ).toBe(false);

    expect(hasKeptConfigureSession({ ...start, draft: staged })).toBe(true);
    expect(hasKeptConfigureSession({ ...start, draft: staged, stage: "compare" })).toBe(true);
    const frozen = { ...start, draft: staged, stage: "review" as const, review };
    expect(hasKeptConfigureSession(frozen)).toBe(true);
    expect(hasKeptConfigureSession({ ...frozen, saving: true })).toBe(true);
    expect(hasKeptConfigureSession({ ...frozen, progress: progress(false) })).toBe(true);
  });

  it("names a selected host that left by its environment", () => {
    const labels = new Map([[envB, "Studio"]]);
    expect(installationKeyLabel(key(envB), [], labels)).toBe("Studio");
    expect(
      installationKeyLabel(
        key(envA),
        [{ health: { environmentId: envA }, label: "Laptop" }],
        labels,
      ),
    ).toBe("Laptop");
    expect(installationKeyLabel(key(envC), [], labels)).toBeUndefined();
  });
});

describe("Configure inputs", () => {
  it("keeps a host that hasn't reported providers unverified rather than empty", () => {
    const provider = { instanceId: ProviderInstanceId.make("codex") } as ServerProvider;
    const reported = reportedProviders([envA, envB, envC], [[provider], undefined, []]);
    expect([...reported.keys()]).toEqual([envA, envC]);
    expect(reported.get(envC)).toEqual([]);

    const hosts = [
      host(envA, { models: [{ model: "gpt-test" }, { model: "gpt-big" }] }),
      host(envB, { models: undefined }),
    ];
    const review = reviewBotConfiguration(
      editBotField(
        { ...startConfigureSession(hosts).draft, selected: [key(envA), key(envB)] },
        "modelSelection",
        { model: "gpt-big" },
        "once",
      ),
      hosts,
      ids(),
    );
    expect(review.issues.map((issue) => issue.kind)).toEqual(["model-unverified"]);
    expect(modelChoices(hosts, [key(envA), key(envB)], new Map())[0]?.missingOn).toEqual([]);
  });

  it("names a link member's environment even when this Bot's installations don't include it", () => {
    const installations = [{ health: { environmentId: envA }, label: "Laptop" }];
    const labels = new Map([
      [envA, "Old name"],
      [envB, "Studio"],
    ]);
    expect(linkEnvironmentLabel(envA, installations, labels)).toBe("Laptop");
    expect(linkEnvironmentLabel(envB, installations, labels)).toBe("Studio");
    expect(linkEnvironmentLabel(envC, installations, labels)).toBeUndefined();
  });

  it("runs one save at a time when Save is triggered twice before a render", async () => {
    const guard = createSaveGuard();
    let release!: () => void;
    let calls = 0;
    const task = () => {
      calls += 1;
      return new Promise<string>((resolve) => {
        release = () => resolve("saved");
      });
    };
    const first = guard(task);
    const second = guard(task);
    expect(await second).toBeUndefined();
    release();
    expect(await first).toBe("saved");
    expect(calls).toBe(1);
    await expect(guard(async () => "again")).resolves.toBe("again");
  });
});

describe("Configure values", () => {
  it("lists models from each selected host's own provider and where they are missing", () => {
    const hosts = [
      host(envA, { models: [{ model: "gpt-test" }, { model: "gpt-big" }] }),
      host(envB, { models: [{ model: "gpt-test" }] }),
    ];
    const choices = modelChoices(hosts, [key(envA), key(envB)], new Map());
    expect(choices).toEqual([
      { model: "gpt-big", name: "gpt-big", missingOn: [key(envB)] },
      { model: "gpt-test", name: "gpt-test", missingOn: [] },
    ]);
  });

  it("names clears instead of showing blanks", () => {
    const context = { resolve: mSource, modelName: (model: string) => model };
    expect(displayFieldValue("limitMinutes", undefined, context)).toBe("Unlimited");
    expect(displayFieldValue("limitMinutes", 45, context)).toBe("45 min");
    expect(displayFieldValue("autoSettle", undefined, context)).toBe("Follows conversation mode");
  });
});
