import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ScheduledTaskError,
  type ScheduledTaskUpsertInput,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import { describe, expect, it } from "vite-plus/test";
import {
  avatarDesignRequest,
  needsBotHostUpdate,
  activeBotPicker,
  activeBotSendFailure,
  activeSentBotMessage,
  botMessage,
  botMessageFailure,
  botSendRequest,
  botChoices,
  botPreset,
  botEmptyState,
  botSettings,
  botThreadDisplay,
  deselectsBotOnBackspace,
  isBotThread,
  threadBot,
  groupBotChoices,
  matchingBots,
  rankedBots,
  rememberRecentBot,
  MAX_RECENT_BOTS,
  mentionSections,
  mobileBotPicker,
  normalizeBotSkills,
  offlineBotHost,
  readBotCloudMode,
  readBotFeatures,
  readBotSkills,
  saveBot,
  shouldNavigateAfterBotSend,
  threadHeaderTitle,
} from "./botEditor.ts";
import { groupBotsByIdentity } from "./botIdentity.ts";
import { squashAtomCommandFailure } from "./state/runtime.ts";

const first = EnvironmentId.make("first");
const second = EnvironmentId.make("second");
const bot: UltraBot = {
  id: "same-id",
  name: "Scout",
  instructions: "Review",
  description: "Check releases",
  enabled: true,
  projectId: ProjectId.make("shared"),
  modelSelection: {
    instanceId: ProviderInstanceId.make("replay"),
    model: "demo",
    options: [{ id: "reasoning", value: "high" }],
  },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "continue",
  scheduling: "disabled",
  limitMinutes: null,
};
const targets = [first, second].map((environmentId) => ({
  environmentId,
  label: String(environmentId),
}));
const entries = targets.map(({ environmentId }) => ({
  key: String(environmentId),
  environmentId,
  bot,
}));
const projects = [{ environmentId: first, id: bot.projectId, title: "Workshop" }];
const choices = botChoices(entries, targets, projects);
describe("Bot composer", () => {
  it("describes fixed settings in plain words without provider ids or raw option keys", () => {
    const label = botSettings({
      ...bot,
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet-4-5",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "fast_mode", value: true },
          { id: "thinking", value: false },
        ],
      },
      runtimeMode: "full-access",
      interactionMode: "plan",
    });
    expect(label).toBe(
      "Claude Sonnet 4.5 · Reasoning effort: high · Fast mode · Full access · Plans first",
    );
    expect(label).not.toMatch(/claudeAgent|reasoningEffort|full-access|plan\b|thinking/);
  });
  it("marks installations on other hosts as remote and none when the composer has no host", () => {
    const here = botChoices(entries, targets, projects, first);
    expect(here.map((c) => c.remote)).toEqual([false, true]);
    expect(botChoices(entries, targets, projects).map((c) => c.remote)).toEqual([false, false]);
    expect(here.map((c) => c.logicalBotId)).toEqual([bot.id, bot.id]);
  });
  it("resolves project access on the owning machine, never borrows a matching id, and ignores hidden legacy description in picker search", () => {
    expect(choices.map((c) => c.project)).toEqual(["Workshop", undefined]);
    expect(matchingBots(choices, "release")).toEqual([]);
    expect(matchingBots(choices, "scout")).toHaveLength(2);
    expect(matchingBots(choices, "workshop")).toEqual([choices[0]]);
    expect(matchingBots(choices, "second")).toEqual([choices[1]]);
    expect(matchingBots(choices, "sc", true)).toEqual([choices[0]]);
    expect(botSettings(bot)).toBe("demo · Reasoning: high · Asks before acting");
  });
  it("hides disabled bots in the dropdown, search and mentions across hosts", () => {
    const disabled = { ...choices[0]!, bot: { ...bot, enabled: false } };
    const enabled = { ...choices[1]!, project: "Workshop" };
    const mixed = [disabled, enabled];
    expect(matchingBots(mixed, "")).toEqual([enabled]);
    expect(matchingBots(mixed, "scout")).toEqual([enabled]);
    expect(matchingBots(mixed, "first")).toEqual([]);
    expect(matchingBots(mixed, "sc", true)).toEqual([enabled]);
    expect(mobileBotPicker(mixed, null, "", null).matches).toEqual([enabled]);
  });
  it("suspends Bot selection and search while another input owns the composer", () => {
    const picker = { owner: "draft", choice: choices[0], search: "sc" };
    expect(activeBotPicker(picker, "draft", true)).toBeNull();
    expect(activeBotPicker(picker, "other", false)).toBeNull();
    expect(activeBotPicker(picker, "draft", false)).toBe(picker);
  });
  it("only offers mentions for @ and blocks a paused or disconnected selection", () => {
    const selected = choices[0]!;
    expect(mobileBotPicker(choices, null, null, null).matches).toEqual([]);
    expect(mobileBotPicker(choices, null, null, { kind: "skill", query: "Sc" }).matches).toEqual(
      [],
    );
    expect(mobileBotPicker(choices, null, null, { kind: "path", query: "Sc" }).matches).toEqual([
      selected,
    ]);
    for (const next of [[], [{ ...selected, bot: { ...bot, enabled: false } }]]) {
      const state = mobileBotPicker(next, selected, null, null);
      expect(state.available).toBe(false);
      expect(state.selected?.key).toBe(selected.key);
    }
  });
  it("keeps the source separate from the user's exact message and never requests a run", () => {
    expect(botMessage(bot.id, "")).toEqual({ type: "message", id: bot.id, text: "" });
    const source = { id: "t", environmentId: first, title: "Release" };
    const text = "  Review @file\n\nSource thread: my own words  ";
    expect(botMessage(bot.id, text, source)).toEqual({ type: "message", id: bot.id, text, source });
    expect(botMessage(bot.id, text, undefined, "r1")).toEqual({
      type: "message",
      id: bot.id,
      text,
      requestId: "r1",
    });
  });
  it("resends an unconfirmed Bot message under its first identity and starts any other send fresh", () => {
    let minted = 0;
    const mint = () => `request-${++minted}`;
    const send = { owner: "draft", botKey: "bot", text: "Hello", sourceId: undefined };
    const first = botSendRequest(null, send, mint);
    expect(first.requestId).toBe("request-1");
    // The reply was lost and the user presses Send again on the same draft.
    expect(botSendRequest(first, send, mint)).toBe(first);
    for (const change of [
      { text: "Hello!" },
      { botKey: "other-bot" },
      { owner: "other-draft" },
      { sourceId: "thread-1" },
    ])
      expect(botSendRequest(first, { ...send, ...change }, mint).requestId).not.toBe("request-1");
    // Once the host confirms a send, the same words again are a new message.
    expect(botSendRequest(null, send, mint).requestId).not.toBe(first.requestId);
  });
  it("mints a Bot send's identity with the client's generator, never a global crypto", () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    // React Native clients have no reliable global `crypto`; a send must not depend on it.
    Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true });
    try {
      const send = { owner: "draft", botKey: "bot", text: "Hello", sourceId: undefined };
      expect(botSendRequest(null, send, () => "native-id").requestId).toBe("native-id");
    } finally {
      if (saved) Object.defineProperty(globalThis, "crypto", saved);
    }
  });
  it("shows a host's worded send errors but never a raw failure's paths or secrets", () => {
    const declined = "Bot no longer exists.";
    expect(botMessageFailure(new ScheduledTaskError({ message: declined }))).toBe(declined);
    const denied = new EnvironmentAuthorizationError({
      message: "This link cannot run Bots.",
      requiredScope: "orchestration:operate",
    });
    expect(botMessageFailure(denied)).toBe("This link cannot run Bots.");
    const safe = "Couldn’t confirm the Bot got your message. Check its chat before sending again.";
    const raw = "warning: override user /Users/brett/.config OPENROUTER_API_KEY=sk-or-v1-abc123";
    for (const failure of [new Error(raw), raw, { message: raw }, undefined])
      expect(botMessageFailure(failure)).toBe(safe);
    // Clients unwrap a failed command's cause before asking what to show.
    const shown = (cause: Cause.Cause<unknown>) =>
      botMessageFailure(squashAtomCommandFailure({ cause }));
    expect(shown(Cause.fail(new ScheduledTaskError({ message: declined })))).toBe(declined);
    expect(shown(Cause.fail(denied))).toBe("This link cannot run Bots.");
    for (const cause of [Cause.die(raw), Cause.die(new Error(raw)), Cause.fail(new Error(raw))])
      expect(shown(cause)).toBe(safe);
    // Only a host that honors request ids is said to make a resend safe.
    expect(botMessageFailure(new Error(raw), undefined, true)).toBe(
      "Delivery unconfirmed. Retry here with the same message to avoid duplicates.",
    );
    expect(botMessageFailure(denied, undefined, true)).toBe("This link cannot run Bots.");
    // The host's catch-all can follow a delivery, e.g. a receipt write that failed after dispatch.
    const generic = new ScheduledTaskError({ message: "Could not process Bot request." });
    expect(botMessageFailure(generic)).toBe(safe);
    expect(shown(Cause.fail(generic))).toBe(safe);
    expect(botMessageFailure(generic, undefined, true)).toBe(
      "Delivery unconfirmed. Retry here with the same message to avoid duplicates.",
    );
  });
  it("stays in the current thread on Bot sends from an existing thread, navigates from drafts, and scopes the sent-Bot chip to its owner", () => {
    expect(shouldNavigateAfterBotSend(undefined)).toBe(true);
    expect(shouldNavigateAfterBotSend({ id: "thread-1" })).toBe(false);
    const sent = {
      owner: "thread-1",
      environmentId: first,
      threadId: ThreadId.make("thread:bot-chat:1"),
      botName: bot.name,
      environment: "first",
    };
    expect(activeSentBotMessage(null, "thread-1")).toBeNull();
    expect(activeSentBotMessage(sent, "thread-2")).toBeNull();
    expect(activeSentBotMessage(sent, "thread-1")).toBe(sent);
  });
  it("keeps a failed Bot send beside its own composer and Bot only", () => {
    const failure = { owner: "thread-1", botKey: "bot-a", message: "Bot no longer exists." };
    expect(activeBotSendFailure(failure, "thread-1", "bot-a")).toBe(failure);
    expect(activeBotSendFailure(failure, "thread-2", "bot-a")).toBeNull();
    expect(activeBotSendFailure(failure, "thread-1", "bot-b")).toBeNull();
    expect(activeBotSendFailure(failure, "thread-1", undefined)).toBeNull();
    expect(activeBotSendFailure(null, "thread-1", "bot-a")).toBeNull();
  });
  it("offers to reconnect the selected Bot's own host only when a retry could help", () => {
    const at = (environmentId: EnvironmentId, phase: string) => ({
      environmentId,
      connection: { phase },
    });
    const selected = { environmentId: second };
    expect(offlineBotHost(selected, [at(first, "error"), at(second, "error")])).toBe(second);
    expect(offlineBotHost(selected, [at(second, "offline")])).toBe(second);
    // An automatic retry in backoff must not hide the manual one.
    expect(offlineBotHost(selected, [at(second, "reconnecting")])).toBe(second);
    expect(offlineBotHost(selected, [at(second, "connecting")])).toBe(second);
    expect(offlineBotHost(selected, [at(first, "error"), at(second, "connected")])).toBeNull();
    expect(offlineBotHost(selected, [at(second, "unsupported")])).toBeNull();
    expect(offlineBotHost(selected, [at(first, "error")])).toBeNull();
    expect(offlineBotHost(null, [at(second, "error")])).toBeNull();
  });
  it("groups a renamed mirror across environments while different ids with the same name stay separate, even on one environment", () => {
    const { bots, nameMatches } = groupBotsByIdentity(
      [
        { environmentId: first, bot },
        { environmentId: second, bot: { ...bot, name: "Scout renamed" } },
        { environmentId: second, bot: { ...bot, id: "other-id", name: "  scout " } },
        { environmentId: first, bot: { ...bot, id: "dup-1", name: "Dup" } },
        { environmentId: first, bot: { ...bot, id: "dup-2", name: "Dup" } },
      ],
      new Map(),
    );
    expect(
      bots.map((entry) => [
        entry.logicalBotId,
        entry.installations.map((installation) => installation.environmentId),
      ]),
    ).toEqual([
      ["dup-1", [first]],
      ["dup-2", [first]],
      ["other-id", [second]],
      ["same-id", [first, second]],
    ]);
    expect(nameMatches).toEqual([
      ["dup-1", "dup-2"],
      ["other-id", "same-id"],
    ]);
  });
});

describe("Bot ranking and host choice", () => {
  const host = (id: string, label: string) => ({ environmentId: EnvironmentId.make(id), label });
  const here = host("here", "This Mac");
  const vps = host("vps", "VPS");
  const air = host("air", "Air");
  const make = (
    env: { environmentId: EnvironmentId; label: string },
    id: string,
    name: string,
    extra: { logicalBotId?: string; enabled?: boolean; project?: boolean } = {},
  ) =>
    botChoices(
      [
        {
          key: JSON.stringify([env.environmentId, id]),
          environmentId: env.environmentId,
          bot: { ...bot, id, name, enabled: extra.enabled ?? true },
          ...(extra.logicalBotId ? { logicalBotId: extra.logicalBotId } : {}),
        },
      ],
      [here, vps, air],
      extra.project === false
        ? []
        : [{ environmentId: env.environmentId, id: bot.projectId, title: "Workshop" }],
      here.environmentId,
    )[0]!;

  it("puts this host's install first among same-name Bots in the dropdown and @ results, even when a remote one is recent", () => {
    const remote = make(vps, "remote-scout", "Scout");
    const local = make(here, "local-scout", "Scout");
    const other = make(air, "atlas", "Atlas");
    const recent = ["remote-scout"];
    expect(rankedBots([remote, other, local], recent).map((c) => c.bot.id)).toEqual([
      "local-scout",
      "remote-scout",
      "atlas",
    ]);
    // @ results go through the same order, so Enter picks the local Scout.
    const mentioned = rankedBots(matchingBots([remote, other, local], "sc", true), recent);
    expect(mentioned[0]?.environmentId).toBe(here.environmentId);
    // Without a recent remote, alphabetical order still keeps the same-name pair local-first.
    expect(rankedBots([remote, local, other]).map((c) => c.bot.id)).toEqual([
      "atlas",
      "local-scout",
      "remote-scout",
    ]);
  });

  it("leads with recently used Bots and forgets duplicates beyond the cap", () => {
    const atlas = make(here, "atlas", "Atlas");
    const zed = make(here, "zed", "Zed");
    expect(rankedBots([atlas, zed]).map((c) => c.bot.id)).toEqual(["atlas", "zed"]);
    expect(rankedBots([atlas, zed], ["zed"]).map((c) => c.bot.id)).toEqual(["zed", "atlas"]);
    let recent: string[] = [];
    for (let i = 0; i < MAX_RECENT_BOTS + 2; i++) recent = rememberRecentBot(recent, `bot-${i}`);
    recent = rememberRecentBot(recent, "bot-5");
    expect(recent[0]).toBe("bot-5");
    expect(recent).toHaveLength(MAX_RECENT_BOTS);
    expect(new Set(recent).size).toBe(recent.length);
  });

  it("groups installations only on a proven logical identity, never a shared name, and one per host", () => {
    const mirrorHere = make(here, "a", "Scout");
    const mirrorVps = make(vps, "b", "Scout renamed", { logicalBotId: "a" });
    const namesake = make(air, "c", "Scout");
    const sameHostDuplicate = make(here, "d", "Scout", { logicalBotId: "a" });
    const groups = groupBotChoices([mirrorVps, namesake, mirrorHere, sameHostDuplicate]);
    expect(groups.map((g) => g.installations.map((c) => c.bot.id))).toEqual([
      ["a", "b"],
      ["d"],
      ["c"],
    ]);
    expect(groups[0]!.primary.environmentId).toBe(here.environmentId);
  });

  it("sends a plain pick to a usable host before an unusable local one", () => {
    const brokenHere = make(here, "a", "Scout", { project: false });
    const fineVps = make(vps, "a", "Scout");
    const [group] = groupBotChoices([brokenHere, fineVps]);
    expect(group!.primary.environmentId).toBe(vps.environmentId);
    expect(group!.installations.map((c) => c.environmentId)).toEqual([
      vps.environmentId,
      here.environmentId,
    ]);
  });

  it("explains empty results: no Bots, only paused Bots, or no match", () => {
    const paused = make(here, "p", "Pilot", { enabled: false });
    const live = make(here, "l", "Lumen");
    expect(botEmptyState([], "")).toBe("none");
    expect(botEmptyState([paused, live], "pil")).toBe("paused");
    expect(botEmptyState([paused, live], "pil", true)).toBe("paused");
    expect(botEmptyState([paused, live], "zzz")).toBe("noMatch");
    const state = mobileBotPicker([paused, live], null, "pil", null);
    expect(state.matches).toEqual([]);
    expect(state.empty).toBe("paused");
    expect(mobileBotPicker([paused, live], null, "", null).empty).toBeNull();
  });

  it("@ mentions offer only active matching Bots, ahead of thread and file sections", () => {
    const snow = make(here, "s", "Snow");
    const pausedSnow = make(vps, "p", "Snowfall", { enabled: false });
    const state = mobileBotPicker([pausedSnow, snow], null, null, { kind: "path", query: "Snow" });
    expect(state.mention).toBe(true);
    expect(state.matches).toEqual([snow]);
    const items = [
      { id: "t1", type: "thread" },
      { id: "f1", type: "path" },
      { id: "t2", type: "thread" },
      { id: "e1", type: "environment" },
    ];
    expect(
      mentionSections(items).map((section) => [section.kind, section.items.map((i) => i.id)]),
    ).toEqual([
      ["threads", ["t1", "t2"]],
      ["files", ["f1"]],
      ["other", ["e1"]],
    ]);
  });

  it("flags a paused selection so the composer can offer a way out", () => {
    const paused = make(here, "p", "Pilot", { enabled: false });
    const state = mobileBotPicker([paused], paused, null, null);
    expect(state.paused).toBe(true);
    expect(state.available).toBe(false);
    expect(mobileBotPicker([make(here, "p", "Pilot")], paused, null, null).paused).toBe(false);
  });

  it("deselects the Bot on Backspace only in an empty composer with a Bot selected", () => {
    const base = { key: "Backspace", text: "", selected: true };
    expect(deselectsBotOnBackspace(base)).toBe(true);
    expect(deselectsBotOnBackspace({ ...base, text: "hi" })).toBe(false);
    expect(deselectsBotOnBackspace({ ...base, selected: false })).toBe(false);
    expect(deselectsBotOnBackspace({ ...base, key: "Delete" })).toBe(false);
    expect(deselectsBotOnBackspace({ ...base, key: "a" })).toBe(false);
  });
});

it("distinguishes pre-Bot and stock T3 hosts from supported and unreported migrations", () => {
  const ultra = (databaseMigration?: number) => ({
    databaseMigration,
    capabilities: { threadTags: true },
  });
  expect(needsBotHostUpdate(ultra(135))).toBe(true);
  expect(needsBotHostUpdate(ultra(136))).toBe(false);
  expect(needsBotHostUpdate(ultra(137))).toBe(false);
  expect(needsBotHostUpdate(ultra())).toBe(false);
  expect(needsBotHostUpdate(undefined)).toBe(false);
  expect(needsBotHostUpdate({ databaseMigration: 164, capabilities: {} })).toBe(true);
});

describe("Bot skills, cloudMode, and old-host capability handling", () => {
  const baseUpsert: ScheduledTaskUpsertInput = {
    title: "Scout",
    prompt: "Review releases",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: bot.projectId,
    threadId: null,
    threadMode: "continue",
    workspaceStrategy: { type: "root" },
    modelSelection: bot.modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
  };

  it("keeps pending designs out of the saved avatar until chosen and allows explicit clearing", () => {
    const existing = { ...bot, avatarDescription: "A bear" };
    const fields = botPreset({ kind: "edit", bot: existing });
    expect(fields.avatarDescription).toBe("A bear");
    const save = (avatarDescription: string) =>
      saveBot({ ...fields, avatarDescription }, baseUpsert, () => "unused")?.bot;
    expect(save(" A robot ")).toMatchObject({
      avatarDescription: undefined,
      instructions: baseUpsert.prompt,
    });
    expect(avatarDesignRequest(existing, " A robot ")).toBe("A robot");
    expect(save("A bear")?.avatarDescription).toBe("A bear");
    expect(save("")).toMatchObject({ avatarDescription: "" });
  });

  it("gives a new Bot a run limit that can still be cleared", () => {
    const fields = botPreset({ kind: "new" });
    const limitOf = (limit = fields.limit) =>
      saveBot({ ...fields, limit }, baseUpsert, () => "new-bot")?.bot.limitMinutes;
    expect(limitOf()).toBe(15);
    expect(limitOf("")).toBeNull();
  });

  it("defaults botFeatures to false on older hosts and reads advertised flags", () => {
    const off = { skills: false, cloud: false, fallbackModel: false };
    expect(readBotFeatures(null)).toEqual(off);
    expect(readBotFeatures({ tasks: [] })).toEqual(off);
    expect(readBotFeatures({ tasks: [], botFeatures: { skills: true, cloud: false } })).toEqual({
      ...off,
      skills: true,
    });
    const on = { skills: true, cloud: true, fallbackModel: true };
    expect(readBotFeatures({ tasks: [], botFeatures: on })).toEqual(on);
  });

  it("saves, keeps and clears the fallback model without changing what an older host is sent", () => {
    const fallbackModelSelection = { ...bot.modelSelection, model: "fallback" };
    const withFallback = { ...bot, fallbackModelSelection };
    const save = (
      fields: Parameters<typeof saveBot>[0],
      features = { skills: true, cloud: true, fallbackModel: true },
    ) => saveBot(fields, baseUpsert, () => "new-bot", features)?.bot;

    const fields = botPreset({ kind: "edit", bot: withFallback });
    expect(save(fields)?.fallbackModelSelection).toEqual(fallbackModelSelection);
    expect(save({ ...fields, fallbackModelSelection: null })?.fallbackModelSelection).toBeNull();
    // An editor without the field leaves the saved one alone.
    expect(save({ bot: withFallback })?.fallbackModelSelection).toEqual(fallbackModelSelection);
    expect(
      save(botPreset({ kind: "new" }), { skills: true, cloud: true, fallbackModel: false }),
    ).not.toHaveProperty("fallbackModelSelection");
  });

  it("normalizes skill names by trimming, deduplicating, and dropping invalid entries", () => {
    expect(
      normalizeBotSkills([
        "  file-pr  ",
        "",
        "FILE-PR",
        "bad\u0007name",
        "a".repeat(129),
        "research",
      ]),
    ).toEqual(["file-pr", "research"]);
  });

  it("round-trips skills and cloudMode in botPreset and saveBot while staying clean for old hosts", () => {
    const extended = {
      ...bot,
      skills: ["file-pr", "research"],
      cloudMode: "pinned" as const,
    };
    const preset = botPreset({ kind: "edit", bot: extended });
    expect(preset).not.toHaveProperty("description");
    expect(preset.skills).toEqual(["file-pr", "research"]);
    expect(preset.cloudMode).toBe("pinned");
    expect(readBotSkills(extended)).toEqual(["file-pr", "research"]);
    expect(readBotCloudMode(extended)).toBe("pinned");

    const savedNewHost = saveBot(
      { bot: null, skills: [" file-pr ", "FILE-PR"], cloudMode: "any" },
      baseUpsert,
      () => "bot-uuid",
      { skills: true, cloud: true },
    );
    expect(savedNewHost?.bot).toMatchObject({
      id: "bot-uuid",
      skills: ["file-pr"],
      cloudMode: "any",
    });

    const savedOldHost = saveBot(
      { bot: null, skills: ["file-pr"], cloudMode: undefined },
      baseUpsert,
      () => "bot-old",
      { skills: false, cloud: false },
    );
    expect(savedOldHost?.bot).not.toHaveProperty("skills");
    expect(savedOldHost?.bot).not.toHaveProperty("cloudMode");

    const clearedOnNewHost = saveBot(
      { bot: extended, skills: [], cloudMode: undefined },
      baseUpsert,
      () => "unused",
      { skills: true, cloud: true },
    );
    expect(clearedOnNewHost?.bot).not.toHaveProperty("skills");
    expect(clearedOnNewHost?.bot).not.toHaveProperty("cloudMode");
  });

  it("keeps an untouched MCP tool, normalizes a typed name, and saves an explicit off", () => {
    const exposed = { ...bot, mcpTool: { enabled: true, name: "scout", description: "Scouts" } };
    const save = (fields: Parameters<typeof saveBot>[0]) =>
      saveBot(fields, baseUpsert, () => "unused", { skills: true, cloud: true })?.bot.mcpTool;
    expect(save({ bot: exposed })).toEqual(exposed.mcpTool);
    expect(botPreset({ kind: "edit", bot: exposed })).toMatchObject({
      mcpToolEnabled: true,
      mcpToolName: "scout",
    });
    expect(
      save({
        bot: exposed,
        mcpToolEnabled: true,
        mcpToolName: " Release scout! ",
        mcpToolDescription: "",
      }),
    ).toEqual({ enabled: true, name: "Release_scout" });
    expect(save({ bot: exposed, mcpToolEnabled: false })).toEqual({ enabled: false });
  });

  it("never derives automatic name or description from standing instructions on new Bots", () => {
    const secretInstructions = "Use internal token alpha-99 to audit private repo.";
    const saved = saveBot(
      { bot: null },
      {
        ...baseUpsert,
        title: "   " as ScheduledTaskUpsertInput["title"],
        prompt: secretInstructions,
      },
      () => "bot-neutral",
      { skills: true, cloud: true },
    );
    expect(saved?.bot.name).toBe("Bot");
    expect(saved?.bot.description).toBe("");
    expect(saved?.bot.name).not.toContain("alpha-99");
    expect(saved?.bot.description).not.toContain("alpha-99");
    expect(saved?.bot.instructions).toBe(secretInstructions);
  });

  it("preserves legacy wire description opaquely on existing-Bot edits without exposing it in botPreset", () => {
    const legacyBot: UltraBot = {
      ...bot,
      description: "Legacy old-host description",
    };
    const preset = botPreset({ kind: "edit", bot: legacyBot });
    expect(preset).not.toHaveProperty("description");

    const saved = saveBot(
      { bot: legacyBot, scheduling: "self" },
      {
        ...baseUpsert,
        title: "Scout Updated",
        prompt: "Updated standing instructions",
      },
      () => "unused-id",
      { skills: false, cloud: false },
    );
    expect(saved?.create).toBe(false);
    expect(saved?.bot.name).toBe("Scout Updated");
    expect(saved?.bot.instructions).toBe("Updated standing instructions");
    expect(saved?.bot.description).toBe("Legacy old-host description");
  });
});

describe("Avatar design from the editor", () => {
  it("asks the Bot to design only a new appearance", () => {
    expect(avatarDesignRequest(null, " A worried lighthouse ")).toBe("A worried lighthouse");
    expect(avatarDesignRequest({ avatarDescription: "A moth" }, "A moth")).toBeUndefined();
    expect(avatarDesignRequest({ avatarDescription: "A moth" }, "")).toBeUndefined();
    expect(
      avatarDesignRequest({ avatar: { description: "A moth", still: "s", clips: {} } }, "A moth"),
    ).toBeUndefined();
  });
});

describe("Bot thread titles", () => {
  const ops = { ...bot, id: "ops", name: "Scout · Ops" };

  it("keeps a custom title and resolves only the saved owner in this environment", () => {
    const thread = { title: "Producer", botId: bot.id };
    expect(isBotThread(thread)).toBe(true);
    expect(botThreadDisplay(thread.title, [ops, bot], thread.botId)).toMatchObject({
      bot,
      text: thread.title,
    });
    expect(botThreadDisplay(thread.title, [ops], thread.botId)?.bot).toBeUndefined();
    expect(botThreadDisplay("◇ Scout", [bot], ops.id)?.bot).toBeUndefined();
    expect(isBotThread({ title: thread.title })).toBe(false);
    expect(botThreadDisplay(thread.title, [bot])).toBeUndefined();
  });

  it("keeps the Bot identity when a thread title carries a topic", () => {
    const title = "◇ Scout · Clamp snow depth at zero";
    expect(isBotThread({ title })).toBe(true);
    expect(threadBot(title, [bot, ops])?.id).toBe("same-id");
    expect(threadBot("◇ Scout · Ops · Audit", [bot, ops])?.id).toBe("ops");
    expect(botThreadDisplay(title, [bot])).toMatchObject({
      topic: "Clamp snow depth at zero",
      text: "Clamp snow depth at zero · Scout",
    });
  });

  it("shows older name-only titles as the name and never guesses between duplicate names", () => {
    expect(botThreadDisplay("◇ Scout", [bot])).toMatchObject({ topic: undefined, text: "Scout" });
    expect(threadBot("◇ Scout · Audit", [bot, { ...bot, id: "twin" }])).toBeUndefined();
    expect(botThreadDisplay("Renamed by me", [bot])).toBeUndefined();
  });

  it("titles a thread header with the topic, without the Bot mark or name", () => {
    expect(threadHeaderTitle("◇ Scout · Clamp snow depth at zero")).toBe(
      "Clamp snow depth at zero",
    );
    expect(threadHeaderTitle("◇ Scout · Ops · Audit", [bot, ops])).toBe("Audit");
    expect(threadHeaderTitle("◇ Scout")).toBe("Scout");
    expect(threadHeaderTitle("Renamed by me")).toBe("Renamed by me");
  });
});
