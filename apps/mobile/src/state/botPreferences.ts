import { useAtomValue } from "@effect/atom-react";
import type { BotChoice } from "@t3tools/client-runtime/bot-editor";
import {
  EMPTY_BOT_PREFERENCES,
  rememberBotHost,
  setBotHostRemembered,
  toggleBotPin,
  type BotPreferences,
} from "@t3tools/client-runtime/bot-preferences";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";
import { useAtomCommand } from "./use-atom-command";

/** This device's pinned Bots and last chosen hosts, shared by the composer and the Fleet. */
export function useBotPreferences() {
  const stored = useAtomValue(mobilePreferencesAtom);
  const save = useAtomCommand(saveMobilePreferences);
  const preferences = AsyncResult.isSuccess(stored)
    ? (stored.value.botPreferences ?? EMPTY_BOT_PREFERENCES)
    : EMPTY_BOT_PREFERENCES;
  const update = (change: (current: BotPreferences) => BotPreferences) => {
    // Picking the host that is already remembered writes nothing.
    if (change(preferences) === preferences) return;
    void save({
      transform: (current) => ({
        botPreferences: change(current.botPreferences ?? EMPTY_BOT_PREFERENCES),
      }),
    });
  };
  return {
    preferences,
    togglePin: (logicalBotId: string) => update((current) => toggleBotPin(current, logicalBotId)),
    rememberHost: (choice: Pick<BotChoice, "logicalBotId" | "environmentId">) =>
      update((current) => rememberBotHost(current, choice)),
    setHostRemembered: (
      choice: Pick<BotChoice, "logicalBotId" | "environmentId">,
      remember: boolean,
    ) => update((current) => setBotHostRemembered(current, choice, remember)),
  };
}
