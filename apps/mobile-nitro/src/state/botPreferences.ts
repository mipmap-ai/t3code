import { useAtomValue } from "@effect/atom-react";
import type { BotChoice } from "@t3tools/client-runtime/bot-editor";
import {
  rememberBotHost,
  setBotHostRemembered,
  toggleBotPin,
  type BotPreferences,
} from "@t3tools/client-runtime/bot-preferences";

import { preferencesAtom, readPreferences, savePreferences } from "./preferences.ts";

/** This phone's pinned Bots and last chosen hosts, shared by the composer and the Fleet. */
export function useBotPreferences() {
  const { botPreferences } = useAtomValue(preferencesAtom);
  const update = (change: (current: BotPreferences) => BotPreferences) => {
    const current = readPreferences().botPreferences;
    const next = change(current);
    // Picking the host that is already remembered writes nothing.
    if (next !== current) void savePreferences({ botPreferences: next });
  };
  return {
    preferences: botPreferences,
    togglePin: (logicalBotId: string) => update((current) => toggleBotPin(current, logicalBotId)),
    rememberHost: (choice: Pick<BotChoice, "logicalBotId" | "environmentId">) =>
      update((current) => rememberBotHost(current, choice)),
    setHostRemembered: (
      choice: Pick<BotChoice, "logicalBotId" | "environmentId">,
      remember: boolean,
    ) => update((current) => setBotHostRemembered(current, choice, remember)),
  };
}
