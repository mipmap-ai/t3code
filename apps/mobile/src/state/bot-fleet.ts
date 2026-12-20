import { createBotFleetAtoms } from "@t3tools/client-runtime/bot-fleet";
import { createBotConfigurationScopeAtom } from "@t3tools/client-runtime/bot-configuration-scope";
import type { BotFleetWindow, EnvironmentId, ScheduledTaskListResult } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { createBotCommandAccessAtom } from "../features/settings/bots/botFleetPresentation";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

/** Fleet views keyed by `botFleetKey`, shared by the Bots Fleet, Manage and Overview pages. */
export const botFleetAtoms = createBotFleetAtoms(serverEnvironment);

/** Link membership on every enabled host, so a filtered Configure cannot strand a hidden member. */
export const botConfigurationScopeAtoms = createBotConfigurationScopeAtom(
  serverEnvironment,
  environmentPresentations.connectionPhaseAtom,
);

/** One window for every Bots page, so Fleet, Manage and Overview always describe the same span. */
export const botFleetWindowAtom = Atom.make<BotFleetWindow>("7d").pipe(
  Atom.keepAlive,
  Atom.withLabel("bot-fleet:window"),
);

/**
 * The live catalogs a Fleet view already subscribes to, keyed by a sorted, comma-joined list of
 * environment ids, for schedules and triggers. It adds no request: each catalog is shared.
 */
export const botFleetCatalogsAtom = Atom.family((key: string) =>
  Atom.make((get) => {
    const catalogs = new Map<EnvironmentId, ScheduledTaskListResult>();
    for (const environmentId of key.split(",").filter(Boolean) as EnvironmentId[]) {
      const value = Option.getOrUndefined(
        AsyncResult.value(get(serverEnvironment.scheduledTasksLive({ environmentId, input: {} }))),
      );
      if (value !== undefined) catalogs.set(environmentId, value);
    }
    return catalogs as ReadonlyMap<EnvironmentId, ScheduledTaskListResult>;
  }).pipe(Atom.withLabel(`bot-fleet:catalogs:${key}`)),
);

/** The hosts, among a comma-joined id list, that let this client send Bot commands right now. */
export const botCommandAccessAtom = createBotCommandAccessAtom(serverEnvironment);
