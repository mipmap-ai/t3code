import { createFileRoute } from "@tanstack/react-router";

import { BotsSettings } from "../components/settings/BotsSettings";
import { validateScheduledTasksSearch } from "../components/settings/scheduledTasksSettings.logic";

function SettingsBotsRoute() {
  const target = Route.useSearch();
  return <BotsSettings {...target} />;
}

export const Route = createFileRoute("/_chat/settings/bots")({
  validateSearch: validateScheduledTasksSearch,
  component: SettingsBotsRoute,
});
