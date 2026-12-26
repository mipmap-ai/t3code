import { useAtomValue } from "@effect/atom-react";
import { botMutationDestination } from "@t3tools/client-runtime/bot-mutations";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotMutationInput } from "@t3tools/contracts/botFleet";
import * as Atom from "effect/reactivity/Atom";

import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useBotFleet } from "./useBotFleet";

/** The hosts, among a comma-joined id list, that grant this client `bots.mutate` right now. */
export const botMutateAccessAtom = Atom.family((key: string) =>
  Atom.make(
    (get): ReadonlySet<EnvironmentId> =>
      new Set(
        (key.split(",").filter(Boolean) as EnvironmentId[]).filter((environmentId) =>
          get(serverEnvironment.mutateBot.permissionAtom(environmentId)),
        ),
      ),
  ).pipe(Atom.withLabel(`bot-mutations:access:${key}`)),
);

/** The in-scope hosts as gates see them now: connection, this client's grant, host version. */
export function useBotMutationDestinations() {
  const fleet = useBotFleet();
  const ids = fleet.view.hosts.map((host) => host.environmentId);
  const access = useAtomValue(botMutateAccessAtom(ids.join(",")));
  const destinations = ids.map((environmentId) =>
    botMutationDestination({
      environmentId,
      connected: fleet.hostConnected(environmentId),
      canMutate: access.has(environmentId),
      catalog: fleet.catalogs.get(environmentId),
    }),
  );
  return { fleet, destinations };
}

/** Sends one step through `bots.mutate`; any failure is thrown so the step stays unresolved. */
export function useBotMutationSend() {
  const command = useAtomCommand(serverEnvironment.mutateBot, {
    label: "Bot change",
    reportFailure: false,
  });
  return async (environmentId: EnvironmentId, input: BotMutationInput) => {
    const result = await command({ environmentId, input });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  };
}
