import type { ModelSelection, ProjectId, ServerProvider } from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  autoLevelOf,
  autoModelSelection,
  isAutoSelection,
  requestedAutoLevel,
} from "@t3tools/shared/autoProvider";
import { mSource, msg } from "gt-react";

import { resolveEffectiveDefaultModelSelection } from "../../modelSelection";
import {
  resolveDefaultProviderModelSelection,
  resolveProjectDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import type { MessageResolver } from "../../i18n/messages";

export interface DefaultModelSettingsPresentation {
  readonly selection: ModelSelection | null;
  /** Set when the saved model's provider cannot run; effort stays hidden until it can. */
  readonly providerNote: string | null;
}

export function resolveDefaultModelSettingsPresentation(
  input: {
    readonly entries: ReadonlyArray<ProviderInstanceEntry>;
    readonly providers: ReadonlyArray<ServerProvider>;
    readonly settings: UnifiedSettings;
    readonly projectId: ProjectId | null;
    readonly supportsAuto: boolean;
  },
  resolve: MessageResolver = mSource,
): DefaultModelSettingsPresentation {
  const saved = input.settings.defaultModelSelection;
  if (saved === null) {
    const automatic = resolveProjectDefaultProviderModelSelection(
      input.providers,
      input.settings,
      input.projectId,
    );
    return {
      selection: automatic
        ? resolveEffectiveDefaultModelSelection(input.settings, input.providers, automatic)
        : null,
      providerNote: null,
    };
  }

  if (input.supportsAuto && isAutoSelection(saved)) return { selection: saved, providerNote: null };

  const savedEntry = input.entries.find((entry) => entry.instanceId === saved.instanceId);
  const resolved = resolveDefaultProviderModelSelection(input.providers, saved);
  // Settings can turn a provider off before the server snapshot catches up, so check both.
  if (
    !savedEntry?.enabled ||
    !savedEntry.isAvailable ||
    resolved?.instanceId !== saved.instanceId
  ) {
    return { selection: saved, providerNote: providerNote(savedEntry, resolve) };
  }
  return {
    selection: resolveEffectiveDefaultModelSelection(input.settings, input.providers, resolved),
    providerNote: null,
  };
}

function providerNote(entry: ProviderInstanceEntry | undefined, resolve: MessageResolver): string {
  if (!entry) return resolve(msg("This provider is not available on this environment."));
  if (!entry.enabled) return resolve(msg`${{ provider: entry.displayName }} is turned off.`);
  return resolve(msg`${{ provider: entry.displayName }} is unavailable.`);
}

/** Auto as the default remembers the model it replaced, so usage reports can compare the two. */
export function autoDefaultModelSelection(
  picked: ModelSelection,
  previous: ModelSelection | null,
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ModelSelection {
  const level = autoLevelOf(picked) ?? autoLevelOf(previous) ?? "medium";
  if (requestedAutoLevel(previous)) return autoModelSelection(level, previous?.auto?.without);
  const driver = entries.find((entry) => entry.instanceId === previous?.instanceId)?.driverKind;
  return autoModelSelection(
    level,
    driver && previous ? { driver, model: previous.model } : undefined,
  );
}
