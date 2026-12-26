import { startNeverAutoMigration as startMigration } from "@t3tools/client-runtime/never-auto";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { environmentsExcludedHere } from "../components/chat/newThreadEnvironment.logic";
import {
  getClientSettings,
  isClientSettingsHydrated,
  subscribeClientSettings,
  subscribeClientSettingsHydration,
} from "../hooks/useSettings";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentSession } from "./session";

const excludedHereAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const read = () =>
    isClientSettingsHydrated() ? environmentsExcludedHere(getClientSettings()) : [];
  const refresh = () => get.setSelf(read());
  get.addFinalizer(subscribeClientSettings(refresh));
  get.addFinalizer(subscribeClientSettingsHydration(refresh));
  return read();
}).pipe(Atom.withLabel("web-never-auto-excluded-here"));

/** Hands the Never auto choices this browser or desktop kept to itself to their machines. */
export function startNeverAutoMigration(registry: AtomRegistry.AtomRegistry): () => void {
  return startMigration(registry, {
    excludedHereAtom,
    serverConfigsAtom: environmentServerConfigsAtom,
    initialConfigValueAtom: environmentSession.initialConfigValueAtom,
    sessionStateAtom: environmentSession.sessionStateAtom,
    updateSettings: serverEnvironment.updateSettings,
  });
}
