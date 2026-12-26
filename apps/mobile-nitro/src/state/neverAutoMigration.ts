import { startNeverAutoMigration } from "@t3tools/client-runtime/never-auto";
import * as Atom from "effect/reactivity/Atom";

import { preferencesAtom } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentSession, serverEnvironment } from "./server.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";

const excludedHereAtom = Atom.map(
  preferencesAtom,
  (preferences) => preferences.newThreadAutoExcludedEnvironments,
).pipe(Atom.withLabel("nitro:never-auto:excluded-here"));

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
