import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ScheduledTaskUpsertInput,
  type UltraBot,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  needsBotHostUpdate,
  activeBotPicker,
  botAssignment,
  botChoices,
  botPreset,
  botSettings,
  matchingBots,
  mobileBotPicker,
  normalizeBotSkills,
  readBotCloudMode,
  readBotFeatures,
  readBotSkills,
  saveBot,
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
  it("resolves project access on the owning machine and never borrows a matching id", () => {
    expect(choices.map((c) => c.project)).toEqual(["Workshop", undefined]);
    expect(matchingBots(choices, "release")).toHaveLength(2);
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
  it("keeps a blank assignment empty and identifies the source of an existing conversation", () => {
    expect(botAssignment("")).toBe("");
    expect(botAssignment("Review @file", { id: "t", environmentId: first, title: "Release" })).toBe(
      "Review @file\n\nSource thread: Release (first / t)",
    );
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

  it("never derives automatic name or description from standing instructions when omitted", () => {
    const secretInstructions = "Use internal token alpha-99 to audit private repo.";
    const saved = saveBot(
      { bot: null, description: "   " },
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
});
