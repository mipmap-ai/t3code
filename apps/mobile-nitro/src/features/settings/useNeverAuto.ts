import { useAtomValue } from "@effect/atom-react";
import {
  isNeverAuto,
  neverAutoSaveTarget,
  pendingNeverAuto,
  type SentNeverAuto,
} from "@t3tools/client-runtime/never-auto";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom, readPreferences, savePreferences } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScopeDenied } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";

/** One machine's Never auto switch, saved on the machine or, for an older server, on this device. */
export function useNeverAuto(environmentId: EnvironmentId, connected: boolean) {
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWriteSettings = !useEnvironmentScopeDenied(environmentId, AuthSettingsWriteScope);
  const excludedHere = useAtomValue(preferencesAtom, (p) =>
    p.newThreadAutoExcludedEnvironments.includes(environmentId),
  );
  const [sent, setSent] = useState<SentNeverAuto<boolean> | null>(null);
  const saving = pendingNeverAuto(sent, config);
  const target = neverAutoSaveTarget({ config, connected, canWriteSettings, excludedHere });

  const saveHere = (value: boolean) => {
    const others = readPreferences().newThreadAutoExcludedEnvironments.filter(
      (id) => id !== environmentId,
    );
    void savePreferences({
      newThreadAutoExcludedEnvironments: value ? [...others, environmentId] : others,
    });
  };

  const change = async (value: boolean) => {
    if (target === "client") {
      saveHere(value);
      return;
    }
    const over = config?.settings;
    setSent({ choice: value, over, saved: false });
    const result = await runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
      environmentId,
      input: { patch: { neverAuto: value } },
    });
    if (AsyncResult.isSuccess(result)) {
      if (!value && excludedHere) saveHere(false);
      setSent({ choice: value, over, saved: true });
      return;
    }
    setSent(null);
    if (!isAtomCommandInterrupted(result)) {
      alert(m(msg("Could not save settings")), atomCommandFailureMessage(result, m));
    }
  };

  return {
    value: saving ?? isNeverAuto(config, excludedHere),
    disabled: saving !== null || target === "disconnected" || target === "forbidden",
    description:
      target === "client"
        ? m(
            msg(
              "Auto never picks this environment for threads you start on this device. You can still choose it yourself.",
            ),
          )
        : m(
            msg(
              "Auto never picks this environment, on any of your devices. You can still choose it yourself.",
            ),
          ),
    /** Why it can't be changed right now. */
    blockedReason:
      target === "disconnected"
        ? m(msg("Connect this environment to change its settings."))
        : target === "forbidden"
          ? m(msg("This connection can't change this environment's settings."))
          : undefined,
    change,
  };
}
