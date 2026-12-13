import { createFileRoute } from "@tanstack/react-router";

import { FeatureControlsSettingsPanel } from "../components/settings/FeatureControlsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/features")({
  component: FeatureControlsSettingsPanel,
});
