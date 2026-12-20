import { useAtomValue } from "@effect/atom-react";
import {
  botFleetKey,
  createBotFleetAtoms,
  type BotFleetQuery,
  type BotFleetView,
} from "@t3tools/client-runtime/bot-fleet";
import { createBotConfigurationScopeAtom } from "@t3tools/client-runtime/bot-configuration-scope";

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

/** Each installation host's live providers, for model catalogs; ignores refresh timestamps. */
export const botConfigurationProvidersAtom = environmentAtomList(
  "web-bot-configuration-providers",
  providersIgnoringCheckedAtAtom,
);
