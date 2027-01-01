import type { ModelSelection, ServerConfig, ServerProvider } from "@t3tools/contracts";
import {
  autoBalancedProviders,
  autoLevelOf,
  autoModelSelection,
  autoPickerProvider,
  isAutoSelection,
  requestedAutoLevel,
} from "@t3tools/shared/autoProvider";

import { resolveModelShortName } from "./providerClients.ts";
import { resolveProviderInstanceDisplayName } from "./state/providerInstanceDisplay.ts";

interface ConfigsWithAuto {
  readonly balances: ReadonlyArray<string>;
  readonly byRunningModel: Map<string | undefined, ServerConfig>;
}

// A config is replaced, never changed, when the server pushes one.
const configsWithAuto = new WeakMap<ServerConfig, ConfigsWithAuto>();

/** The model a thread on Auto runs on now. */
function runningModelName(config: ServerConfig, selection: ModelSelection | null | undefined) {
  if (!selection?.auto || isAutoSelection(selection)) return undefined;
  const provider = config.providers.find(({ instanceId }) => instanceId === selection.instanceId);
  const model = provider?.models.find(({ slug }) => slug === selection.model);
  return (
    (model && resolveModelShortName(model, provider?.driver)) ?? model?.name ?? selection.model
  );
}

/**
 * The config for a picker that offers Auto, with Auto as its first provider when the server has two
 * subscriptions to balance or `selection` already uses it. Equal input gives the same object.
 */
export function serverConfigWithAuto<Config extends ServerConfig | null | undefined>(
  config: Config,
  selection: ModelSelection | null | undefined,
): Config | ServerConfig {
  if (!config || config.environment.capabilities.autoProvider !== true) return config;
  let cached = configsWithAuto.get(config);
  if (!cached) {
    const providers = autoBalancedProviders(config.providers, config.usageLimitSources ?? []);
    cached = {
      balances: providers.length > 1 ? providers.map(resolveProviderInstanceDisplayName) : [],
      byRunningModel: new Map(),
    };
    configsWithAuto.set(config, cached);
  }
  const { balances, byRunningModel } = cached;
  if (balances.length === 0 && requestedAutoLevel(selection) === null) return config;
  const running = runningModelName(config, selection);
  let resolved = byRunningModel.get(running);
  if (!resolved) {
    const auto = autoPickerProvider({ balances, running });
    resolved = { ...config, providers: [auto, ...config.providers] };
    byRunningModel.set(running, resolved);
  }
  return resolved;
}

/** What a picker shows as chosen: Auto and its level for a thread whose model Auto chose. */
export function requestedModelSelection(
  config: ServerConfig | null | undefined,
  selection: ModelSelection,
): ModelSelection {
  const level =
    config?.environment.capabilities.autoProvider === true ? requestedAutoLevel(selection) : null;
  return level ? autoModelSelection(level) : selection;
}

/** `selection`, unless it is Auto and `config` does not list Auto. */
export const offeredModelSelection = (
  config: ServerConfig | null | undefined,
  selection: ModelSelection | null,
): ModelSelection | null =>
  isAutoSelection(selection) && !config?.providers.some(isAutoSelection) ? null : selection;

/** A picked row as it is saved. Auto keeps the level it had, or the one nearest to `previous`. */
export const pickedModelSelection = (
  picked: ModelSelection,
  previous: ModelSelection | null | undefined,
): ModelSelection =>
  isAutoSelection(picked)
    ? autoModelSelection(autoLevelOf(picked) ?? autoLevelOf(previous) ?? "medium")
    : picked;

/**
 * A choice saved for later threads: a default or a scheduled task. Auto remembers the model it
 * replaced, so usage reports can compare the two.
 */
export function savedModelSelection(
  picked: ModelSelection,
  previous: ModelSelection | null | undefined,
  providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">>,
): ModelSelection {
  if (!isAutoSelection(picked)) return picked;
  // Changing the effort of a saved Auto leaves its old level beside the new option.
  const level = autoLevelOf({ options: picked.options ?? [] }) ?? autoLevelOf(previous) ?? "medium";
  if (requestedAutoLevel(previous)) return autoModelSelection(level, previous?.auto?.without);
  const driver = providers.find(({ instanceId }) => instanceId === previous?.instanceId)?.driver;
  return autoModelSelection(
    level,
    driver && previous ? { driver, model: previous.model } : undefined,
  );
}
