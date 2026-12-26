import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "vite-plus/test";

import { botChoices, groupBotChoices, mobileBotPicker, type BotChoice } from "./botEditor.ts";
import {
  applyBotPreferences,
  BOT_CHIP_ONE_LINE_MIN_WIDTH,
  botChipLines,
  botChipSummary,
  botInstallations,
  EMPTY_BOT_PREFERENCES,
  isBotHostRemembered,
  MAX_REMEMBERED_BOT_HOSTS,
  pinnedFleetBots,
  preferredBotPicker,
  readBotPreferences,
  rememberBotHost,
  setBotHostRemembered,
  toggleBotPin,
} from "./botPreferences.ts";

const studio = EnvironmentId.make("studio");
const air = EnvironmentId.make("air");
const bot = (id: string, name: string, extra: Partial<UltraBot> = {}): UltraBot => ({
  id,
  name,
  instructions: "Help",
  description: "",
  enabled: true,
  projectId: ProjectId.make("alpine"),
  modelSelection: { instanceId: ProviderInstanceId.make("replay"), model: "claude-sonnet-5-5" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "continue",
  scheduling: "disabled",
  limitMinutes: null,
  ...extra,
});

const environments = [
  { environmentId: studio, label: "Studio Mac" },
  { environmentId: air, label: "MacBook Air" },
];
const projects = (environmentIds: readonly EnvironmentId[]) =>
  environmentIds.map((environmentId) => ({ environmentId, id: "alpine", title: "Alpine" }));
const entry = (environmentId: EnvironmentId, b: UltraBot, logicalBotId = b.id) => ({
  key: JSON.stringify([environmentId, b.id]),
  environmentId,
  bot: b,
  logicalBotId,
});

const snow = bot("snow", "Snow Patrol");
const heron = bot("heron", "Heron");
const choices = botChoices(
  [entry(studio, snow), entry(air, snow), entry(studio, heron)],
  environments,
  projects([studio, air]),
  studio,
);

describe("bot preferences", () => {
  it("pins Bots ahead of the rest without reordering either side", () => {
    const groups = groupBotChoices(choices);
    expect(groups.map((g) => g.logicalBotId)).toEqual(["heron", "snow"]);
    const pinned = toggleBotPin(EMPTY_BOT_PREFERENCES, "snow");
    const ordered = applyBotPreferences(groups, pinned);
    expect(ordered.map((g) => [g.logicalBotId, g.pinned])).toEqual([
      ["snow", true],
      ["heron", false],
    ]);
    expect(applyBotPreferences(groups, toggleBotPin(pinned, "snow"))[0]!.logicalBotId).toBe(
      "heron",
    );
  });

  it("sends a plain pick to the remembered host, and leads matches with it", () => {
    const prefs = rememberBotHost(EMPTY_BOT_PREFERENCES, {
      logicalBotId: "snow",
      environmentId: air,
    });
    const group = applyBotPreferences(groupBotChoices(choices), prefs).find(
      (g) => g.logicalBotId === "snow",
    )!;
    expect(group.primary.environmentId).toBe(air);
    expect(group.installations.map((c) => c.environmentId)).toEqual([air, studio]);

    const picker = preferredBotPicker(mobileBotPicker(choices, null, "snow", null), prefs);
    expect(picker.matches[0]!.environmentId).toBe(air);
  });

  it("never prefers a remembered host that can't take the message", () => {
    const prefs = rememberBotHost(EMPTY_BOT_PREFERENCES, {
      logicalBotId: "snow",
      environmentId: air,
    });
    // The project is gone on the Air, so the Bot can't run there.
    const noProject = botChoices(
      [entry(studio, snow), entry(air, snow)],
      environments,
      projects([studio]),
      studio,
    );
    const paused = botChoices(
      [entry(studio, snow), entry(air, bot("snow", "Snow Patrol", { enabled: false }))],
      environments,
      projects([studio, air]),
      studio,
    );
    // Disconnected hosts list no Bots at all.
    const offline = botChoices([entry(studio, snow)], environments, projects([studio]), studio);
    for (const list of [noProject, paused, offline]) {
      const [group] = applyBotPreferences(groupBotChoices(list), prefs);
      expect(group!.primary.environmentId).toBe(studio);
    }
  });

  it("stops remembering a Bot's host when turned off, until turned back on", () => {
    const onAir = { logicalBotId: "snow", environmentId: air };
    const remembered = toggleBotPin(rememberBotHost(EMPTY_BOT_PREFERENCES, onAir), "snow");
    const off = setBotHostRemembered(remembered, onAir, false);
    expect(isBotHostRemembered(off, "snow")).toBe(false);
    expect(off.hosts.snow).toBeUndefined();
    expect(off.pinned).toEqual(["snow"]);
    // Later picks and saved round trips keep it off, and the default host leads again.
    const picked = rememberBotHost(off, onAir);
    expect(picked).toBe(off);
    expect(readBotPreferences(JSON.parse(JSON.stringify(picked)))).toEqual(off);
    const snowGroup = applyBotPreferences(groupBotChoices(choices), picked).find(
      (g) => g.logicalBotId === "snow",
    )!;
    expect(snowGroup.primary.environmentId).toBe(studio);
    // Other Bots still remember their hosts.
    expect(rememberBotHost(off, { logicalBotId: "heron", environmentId: air }).hosts.heron).toBe(
      air,
    );

    const on = setBotHostRemembered(off, onAir, true);
    expect(isBotHostRemembered(on, "snow")).toBe(true);
    expect(on.hosts.snow).toBe(air);
    expect(on.forgetHosts).toBeUndefined();
  });

  it("keeps the newest remembered hosts when the list is full", () => {
    let prefs = EMPTY_BOT_PREFERENCES;
    for (let i = 0; i <= MAX_REMEMBERED_BOT_HOSTS; i++) {
      prefs = rememberBotHost(prefs, { logicalBotId: `bot-${i}`, environmentId: studio });
    }
    expect(Object.keys(prefs.hosts)).toHaveLength(MAX_REMEMBERED_BOT_HOSTS);
    expect(prefs.hosts["bot-0"]).toBeUndefined();
    expect(prefs.hosts[`bot-${MAX_REMEMBERED_BOT_HOSTS}`]).toBe(studio);
  });

  it("reads what it can from damaged saved values", () => {
    expect(readBotPreferences(undefined)).toEqual(EMPTY_BOT_PREFERENCES);
    expect(readBotPreferences({ pinned: ["snow", 4], hosts: { snow: "air", bad: 1 } })).toEqual({
      pinned: ["snow"],
      hosts: { snow: "air" },
    });
  });

  it("lists only the selected Bot's installations, one per host", () => {
    const selected = choices.find((c) => c.bot.id === "heron")!;
    expect(botInstallations(choices, selected).map((c: BotChoice) => c.key)).toEqual([
      selected.key,
    ]);
    expect(botInstallations(choices, choices[0]).map((c) => c.environmentId)).toEqual([
      studio,
      air,
    ]);
    expect(botInstallations(choices, null)).toEqual([]);
  });

  it("summarizes host, model and permissions in plain words", () => {
    expect(botChipSummary(choices[0]!)).toEqual({
      host: "Studio Mac",
      model: expect.stringMatching(/Sonnet/),
      permissions: "Asks before acting",
    });
  });

  it("lists the Fleet's pinned Bots newest pin first, skipping missing and already shown ones", () => {
    const fleet = [{ logicalBotId: "a" }, { logicalBotId: "b" }, { logicalBotId: "c" }];
    let preferences = toggleBotPin(EMPTY_BOT_PREFERENCES, "a");
    preferences = toggleBotPin(preferences, "gone");
    preferences = toggleBotPin(preferences, "c");
    expect(pinnedFleetBots(fleet, preferences).map((bot) => bot.logicalBotId)).toEqual(["c", "a"]);
    expect(pinnedFleetBots(fleet, preferences, new Set(["c"]))).toEqual([{ logicalBotId: "a" }]);
    expect(pinnedFleetBots(fleet, toggleBotPin(preferences, "c"))).toEqual([{ logicalBotId: "a" }]);
  });

  it("keeps Bot, host and permissions whole on a phone and uses one line when wide", () => {
    const parts = {
      name: "Snow Patrol",
      host: "Studio Mac",
      model: "Sonnet 5.5",
      permissions: "Asks before acting",
      status: "Paused",
    };
    expect(botChipLines(parts, 412)).toEqual([
      "Snow Patrol · Studio Mac",
      "Sonnet 5.5 · Asks before acting · Paused",
    ]);
    expect(botChipLines({ ...parts, status: undefined }, BOT_CHIP_ONE_LINE_MIN_WIDTH)).toEqual([
      "Snow Patrol · Studio Mac · Sonnet 5.5 · Asks before acting",
    ]);
  });
});
