import type { EnvironmentId } from "@t3tools/contracts";
import type { StackNavigationProp } from "nitro-ui-navigation";

import type { SettingsRoutes } from "../../../routes.ts";
import { createNewBotDraft } from "./botNewState.ts";

export type BotsNavigation = StackNavigationProp<SettingsRoutes>;

/** The single-environment editor, kept for hosts that cannot take reviewed multi-host changes. */
export function openNewBot(navigation: BotsNavigation, environmentId: EnvironmentId): void {
  navigation.push("ScheduledTask", { environmentId, taskId: null, botAction: "new" });
}

/** New Bot across environments; destinations are chosen explicitly in the draft. */
export function openNewBotDraft(navigation: BotsNavigation): void {
  navigation.push("BotNew", { draftKey: createNewBotDraft() });
}
