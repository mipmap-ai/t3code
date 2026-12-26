import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { describe, expect, it } from "vite-plus/test";

import {
  applyBotQuickSettings,
  botQuickSettingsDirtyFields,
  botQuickSettingsDraft,
  botQuickSettingsHasEdits,
  botQuickSettingsKey,
  botQuickSettingsSaveBlock,
  createBotQuickSettingsStore,
} from "./botQuickSettings.ts";

const replay = ProviderInstanceId.make("replay");
const bot = (extra: Partial<UltraBot> = {}): UltraBot => ({
  id: "snow",
  name: "Snow Patrol",
  instructions: "Watch the depth gauge.",
  description: "",
  enabled: true,
  projectId: ProjectId.make("alpine"),
  modelSelection: {
    instanceId: replay,
    model: "sonnet",
    options: [{ id: "effort", value: "high" }],
  },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "continue",
  scheduling: "disabled",
  limitMinutes: 30,
  skills: ["depth"],
  ...extra,
});
const key = botQuickSettingsKey(EnvironmentId.make("studio"), "snow");

describe("bot quick settings", () => {
  it("drafts survive closing the pane and are dropped by Discard", () => {
    const store = createBotQuickSettingsStore();
    let notified = 0;
    store.subscribe(() => notified++);
    store.edit(key, "name", "Storm Patrol");
    store.setScrollY(key, 240);
    // A new pane mounting later (after a fold or resize) reads the same draft and position.
    expect(botQuickSettingsDraft(bot(), store.get(key).edits).name).toBe("Storm Patrol");
    expect(store.get(key).scrollY).toBe(240);
    expect(botQuickSettingsHasEdits(store, key, bot())).toBe(true);

    store.discard(key);
    expect(botQuickSettingsDraft(bot(), store.get(key).edits).name).toBe("Snow Patrol");
    expect(store.get(key).scrollY).toBe(240);
    expect(botQuickSettingsHasEdits(store, key, bot())).toBe(false);
    expect(notified).toBe(2);
  });

  it("counts only edits that differ from the Bot as saved now", () => {
    const edits = {
      name: "Snow Patrol",
      runtimeMode: "full-access" as const,
      modelSelection: {
        instanceId: replay,
        model: "sonnet",
        options: [{ id: "effort", value: "high" }],
      },
    };
    expect(botQuickSettingsDirtyFields(bot(), edits)).toEqual(["runtimeMode"]);
    // Another device saved the same change: nothing is left unsaved here.
    expect(botQuickSettingsDirtyFields(bot({ runtimeMode: "full-access" }), edits)).toEqual([]);
  });

  it("saves only the edited fields and keeps the Bot's other settings", () => {
    const saved = applyBotQuickSettings(bot({ instructions: "Newer instructions" }), {
      name: "  Storm Patrol ",
    });
    expect(saved.name).toBe("Storm Patrol");
    // A field left alone here doesn't overwrite a newer save from elsewhere.
    expect(saved.instructions).toBe("Newer instructions");
    expect(saved.skills).toEqual(["depth"]);
    expect(saved.limitMinutes).toBe(30);
  });

  it("sets, keeps and clears the fallback model", () => {
    const fallback = { instanceId: replay, model: "opus" };
    const saved = bot({ fallbackModelSelection: fallback });
    expect(botQuickSettingsDirtyFields(bot(), { fallbackModelSelection: null })).toEqual([]);
    expect(botQuickSettingsDirtyFields(saved, { fallbackModelSelection: null })).toEqual([
      "fallbackModelSelection",
    ]);
    expect(
      applyBotQuickSettings(bot(), { fallbackModelSelection: fallback }).fallbackModelSelection,
    ).toEqual(fallback);
    expect(applyBotQuickSettings(saved, { name: "Storm" }).fallbackModelSelection).toEqual(
      fallback,
    );
    // Null, not a missing key: the host keeps the saved one when the key is left out.
    expect(
      applyBotQuickSettings(saved, { fallbackModelSelection: null }).fallbackModelSelection,
    ).toBeNull();
  });

  it("blocks a save the host would refuse", () => {
    expect(botQuickSettingsSaveBlock(botQuickSettingsDraft(bot(), { name: "  " }))).toBe(
      "name-required",
    );
    expect(botQuickSettingsSaveBlock(botQuickSettingsDraft(bot(), { instructions: "" }))).toBe(
      "instructions-required",
    );
    expect(botQuickSettingsSaveBlock(botQuickSettingsDraft(bot(), {}))).toBeNull();
  });
});
