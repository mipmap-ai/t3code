import { startNeverAutoMigration } from "@t3tools/client-runtime/never-auto";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom } from "./preferences";
import { environmentServerConfigsAtom, serverEnvironment } from "./server";
import { environmentSession } from "./session";

const excludedHereAtom = Atom.make((get): ReadonlyArray<EnvironmentId> => {
  const preferences = get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences)
    ? (preferences.value.newThreadAutoExcludedEnvironments ?? [])
    : [];
}).pipe(Atom.withLabel("mobile:never-auto:excluded-here"));

/** Hands the Never auto choices this phone or tablet kept to itself to their machines. */
export function installNeverAutoMigration(): () => void {
  return startNeverAutoMigration(appAtomRegistry, {
    excludedHereAtom,
    serverConfigsAtom: environmentServerConfigsAtom,
    initialConfigValueAtom: environmentSession.initialConfigValueAtom,
    sessionStateAtom: environmentSession.sessionStateAtom,
    updateSettings: serverEnvironment.updateSettings,
  });
}
