import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  botFleetKey,
  createBotFleetAtoms,
  refreshBotFleetReads,
  type BotFleetQuery,
  type BotFleetView,
} from "@t3tools/client-runtime/bot-fleet";
import {
  botRunThreadsKey,
  botThreadPrefetchKey,
  createBotRunShellsAtom,
  createBotThreadPrefetchAtom,
  type BotRunShell,
} from "@t3tools/client-runtime/bot-run-live";
import { createBotConfigurationScopeAtom } from "@t3tools/client-runtime/bot-configuration-scope";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";

import { environmentPresentations } from "./presentation";
import { environmentAtomList } from "./environmentAtomList";
import { providersIgnoringCheckedAtAtom, serverEnvironment } from "./server";
import { environmentThreadShells, environmentThreadStateAtom } from "./threads";

const botFleetAtoms = createBotFleetAtoms(serverEnvironment, environmentThreadShells);

/** One catalog and at most one Fleet read per host, shared by the Fleet, Manage and Overview views. */
export function useBotFleet(query: BotFleetQuery): BotFleetView {
  return useAtomValue(botFleetAtoms(botFleetKey(query)));
}

/**
 * Reads the Fleet again on these hosts, for a run that started or finished here: the Fleet read
 * otherwise refreshes only on edits and once a minute, which left the header on Idle.
 */
export function refreshBotFleet(
  query: Pick<BotFleetQuery, "window" | "timeZone">,
  environmentIds: readonly EnvironmentId[],
) {
  refreshBotFleetReads(appAtomRegistry, serverEnvironment, query, environmentIds);
}

const botRunShellsAtom = createBotRunShellsAtom(environmentThreadShells);
const NO_RUN_SHELLS: ReadonlyMap<string, BotRunShell | null> = new Map();
const NO_RUN_SHELLS_ATOM = Atom.make(NO_RUN_SHELLS);

/** Live shells of the threads a Bot's runs went to; see `botRunLiveState`. */
export function useBotRunShells(
  refs: readonly ScopedThreadRef[],
): ReadonlyMap<string, BotRunShell | null> {
  return useAtomValue(
    refs.length === 0 ? NO_RUN_SHELLS_ATOM : botRunShellsAtom(botRunThreadsKey(refs)),
  );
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

const botThreadPrefetchAtom = createBotThreadPrefetchAtom({
  stateAtom: environmentThreadStateAtom,
});
const NO_PREFETCH_ATOM = Atom.make(0);

/** Warms a Bot's waiting run and conversation threads while its Overview is open. */
export function useBotThreadPrefetch(refs: readonly ScopedThreadRef[]) {
  useAtomMount(
    refs.length === 0 ? NO_PREFETCH_ATOM : botThreadPrefetchAtom(botThreadPrefetchKey(refs)),
  );
}
