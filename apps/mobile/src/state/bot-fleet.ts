import { createBotFleetAtoms, refreshBotFleetReads } from "@t3tools/client-runtime/bot-fleet";
import { useAtomMount } from "@effect/atom-react";
import {
  botThreadPrefetchKey,
  createBotRunShellsAtom,
  createBotThreadPrefetchAtom,
} from "@t3tools/client-runtime/bot-run-live";
import { createBotConfigurationScopeAtom } from "@t3tools/client-runtime/bot-configuration-scope";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotFleetWindow } from "@t3tools/contracts/botFleet";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { createBotCommandAccessAtom } from "../features/settings/bots/botFleetPresentation";
import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentThreads, environmentThreadShells } from "./threads";

/** Fleet views keyed by `botFleetKey`, shared by the Bots Fleet, Manage and Overview pages. */
export const botFleetAtoms = createBotFleetAtoms(serverEnvironment, environmentThreadShells);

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

const viewerTimeZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
};

/** Re-reads the Fleet on these hosts after a run starts here, instead of waiting a minute. */
export function refreshBotFleet(environmentIds: readonly EnvironmentId[]) {
  refreshBotFleetReads(
    appAtomRegistry,
    serverEnvironment,
    { window: appAtomRegistry.get(botFleetWindowAtom), timeZone: viewerTimeZone() },
    environmentIds,
  );
}

/** Live shells of a Bot's run threads, keyed by `botRunThreadsKey`; see `botRunLiveState`. */
export const botRunShellsAtom = createBotRunShellsAtom(environmentThreadShells);

const botThreadPrefetchAtom = createBotThreadPrefetchAtom(environmentThreads);
const NO_PREFETCH_ATOM = Atom.make(0);

/** Warms a Bot's waiting run and conversation threads while its Overview is open. */
export function useBotThreadPrefetch(refs: readonly ScopedThreadRef[]) {
  useAtomMount(
    refs.length === 0 ? NO_PREFETCH_ATOM : botThreadPrefetchAtom(botThreadPrefetchKey(refs)),
  );
}
