import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Duration from "effect/Duration";

import { resolveServerBackgroundActivitySettings } from "./backgroundActivitySettings.ts";

/** How a host checks its hubs for early resets while no app is open. */
export type UsageResetCheckMode = "off" | "pausesWhenLocked" | "pausesWhenConstrained";

/**
 * Ultra: what the early reset alert settings offer for one host. A provider once chosen stays
 * listed while its hub is offline, so its switch never disappears under the user.
 */
export function usageResetAlertChoices(
  settings: ServerSettings,
  sources: ReadonlyArray<UsageLimitSourceSnapshot> | undefined,
): {
  readonly hasHub: boolean;
  readonly drivers: ReadonlyArray<string>;
  readonly checks: UsageResetCheckMode;
} {
  const background = resolveServerBackgroundActivitySettings(settings);
  return {
    hasHub: Object.values(settings.usageLimitSources).some(
      (source) => source.enabled && source.kind === "cliproxy",
    ),
    drivers: [
      ...new Set([
        ...(sources ?? []).flatMap((source) => source.accounts.map((account) => account.driver)),
        ...Object.keys(settings.usageResetAlerts),
      ]),
    ].sort(),
    checks: !Duration.isPositive(background.providerHealthRefreshInterval)
      ? "off"
      : background.pauseWhenHostLocked
        ? "pausesWhenLocked"
        : "pausesWhenConstrained",
  };
}
