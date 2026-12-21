import {
  BotPreferences,
  EMPTY_BOT_PREFERENCES,
  rememberBotHost,
  setBotHostRemembered,
  toggleBotPin,
  type BotPreferences as BotPreferencesValue,
} from "@t3tools/client-runtime/bot-preferences";
import type { BotChoice } from "@t3tools/client-runtime/bot-editor";

import { useLocalStorage } from "../hooks/useLocalStorage";

const BOT_PREFERENCES_KEY = "t3code.botPreferences";

/** This browser's pinned Bots and last chosen hosts, shared by every composer and the Fleet. */
export function useBotPreferences() {
  const [preferences, setPreferences] = useLocalStorage(
    BOT_PREFERENCES_KEY,
    EMPTY_BOT_PREFERENCES,
    BotPreferences,
  );
  const update = (change: (current: BotPreferencesValue) => BotPreferencesValue) =>
    setPreferences(change);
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
