import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";

import type { MessageResolver } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { showAlert } from "../../../ui/uikit.ts";
import type { SettingsTarget } from "../EnvironmentPicker.tsx";

export type BotsNavigation = StackNavigationProp<SettingsRoutes>;

export function openNewBot(navigation: BotsNavigation, environmentId: EnvironmentId): void {
  navigation.push("ScheduledTask", { environmentId, taskId: null, botAction: "new" });
}

/** Creates on the only eligible host directly, or asks which host when there are several. */
export function chooseNewBotHost(
  navigation: BotsNavigation,
  targets: readonly SettingsTarget[],
  resolve: MessageResolver,
): void {
  const [only] = targets;
  if (only === undefined) return;
  if (targets.length === 1) {
    openNewBot(navigation, only.environmentId);
    return;
  }
  void showAlert(resolve(msg("New Bot")), resolve(msg("Choose the environment it runs on.")), [
    { title: resolve(msg("Cancel")), style: "cancel" },
    ...targets.map((target) => ({ title: target.label })),
  ]).then((choice) => {
    const target = choice < 1 ? undefined : targets[choice - 1];
    if (target !== undefined) openNewBot(navigation, target.environmentId);
  });
}
