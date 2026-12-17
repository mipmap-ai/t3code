import { EnvironmentId, ProjectId, ProviderInstanceId, type UltraBot } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  needsBotHostUpdate,
  activeBotPicker,
  botAssignment,
  botChoices,
  botSettings,
  matchingBots,
  mobileBotPicker,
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
