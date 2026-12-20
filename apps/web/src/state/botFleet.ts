import { useAtomValue } from "@effect/atom-react";
import {
  botFleetKey,
  createBotFleetAtoms,
  type BotFleetQuery,
  type BotFleetView,
} from "@t3tools/client-runtime/bot-fleet";
import { createBotConfigurationScopeAtom } from "@t3tools/client-runtime/bot-configuration-scope";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentPresentations } from "./presentation";
import { environmentAtomList } from "./environmentAtomList";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "./server";

const botFleetAtoms = createBotFleetAtoms(serverEnvironment);

/** One catalog and at most one Fleet read per host, shared by the Fleet, Manage and Overview views. */
export function useBotFleet(query: BotFleetQuery): BotFleetView {
  return useAtomValue(botFleetAtoms(botFleetKey(query)));
}

/** Link membership on every enabled host while a multi-host Configure draft is open. */
export const botConfigurationScopeAtom = createBotConfigurationScopeAtom(
  serverEnvironment,
  environmentPresentations.connectionPhaseAtom,
);

/**
 * A host's live providers, ignoring refresh timestamps; undefined until it reports any, so an
 * unloaded catalog is never mistaken for one where no model is available.
 */
const reportedProvidersAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ServerProvider> | undefined =>
    get(serverEnvironment.providersValueAtom(environmentId)) === null
      ? undefined
      : get(providersIgnoringCheckedAtAtom(environmentId)),
  ).pipe(Atom.withLabel(`web-bot-configuration-reported-providers:${environmentId}`)),
);

/** Each installation host's reported providers, for model catalogs. */
export const botConfigurationProvidersAtom = environmentAtomList(
  "web-bot-configuration-providers",
  reportedProvidersAtom,
);
