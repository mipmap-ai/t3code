import { useAtomValue } from "@effect/atom-react";
import * as Exit from "effect/Exit";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Linking } from "react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { requestAgentNotificationPermission } from "../agent-awareness/notificationPermissions";
import {
  initialUltraPushPreferences,
  type UltraPushPreferences,
} from "../agent-awareness/ultraPush";
import { ultraPushStatus } from "../agent-awareness/ultraPushRegistration";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsRow } from "./components/SettingsRow";

export function UltraPushSettings() {
  const gt = useGT();
  const saved = useAtomValue(mobilePreferencesAtom);
  const status = useAtomValue(ultraPushStatus);
  const [saving, setSaving] = useState(false);
  const ready = AsyncResult.isSuccess(saved);
  const preferences = (ready && saved.value.ultraPush) || initialUltraPushPreferences;
  const change = async (key: keyof UltraPushPreferences, value: boolean) => {
    if (!ready || saving) return;
    setSaving(true);
    const save = async () => {
      if (key === "enabled" && value) {
        const result = await runtime.runPromiseExit(requestAgentNotificationPermission);
        if (Exit.isFailure(result) || result.value.type !== "granted") {
          Dialog.alert(
            gt`Notifications disabled`,
            gt`Notifications were denied for this app. Open Settings to enable them.`,
            [
              { text: gt`Cancel`, style: "cancel" },
              { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
            ],
          );
          return;
        }
      }
      const result = await runtime.runPromiseExit(
        saveMobilePreferences.run(appAtomRegistry, { ultraPush: { ...preferences, [key]: value } }),
      );
      if (Exit.isFailure(result)) Dialog.alert(gt`Could not save notification settings.`);
    };
    await save()
      .catch(() => Dialog.alert(gt`Could not save notification settings.`))
      .finally(() => setSaving(false));
  };
  const rows = [
    ["approval", gt`Approval requests`],
    ["question", gt`Questions`],
    ["progress", gt`Task progress`],
    ["completion", gt`Completed turns`],
    ["failure", gt`Failed turns`],
    ["usageReset", gt`Early usage limit resets`],
  ] as const;
  const subtitle =
    status === "failed"
      ? gt`Some servers could not update alerts. Check their push configuration and reconnect.`
      : !preferences.enabled
        ? gt`Send alerts from directly paired servers over Tailscale or HTTPS.`
        : status === "blocked"
          ? gt`Enable notification access in system settings.`
          : status === "ready"
            ? gt`Alerts are enabled for connected servers.`
            : status === "syncing"
              ? gt`Updating alerts…`
              : gt`Waiting for a paired server over Tailscale or HTTPS.`;
  return (
    <SettingsScreen title={gt`Notifications`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
      >
        <SettingsSection
          title={gt`Agent activity`}
          footer={gt`Offline servers receive your changes when you reconnect.`}
        >
          <SettingsSwitchRow
            icon="bell.badge"
            label={gt`Device Notifications`}
            disabled={!ready || saving}
            subtitle={subtitle}
            value={preferences.enabled}
            onValueChange={(value) => void change("enabled", value)}
          />
          {status === "blocked" && (
            <SettingsRow
              icon="bell.badge"
              label={gt`Open Settings`}
              onPress={() => void Linking.openSettings()}
            />
          )}
        </SettingsSection>
        {preferences.enabled && (
          <>
            <SettingsSection
              title={gt`Notify me about`}
              footer={gt`Choose which providers each server watches for early usage limit resets in Settings, Providers.`}
            >
              {rows.map(([key, label]) => (
                <SettingsSwitchRow
                  key={key}
                  label={label}
                  disabled={saving}
                  value={preferences[key] ?? false}
                  onValueChange={(value) => void change(key, value)}
                />
              ))}
            </SettingsSection>
            <SettingsSection
              footer={gt`Previews send project names, account names, text, and thumbnails through Cloudflare and Apple or Google. For watched tags, Cloudflare keeps thread titles and tag names until 5 minutes after the last update, and they can be recovered for 30 days. Your device settings control what appears on the lock screen.`}
            >
              <SettingsSwitchRow
                label={gt`Content previews`}
                disabled={saving}
                value={preferences.previews ?? false}
                onValueChange={(value) => void change("previews", value)}
              />
            </SettingsSection>
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
