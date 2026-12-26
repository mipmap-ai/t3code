import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { createContext } from "react";

export interface BotSettingsPaneTarget {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
}

/**
 * Opens a Bot's settings beside its chat. Returns false where the window has no room for the pane
 * and nothing is unsaved, so the caller opens the full editor page instead.
 */
export const BotSettingsPaneContext = createContext<
  ((target: BotSettingsPaneTarget) => boolean) | null
>(null);
