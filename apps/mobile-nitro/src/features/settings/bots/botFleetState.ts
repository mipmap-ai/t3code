import { useAtomValue } from "@effect/atom-react";
import { botFleetKey, createBotFleetAtoms } from "@t3tools/client-runtime/bot-fleet";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import type { BotFleetWindow } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";

import { useLocale } from "../../../i18n/messages.ts";
import { environmentPresentations } from "../../../state/environments.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { serverEnvironment } from "../../../state/server.ts";
import { useSettingsScopeFilter } from "../EnvironmentPicker.tsx";
import { buildBotFleetRows, type BotFleetEnvironment } from "./botFleetPresentation.logic.ts";

const botFleetViews = createBotFleetAtoms(serverEnvironment);

/** Shared by Fleet, Manage and Overview so one window drives every chart. */
const botFleetWindowAtom = Atom.make<BotFleetWindow>("7d").pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:bot-fleet-window"),
);

export function useBotFleetWindow(): BotFleetWindow {
  return useAtomValue(botFleetWindowAtom);
}

export function setBotFleetWindow(window: BotFleetWindow): void {
  appAtomRegistry.set(botFleetWindowAtom, window);
}

const viewerTimeZone = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
})();

export interface BotFleetEnvironmentInfo extends BotFleetEnvironment {
  readonly presentation: EnvironmentPresentation;
}

/**
 * Enabled saved environments in the Settings scope, connected or not, so a host that dropped stays
 * visible as a gap instead of vanishing from the Fleet.
 */
export function useBotFleetEnvironments(): readonly BotFleetEnvironmentInfo[] {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const { selectedIds } = useSettingsScopeFilter();
  const locale = useLocale();
  return useMemo(
    () =>
      [...presentations.entries()]
        .filter(
          ([environmentId, presentation]) =>
            presentation.entry.enabled && (selectedIds === null || selectedIds.has(environmentId)),
        )
        .map(([environmentId, presentation]) => ({
          environmentId,
          label: presentation.entry.target.label,
          connected: presentation.connection.phase === "connected",
          presentation,
        }))
        .toSorted((left, right) => left.label.localeCompare(right.label, locale)),
    [presentations, selectedIds, locale],
  );
}

export function useBotFleet() {
  const environments = useBotFleetEnvironments();
  const window = useBotFleetWindow();
  const locale = useLocale();
  const key = botFleetKey({
    environments: environments.map(({ environmentId, connected }) => ({
      environmentId,
      connected,
    })),
    window,
    ...(viewerTimeZone === undefined ? {} : { timeZone: viewerTimeZone }),
  });
  const view = useAtomValue(botFleetViews(key));
  const rows = useMemo(
    () => buildBotFleetRows(view, environments, locale),
    [view, environments, locale],
  );
  return { environments, window, view, rows };
}
