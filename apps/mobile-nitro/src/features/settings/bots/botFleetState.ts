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
import {
  buildBotFleetRows,
  createBotCommandAccessAtom,
  newBotTargets,
  scopeBotFleetEnvironments,
  scopeBotFleetTargets,
  type BotFleetEnvironment,
} from "./botFleetPresentation.logic.ts";

const botFleetViews = createBotFleetAtoms(serverEnvironment);
const botCommandAccess = createBotCommandAccessAtom(serverEnvironment);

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
 * The Fleet for enabled saved environments in the Settings scope, connected or not, so a host that
 * dropped stays visible as a gap instead of vanishing. A chosen project keeps only its hosts and
 * their Bots in that project. `scoped: false` ignores the Settings scope, for edits that must see
 * every linked installation.
 */
export function useBotFleet(options: { readonly scoped?: boolean } = {}) {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const scope = useSettingsScopeFilter();
  const unscoped = options.scoped === false;
  const selectedIds = unscoped ? null : scope.selectedIds;
  const selectedProjectKey = unscoped ? null : scope.selectedProjectKey;
  const { selectedTargets, projectGroups } = scope;
  const window = useBotFleetWindow();
  const locale = useLocale();
  const project =
    selectedProjectKey === null
      ? null
      : projectGroups.find((group) => group.key === selectedProjectKey);
  const environments = useMemo(
    (): readonly BotFleetEnvironmentInfo[] =>
      scopeBotFleetEnvironments(
        [...presentations.entries()]
          .filter(
            ([environmentId, presentation]) =>
              presentation.entry.enabled &&
              (selectedIds === null || selectedIds.has(environmentId)),
          )
          .map(([environmentId, presentation]) => ({
            environmentId,
            label: presentation.entry.target.label,
            connected: presentation.connection.phase === "connected",
            presentation,
          }))
          .toSorted((left, right) => left.label.localeCompare(right.label, locale)),
        project,
      ),
    [presentations, selectedIds, project, locale],
  );
  const hosts = environments.map(({ environmentId, connected, projectIds }) => ({
    environmentId,
    connected,
    ...(projectIds === undefined ? {} : { projectIds }),
  }));
  const key = botFleetKey({
    environments: hosts,
    window,
    ...(viewerTimeZone === undefined ? {} : { timeZone: viewerTimeZone }),
  });
  const view = useAtomValue(botFleetViews(key));
  const rows = useMemo(
    () => buildBotFleetRows(view, environments, locale),
    [view, environments, locale],
  );
  const candidates = scopeBotFleetTargets(selectedTargets, environments);
  const commandable = useAtomValue(
    botCommandAccess(candidates.map((target) => target.environmentId).join(",")),
  );
  const creatable = newBotTargets(candidates, commandable);
  return { environments, window, view, rows, creatable };
}
