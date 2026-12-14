import { createFileRoute } from "@tanstack/react-router";

import { ServerSettingsPanel } from "../components/settings/serverDashboard/ServerDashboardPanel";

export const Route = createFileRoute("/_chat/settings/server")({
  component: ServerSettingsPanel,
});
