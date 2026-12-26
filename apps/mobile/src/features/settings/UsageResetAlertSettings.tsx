import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { usageResetAlertChoices } from "@t3tools/shared/usageResetAlerts";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";

import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { SettingsTarget } from "./settings-environment-filter";
import { useSettingsWriter } from "./useSettingsWriter";

/** Ultra: which hub providers one host watches for limits that refill early, as on desktop. */
export function UsageResetAlertSettings({
  environment,
  canManage,
}: {
  readonly environment: SettingsTarget;
  readonly canManage: boolean;
}) {
  const gt = useGT();
  const writeSettings = useSettingsWriter();
  const [saving, setSaving] = useState(false);
  const { settings, usageLimitSources } = environment.serverConfig;
  const { hasHub, drivers, checks } = usageResetAlertChoices(settings, usageLimitSources);
  const name = (driver: string) => PROVIDER_DISPLAY_NAMES[driver as ProviderDriverKind] ?? driver;
  const change = (driver: string, checked: boolean) => {
    if (saving) return;
    setSaving(true);
    void writeSettings(
      [],
      [
        {
          environmentId: environment.environmentId,
          patch: { usageResetAlerts: { [driver]: checked } },
        },
      ],
    ).finally(() => setSaving(false));
  };
  const footer = !canManage
    ? gt`This session can't choose which providers ${{ environment: environment.label }} watches.`
    : checks === "off"
      ? gt`Checks are off while provider refresh is off in the host's Background activity settings.`
      : checks === "pausesWhenLocked"
        ? gt`The host keeps checking while no app is open, and pauses while it is locked, asleep or limited by Background activity.`
        : gt`The host keeps checking while no app is open, and pauses while it is asleep or limited by Background activity.`;

  return (
    <SettingsSection
      title={gt`Early reset alerts · ${{ environment: environment.label }}`}
      footer={footer}
    >
      {drivers.length === 0 ? (
        <View className="p-4">
          <Text className="text-sm text-foreground-muted">
            {hasHub
              ? gt`Your CLI Proxy hub lists no accounts right now.`
              : gt`Add a CLI Proxy hub to choose providers.`}
          </Text>
        </View>
      ) : (
        drivers.map((driver) => (
          <SettingsSwitchRow
            key={driver}
            label={name(driver)}
            subtitle={gt`Each signed-in account is watched separately.`}
            disabled={!canManage || saving}
            value={settings.usageResetAlerts[driver] === true}
            onValueChange={(checked) => change(driver, checked)}
          />
        ))
      )}
    </SettingsSection>
  );
}
