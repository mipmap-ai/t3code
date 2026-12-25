import { useAtomValue } from "@effect/atom-react";
import { isNeverAuto, neverAutoSaveTarget } from "@t3tools/client-runtime/never-auto";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

/** One machine's Never auto switch, saved on the machine or, for an older server, on this device. */
export function useNeverAuto(environmentId: EnvironmentId, connected: boolean) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, "never auto update");
  const [saving, setSaving] = useState<boolean | null>(null);

  const excludedHere =
    AsyncResult.isSuccess(preferences) &&
    preferences.value.newThreadAutoExcludedEnvironments?.includes(environmentId) === true;
  const target = neverAutoSaveTarget({ config, connected, canWriteSettings, excludedHere });

  const saveHere = (value: boolean) =>
    void savePreferences({
      transform: ({ newThreadAutoExcludedEnvironments: excluded = [] }) => {
        const others = excluded.filter((id) => id !== environmentId);
        return { newThreadAutoExcludedEnvironments: value ? [...others, environmentId] : others };
      },
    });

  const change = async (value: boolean) => {
    if (target === "client") {
      saveHere(value);
      return;
    }
    setSaving(value);
    const result = await updateSettings({ environmentId, input: { patch: { neverAuto: value } } });
    setSaving(null);
    if (AsyncResult.isSuccess(result)) {
      if (!value && excludedHere) saveHere(false);
    } else if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(gt`Could not save settings`, atomCommandFailureMessage(result, m));
    }
  };

  return {
    value: saving ?? isNeverAuto(config, excludedHere),
    disabled: saving !== null || target === "disconnected" || target === "forbidden",
    subtitle:
      target === "client"
        ? gt`Auto never picks this environment for threads you start on this device. You can still choose it yourself.`
        : gt`Auto never picks this environment, on any of your devices. You can still choose it yourself.`,
    /** Why it can't be changed right now. */
    blockedReason:
      target === "disconnected"
        ? gt`Connect this environment to change its settings.`
        : target === "forbidden"
          ? gt`This connection can't change this environment's settings.`
          : undefined,
    change,
  };
}
