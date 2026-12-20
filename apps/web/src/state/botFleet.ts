import { useAtomValue } from "@effect/atom-react";
import {
  botFleetKey,
  createBotFleetAtoms,
  type BotFleetQuery,
  type BotFleetView,
} from "@t3tools/client-runtime/bot-fleet";

import { serverEnvironment } from "./server";

const botFleetAtoms = createBotFleetAtoms(serverEnvironment);

/** One catalog and at most one Fleet read per host, shared by the Fleet, Manage and Overview views. */
export function useBotFleet(query: BotFleetQuery): BotFleetView {
  return useAtomValue(botFleetAtoms(botFleetKey(query)));
}
