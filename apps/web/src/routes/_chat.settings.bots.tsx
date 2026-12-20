import { createFileRoute } from "@tanstack/react-router";

import { BotsSettings } from "../components/settings/BotsSettings";
import { validateBotsSettingsSearch } from "../components/settings/botsSettings.logic";

function SettingsBotsRoute() {
  const target = Route.useSearch();
  return (
    <BotsSettings
      environmentId={target.environmentId}
      taskId={target.taskId}
      botId={target.botId}
      view={target.view}
      logicalBotId={target.logicalBotId}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/bots")({
  validateSearch: validateBotsSettingsSearch,
  component: SettingsBotsRoute,
});
