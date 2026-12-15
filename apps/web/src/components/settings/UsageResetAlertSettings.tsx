import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { Switch } from "../ui/switch";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/** Ultra: which hub providers this environment watches for limits that refill before schedule. */
export function UsageResetAlertSettings({
  environmentId,
  alerts,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly alerts: Readonly<Record<string, boolean>>;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const sources = useAtomValue(serverEnvironment.configValueAtom(environmentId))?.usageLimitSources;
  const drivers = [
    ...new Set([
      ...(sources ?? []).flatMap((source) => source.accounts.map((account) => account.driver)),
      ...Object.keys(alerts).filter((driver) => alerts[driver]),
    ]),
  ].toSorted();
  const name = (driver: string) => PROVIDER_DISPLAY_NAMES[driver as ProviderDriverKind] ?? driver;

  return (
    <SettingsSection
      {...searchableSetting("usage-reset-alerts")}
      description={gt`Alert when a hub account's limit refills before its scheduled reset. The host keeps checking while no app is open, within its background activity settings.`}
    >
      {drivers.length === 0 ? (
        <SettingsRow title={gt`Add a CLI Proxy hub to choose providers.`} />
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
