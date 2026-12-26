import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { applyServerSettingsPatch } from "./serverSettings.ts";

const encodeSettings = Schema.encodeSync(ServerSettings);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);

describe("thread tag colors in server settings", () => {
  it("synchronizes per-tag watches without clearing another client’s selection", () => {
    const first = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      watchedThreadTags: { release: true },
    });
    const second = applyServerSettingsPatch(first, { watchedThreadTags: { mobile: true } });
    const final = applyServerSettingsPatch(second, { watchedThreadTags: { release: false } });
    expect(decodeSettings(encodeSettings(final)).watchedThreadTags).toEqual({
      release: false,
      mobile: true,
    });
  });
  it("merges each client's colors by tag, so two clients of one server read the same registry", () => {
    const afterFirstClient = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      threadTagColors: { release: "pink", ui: "blue" },
    });
    const afterSecondClient = applyServerSettingsPatch(afterFirstClient, {
      threadTagColors: { ui: "mint", perf: "yellow" },
    });
    // What the server saves and streams to every client of this environment.
    const firstClientView = decodeSettings(encodeSettings(afterSecondClient));
    const secondClientView = decodeSettings(encodeSettings(afterSecondClient));

    expect([firstClientView.threadTagColors, secondClientView.threadTagColors]).toEqual([
      { release: "pink", ui: "mint", perf: "yellow" },
      { release: "pink", ui: "mint", perf: "yellow" },
    ]);
  });
});
