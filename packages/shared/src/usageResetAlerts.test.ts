import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as Duration from "effect/Duration";
import { describe, expect, it } from "vite-plus/test";

import { usageResetAlertChoices } from "./usageResetAlerts.ts";

const hubId = UsageLimitSourceId.make("hub");
const hub: UsageLimitSourceSnapshot = {
  id: hubId,
  kind: "cliproxy",
  label: "hub",
  checkedAt: "2026-12-15T12:00:00.000Z",
  accounts: [
    {
      id: "codex-auth.json",
      driver: ProviderDriverKind.make("codex"),
      usageLimits: { checkedAt: "2026-12-15T12:00:00.000Z", windows: [] },
    },
  ],
};
const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  usageLimitSources: {
    [hubId]: {
      kind: "cliproxy" as const,
      enabled: true,
      url: "https://hub.example",
      managementKey: "",
    },
  },
};

describe("usageResetAlertChoices", () => {
  it("keeps a switched-off provider listed while its hub is offline", () => {
    const choices = usageResetAlertChoices(
      { ...settings, usageResetAlerts: { claudeAgent: false } },
      [{ ...hub, accounts: [], error: "Hub offline" }],
    );
    expect(choices).toMatchObject({ hasHub: true, drivers: ["claudeAgent"] });
    expect(usageResetAlertChoices(settings, [hub]).drivers).toEqual(["codex"]);
    expect(usageResetAlertChoices(DEFAULT_SERVER_SETTINGS, undefined).hasHub).toBe(false);
  });

  it("says when background activity stops or pauses hub checks", () => {
    expect(usageResetAlertChoices(settings, [hub]).checks).toBe("pausesWhenLocked");
    const off = {
      ...settings,
      backgroundActivity: {
        schemaVersion: 1 as const,
        profile: "custom" as const,
        overrides: { providerHealthRefreshInterval: Duration.zero, pauseWhenHostLocked: false },
      },
    };
    expect(usageResetAlertChoices(off, [hub]).checks).toBe("off");
    const unlocked = {
      ...off,
      backgroundActivity: {
        ...off.backgroundActivity,
        overrides: { pauseWhenHostLocked: false },
      },
    };
    expect(usageResetAlertChoices(unlocked, [hub]).checks).toBe("pausesWhenConstrained");
  });
});
