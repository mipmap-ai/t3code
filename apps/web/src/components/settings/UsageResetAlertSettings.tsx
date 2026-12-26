import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { usageResetAlertChoices } from "@t3tools/shared/usageResetAlerts";
import { useGT } from "gt-react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { Switch } from "../ui/switch";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Ultra: which hub providers this environment watches for limits that refill before schedule. */
export function UsageResetAlertSettings({
  environmentId,
  settings,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const sources = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.usageLimitSources;
  const alerts = settings.usageResetAlerts;
  const { hasHub, drivers, checks } = usageResetAlertChoices(settings, sources);
  const name = (driver: string) => PROVIDER_DISPLAY_NAMES[driver as ProviderDriverKind] ?? driver;

  return (
    <SettingsSection
      {...searchableSetting("usage-reset-alerts")}
      description={
        checks === "off"
          ? gt`Alert when a hub account's limit refills before its scheduled reset. Checks are off while provider refresh is off in Background activity.`
          : checks === "pausesWhenLocked"
            ? gt`Alert when a hub account's limit refills before its scheduled reset. The host keeps checking while no app is open, and pauses while it is locked, asleep or limited by Background activity.`
            : gt`Alert when a hub account's limit refills before its scheduled reset. The host keeps checking while no app is open, and pauses while it is asleep or limited by Background activity.`
      }
    >
      {drivers.length === 0 ? (
        <SettingsRow
          title={
            hasHub
              ? gt`Your CLI Proxy hub lists no accounts right now.`
              : gt`Add a CLI Proxy hub to choose providers.`
          }
        />
      ) : (
        drivers.map((driver) => (
          <SettingsRow
            key={driver}
            title={name(driver)}
            description={gt`Each signed-in account is watched separately.`}
            control={
              <Switch
                aria-label={gt`Early reset alerts for ${{ provider: name(driver) }}`}
                checked={alerts[driver] === true}
                disabled={readOnly}
                onCheckedChange={(checked) =>
                  updateSettings({ usageResetAlerts: { [driver]: checked } })
                }
              />
            }
          />
        ))
      )}
    </SettingsSection>
  );
}
