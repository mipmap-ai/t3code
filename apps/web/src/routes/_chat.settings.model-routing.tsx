import { createFileRoute } from "@tanstack/react-router";

import {
  ModelRoutingSettingsPanel,
  type ModelRoutingTabId,
} from "../components/settings/modelRouting/ModelRoutingSettingsPanel";

function parseTab(value: unknown): ModelRoutingTabId | undefined {
  switch (value) {
    case "rankings":
    case "benchmarks":
    case "evals":
    case "setup":
      return value;
    default:
      return undefined;
  }
}

function SettingsModelRoutingRoute() {
  const { tab } = Route.useSearch();
  return <ModelRoutingSettingsPanel initialTab={tab} />;
}

export const Route = createFileRoute("/_chat/settings/model-routing")({
  validateSearch: (raw: Record<string, unknown>): { readonly tab?: ModelRoutingTabId } => {
    const tab = parseTab(raw.tab);
    return tab === undefined ? {} : { tab };
  },
  component: SettingsModelRoutingRoute,
});
