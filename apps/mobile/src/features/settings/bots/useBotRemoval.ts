import {
  planBotMutation,
  startBotMutationProgress,
  type BotMutationDestination,
} from "@t3tools/client-runtime/bot-mutations";
import { ScheduledTaskId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOT_MUTATION_VERSION } from "@t3tools/contracts/botFleet";
import type { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";

import { uuidv4 } from "../../../lib/uuid";
import { runBotMutation, startBotMutation } from "./botMutationRuns";
import { useBotMutationDestinations, useBotMutationSend } from "./botMutationSession";

export interface BotRemovalTarget {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  readonly expectedRevision: number;
}

/**
 * The revision a reviewed removal would expect on this installation, or null when the host cannot
 * take one now (offline, no grant, older server or no identity).
 */
export function botRemovalRevision(
  destination: BotMutationDestination | undefined,
  catalog: ScheduledTaskListResult | undefined,
  botId: string,
): number | null {
  if (
    destination === undefined ||
    !destination.connected ||
    !destination.canMutate ||
    (destination.mutationVersion ?? 0) < BOT_MUTATION_VERSION
  )
    return null;
  return catalog?.botIdentities?.find((identity) => identity.botId === botId)?.revision ?? null;
}

/** Removes exact installations through `bots.mutate`, with saved progress and retries. */
export function useBotRemoval() {
  const navigation =
    useNavigation<NativeStackNavigationProp<{ SettingsBotMutation: { planId: string } }>>();
  const { fleet, destinations } = useBotMutationDestinations();
  const send = useBotMutationSend();
  const byId = new Map(destinations.map((destination) => [destination.environmentId, destination]));
  return {
    legacy(environmentId: EnvironmentId) {
      return byId.get(environmentId)?.legacy === true;
    },
    target(environmentId: EnvironmentId, botId: string): BotRemovalTarget | null {
      const expectedRevision = botRemovalRevision(
        byId.get(environmentId),
        fleet.catalogs.get(environmentId),
        botId,
      );
      return expectedRevision === null ? null : { environmentId, botId, expectedRevision };
    },
    /** Call only after the user confirmed exactly these installations. */
    start(logicalBotId: string, targets: readonly BotRemovalTarget[]) {
      const planned = planBotMutation(
        {
          planId: uuidv4(),
          logicalBotId,
          hosts: targets.map((target) => ({ kind: "remove" as const, ...target })),
        },
        { newOperationId: uuidv4, newTriggerId: () => ScheduledTaskId.make(uuidv4()) },
      );
      if (!planned.ok) return false;
      const { planId } = planned.plan;
      startBotMutation(startBotMutationProgress(planned.plan), planned.credentials);
      void runBotMutation(planId, destinations, send);
      navigation.navigate("SettingsBotMutation", { planId });
      return true;
    },
  };
}
