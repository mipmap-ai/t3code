import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ScheduledTaskUpsertInput,
  type UltraBot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  avatarDesignRequest,
  needsBotHostUpdate,
  activeBotPicker,
  activeSentBotMessage,
  botMessage,
  botChoices,
  botPreset,
  botSettings,
  groupScopedBots,
  matchingBots,
  mobileBotPicker,
  normalizeBotSkills,
  readBotCloudMode,
  readBotFeatures,
  readBotSkills,
  saveBot,
  shouldNavigateAfterBotSend,
} from "./botEditor.ts";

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
  it("resolves project access on the owning machine, never borrows a matching id, and ignores hidden legacy description in picker search", () => {
    expect(choices.map((c) => c.project)).toEqual(["Workshop", undefined]);
    expect(matchingBots(choices, "release")).toEqual([]);
    expect(matchingBots(choices, "scout")).toHaveLength(2);
    expect(matchingBots(choices, "workshop")).toEqual([choices[0]]);
    expect(matchingBots(choices, "second")).toEqual([choices[1]]);
    expect(matchingBots(choices, "sc", true)).toEqual([choices[0]]);
    expect(botSettings(bot)).toContain("reasoning high");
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
  it("groups mirrored and same-name bots across environments while keeping duplicates on one environment distinct", () => {
    const grouped = groupScopedBots(
      [
        {
          environmentId: first,
          environment: "first",
          bot,
          triggers: [],
          timeZone: undefined,
          allowed: true,
        },
        {
          environmentId: second,
          environment: "second",
          bot: { ...bot, id: "other-id", name: "  scout " },
          triggers: [],
          timeZone: undefined,
          allowed: true,
        },
        {
          environmentId: first,
          environment: "first",
          bot: { ...bot, id: "dup-1", name: "Dup" },
          triggers: [],
          timeZone: undefined,
          allowed: true,
        },
        {
          environmentId: first,
          environment: "first",
          bot: { ...bot, id: "dup-2", name: "Dup" },
          triggers: [],
          timeZone: undefined,
          allowed: true,
        },
      ],
      second,
    );
    expect(grouped).toHaveLength(3);
    expect(grouped[0]?.entries.map((entry) => entry.environmentId)).toEqual([first, second]);
    expect(grouped[0]?.representative.environmentId).toBe(second);
    expect(grouped[1]?.entries).toHaveLength(1);
    expect(grouped[2]?.entries).toHaveLength(1);
  });
});

it("distinguishes pre-Bot hosts from supported and unreported migrations", () => {
  expect(needsBotHostUpdate(135)).toBe(true);
  expect(needsBotHostUpdate(136)).toBe(false);
  expect(needsBotHostUpdate(137)).toBe(false);
  expect(needsBotHostUpdate(undefined)).toBe(false);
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

  it("defaults botFeatures to false on older hosts and reads advertised flags", () => {
    expect(readBotFeatures(null)).toEqual({ skills: false, cloud: false });
    expect(readBotFeatures({ tasks: [] })).toEqual({ skills: false, cloud: false });
    expect(readBotFeatures({ tasks: [], botFeatures: { skills: true, cloud: false } })).toEqual({
      skills: true,
      cloud: false,
    });
    expect(readBotFeatures({ tasks: [], botFeatures: { skills: true, cloud: true } })).toEqual({
      skills: true,
      cloud: true,
    });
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
