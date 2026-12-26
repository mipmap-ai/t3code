import { useAtomValue } from "@effect/atom-react";
import {
  botMutationDestination,
  type BotMutationDestination,
  type BotMutationProgress,
} from "@t3tools/client-runtime/bot-mutations";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";

import { browserBotMutationStore } from "../../../state/botMutationStore";
import { environmentAtomList, environmentIdsKey } from "../../../state/environmentAtomList";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";

const botMutationPermissionsAtom = environmentAtomList(
  "web-bot-mutation-permissions",
  serverEnvironment.mutateBot.permissionAtom,
);

/**
 * The hosts a reviewed change may write to right now: only those in the current scope, with
 * their live connection, grant and served mutation version. Anything else is held.
 */
export function useBotMutationDestinations(
  environments: readonly { readonly environmentId: EnvironmentId; readonly connected: boolean }[],
  catalogs: ReadonlyMap<EnvironmentId, ScheduledTaskListResult>,
): readonly BotMutationDestination[] {
  const permissions = useAtomValue(
    botMutationPermissionsAtom(environmentIdsKey(environments.map((entry) => entry.environmentId))),
  );
  return environments.map((entry, index) =>
    botMutationDestination({
      environmentId: entry.environmentId,
      connected: entry.connected,
      canMutate: permissions[index] === true,
      catalog: entry.connected ? catalogs.get(entry.environmentId) : undefined,
    }),
  );
}

/**
 * Runs a stored plan once, on an explicit action. Grants are read again at send time, and an RPC
 * failure leaves the step's outcome unknown so the next run resolves it with the same operation.
 */
export function useBotMutationRunner() {
  const mutate = useAtomCommand(serverEnvironment.mutateBot, {
    label: "bot mutation",
    reportFailure: false,
  });
  return (
    planId: string,
    destinations: readonly BotMutationDestination[],
  ): Promise<BotMutationProgress | null> =>
    browserBotMutationStore().run(planId, {
      destinations: destinations.map((destination) => ({
        ...destination,
        canMutate:
          destination.canMutate &&
          readEnvironmentScope(destination.environmentId, AuthOrchestrationOperateScope),
      })),
      send: async (environmentId, input) => {
        const result = await mutate({ environmentId, input });
        if (result._tag === "Success") return result.value;
        throw new Error("Bot change outcome unknown");
      },
    });
}
