import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useRoute } from "nitro-ui-navigation";

import type { SettingsRoutes } from "../../../routes.ts";
import { ScheduledTaskScreen, tasksAtom } from "../ScheduledTasksScreen.tsx";
import { BotEditorScreen } from "./BotEditorScreen.tsx";

/** Tasks, Bots and triggers share one route. A trigger can be opened by its task id alone. */
export function ScheduledTaskRouteScreen() {
  const { environmentId, taskId, botAction } = useRoute().params as SettingsRoutes["ScheduledTask"];
  const task = useAtomValue(tasksAtom(environmentId), (result) =>
    AsyncResult.getOrElse(result, () => null)?.tasks.find((entry) => entry.id === taskId),
  );
  return (task ? task.botId : botAction) ? <BotEditorScreen /> : <ScheduledTaskScreen />;
}
