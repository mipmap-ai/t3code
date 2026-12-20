import {
  botHostKey,
  editBotField,
  reviewBotConfiguration,
  sharedBotValues,
  type BotConfigurationHost,
  type BotConfigurationProgress,
  type BotFieldLinks,
} from "@t3tools/client-runtime/bot-configuration";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type BotConfigPatchResult,
  type UltraBot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  canRetrySave,
  configureFieldState,
  defaultFieldScope,
  displayFieldValue,
  initialConfigureSelection,
  modelChoices,
  previewFieldEdit,
  progressRows,
  rebaseConfigureDraft,
  reviewFingerprint,
  reviewRows,
  scopeChoices,
  startConfigureSession,
  toggleConfigureHost,
} from "./botConfigure.logic";
import { m } from "../../../i18n/messages";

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

  it("keeps at least one host selected", () => {
    const draft = startConfigureSession([host(envA), host(envB)]).draft;
    const one = toggleConfigureHost(draft, key(envB));
    expect(one.selected).toEqual([key(envA)]);
    expect(toggleConfigureHost(one, key(envA))).toBe(one);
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
    const rows = reviewRows(review, hosts, (entry, field) => {
      const match = hosts.find((candidate) => botHostKey(candidate) === entry);
      return match ? sharedBotValues(match.bot)[field] : undefined;
    });
    expect(rows.map((row) => row.field)).toEqual(["limitMinutes"]);
    const [cellA, cellB, cellC] = rows[0]!.cells;
    expect(cellA!.change).toMatchObject({ from: 45, to: 60, valueChanges: true });
    expect(cellA!.change!.linkFrom).toEqual([key(envC)]);
    expect(cellA!.change!.linkTo).toEqual([]);
    expect(cellB!.change).toMatchObject({ from: 30, to: 60, linkFrom: [], linkTo: [] });
    expect(cellC).toMatchObject({ outsideSelection: true });
    expect(cellC!.change).toMatchObject({ from: 45, to: 45, valueChanges: false, linkTo: [] });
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
    expect(progressRows(review, partial).map((row) => row.state.kind)).toEqual(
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
    expect(
      progressRows(review, conflicted).find((row) => row.key === key(second!.environmentId))?.state,
    ).toEqual({ kind: "conflict" });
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
    const context = { resolve: m, modelName: (model: string) => model };
    expect(displayFieldValue("limitMinutes", undefined, context)).toBe("Unlimited");
    expect(displayFieldValue("limitMinutes", 45, context)).toBe("45 min");
    expect(displayFieldValue("autoSettle", undefined, context)).toBe("Follows conversation mode");
  });
});
