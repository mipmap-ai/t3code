import { useAtomValue } from "@effect/atom-react";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  AUTO_PROVIDER_INSTANCE_ID,
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  autoBalancedProviders,
  autoPickerProvider,
  requestedAutoLevel,
} from "@t3tools/shared/autoProvider";
import { Atom } from "effect/reactivity";
import { type AppModelOption, getAppModelOptionsForInstance } from "./modelSelection";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "./providerInstances";
import { serverEnvironment } from "./state/server";

const SEPARATOR = "\n";

/**
 * The providers Auto balances on a server: null when the server has no Auto, empty when it has
 * fewer than two to balance. A string, so a usage reading that changes neither re-renders nothing.
 */
const autoBalancesAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get): string | null => {
    const config = environmentId && get(serverEnvironment.configValueAtom(environmentId));
    if (!config || config.environment.capabilities.autoProvider !== true) return null;
    const providers = autoBalancedProviders(config.providers, config.usageLimitSources ?? []);
    return providers.length > 1
      ? providers.map(resolveProviderInstanceDisplayName).join(SEPARATOR)
      : "";
  }).pipe(Atom.withLabel("web-auto-provider-balances")),
);

export const useAutoBalances = (environmentId: EnvironmentId | null) =>
  useAtomValue(autoBalancesAtom(environmentId));

/** The model a thread on Auto runs on now, as the picker shortens it. */
const runningModelName = (
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | null | undefined,
) => {
  if (!selection?.auto) return undefined;
  const model = providers
    .find(({ instanceId }) => instanceId === selection.instanceId)
    ?.models.find(({ slug }) => slug === selection.model);
  return model?.shortName ?? model?.name ?? selection.model;
};

/**
 * Auto for one picker: its entry when the server offers it or `requested` already uses it, and the
 * level `requested` asks for. `balances` is what `useAutoBalances` returned.
 */
export function autoPicker(input: {
  readonly balances: string | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly requested: ModelSelection | null | undefined;
  readonly threadSelection?: ModelSelection | null | undefined;
}) {
  const level = input.balances === null ? null : requestedAutoLevel(input.requested);
  const entry =
    input.balances || level
      ? deriveProviderInstanceEntries([
          autoPickerProvider({
            balances: input.balances ? input.balances.split(SEPARATOR) : [],
            running: runningModelName(input.providers, input.threadSelection),
          }),
        ])[0]
      : undefined;
  return { entry, level };
}

/** The picker's providers and models with Auto first, which is where Favorites lists it. */
export function withAutoEntry<Option>(
  auto: ProviderInstanceEntry | undefined,
  entries: ReadonlyArray<ProviderInstanceEntry>,
  options: ReadonlyMap<ProviderInstanceId, ReadonlyArray<Option | AppModelOption>>,
  settings: UnifiedSettings,
) {
  if (!auto) return { entries, options };
  return {
    entries: [auto, ...entries],
    options: new Map<ProviderInstanceId, ReadonlyArray<Option | AppModelOption>>([
      [AUTO_PROVIDER_INSTANCE_ID, getAppModelOptionsForInstance(settings, auto)],
      ...options,
    ]),
  };
}
