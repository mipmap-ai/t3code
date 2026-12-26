import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { NewBotHost, NewBotHostContext } from "./botNewBot";

export function newBotDestinations(
  contexts: ReadonlyMap<EnvironmentId, Pick<NewBotHostContext, "unavailable">>,
  selected: readonly NewBotHost[],
) {
  const hosts = new Map(selected.map((host) => [host.environmentId, host]));
  // A narrowed filter must leave a way to deselect a destination that is no longer in view.
  return [...new Set([...contexts.keys(), ...hosts.keys()])].map((environmentId) => {
    const host = hosts.get(environmentId);
    const unavailable = contexts.get(environmentId)?.unavailable;
    return {
      environmentId,
      host,
      unavailable,
      disabled: host?.created === true || (!host && unavailable !== null),
    };
  });
}
