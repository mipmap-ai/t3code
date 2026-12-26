import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useDeadlinePassed } from "../../lib/clock";
import { ULTRA_APPLICATION_ID } from "../../lib/mobileBranding";
import { openStorePage, storeReviewPage, storeUpdateAtom } from "../app-store/storeUpdate";
import {
  type AppUpdateCheckState,
  isAppUpdateCheckAvailable,
  registerHiddenUpdateTap,
  runAppUpdateCheck,
} from "../updates/app-updates";
import {
  checkForAndroidApkUpdate,
  downloadAndInstallAndroidApk,
  formatDownloadProgress,
  isAndroidSelfUpdateSupported,
  useAndroidApkUpdateSnapshot,
} from "../updates/android-apk-updater";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsScreen } from "./components/SettingsScreen";

export function SettingsAboutRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();

  return (
    <SettingsScreen title={gt`About`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {Application.applicationId === ULTRA_APPLICATION_ID ? (
          <Text className="px-2 text-base text-foreground">
            {gt`Ultra Code is an unofficial fork of T3 Code. It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc.`}
          </Text>
        ) : null}
        <AppSettingsSection />
      </ScrollView>
    </SettingsScreen>
  );
}

function AppSettingsSection() {
  const gt = useGT();
  const m = useMessages();
  const [checkState, setCheckState] = useState<{
    readonly state: AppUpdateCheckState;
    // "Up to date" is a confirmation that fades back to idle.
    readonly settledUntil: number | null;
  }>({ state: "idle", settledUntil: null });
  const confirmationExpired = useDeadlinePassed(checkState.settledUntil);
  const updateState =
    checkState.state === "current" && confirmationExpired ? "idle" : checkState.state;
  const storeUpdate = useAtomValue(storeUpdateAtom);
  const reviewUrl = storeReviewPage;
  const updateInFlight = useRef(false);
  const hiddenUpdateTapCount = useRef(0);

  const version = Constants.expoConfig?.version ?? "0.0.0";
  // Match app.config.ts's production fallback to avoid mislabeling builds as development.
  const variant = (Constants.expoConfig?.extra?.appVariant as string | undefined) ?? "production";
  const variantLabel = variant === "production" ? "" : capitalize(variant);
  // EAS assigns build numbers remotely; only the installed binary knows its own.
  const build = Application.nativeBuildVersion;
  const versionWithBuild = build ? `${version} (${build})` : version;
  const versionLabel = variantLabel ? `${versionWithBuild} · ${variantLabel}` : versionWithBuild;
  const updateCheckAvailable = isAppUpdateCheckAvailable();
  const busy =
    updateState === "checking" || updateState === "downloading" || updateState === "restarting";

  async function checkForUpdate() {
    // disabled updates next render; the ref blocks same-frame double taps.
    if (updateInFlight.current) return;
    updateInFlight.current = true;
    // Failures arrive through onFailure; the settled result only matters for unlocking.
    await settlePromise(() =>
      runAppUpdateCheck({
        applyMode: "immediate",
        onFailure: (message) => Dialog.alert(gt`Update failed`, message),
        onStateChange: (state) =>
          setCheckState({
            state,
            settledUntil: state === "current" ? Date.now() + 3000 : null,
          }),
      }),
    );
    updateInFlight.current = false;
  }

  function handleVersionPress() {
    if (!updateCheckAvailable || updateInFlight.current) return;
    const tap = registerHiddenUpdateTap(hiddenUpdateTapCount.current);
    hiddenUpdateTapCount.current = tap.nextCount;
    if (tap.shouldCheck) {
      void checkForUpdate();
    }
  }

  const statusLabel =
    updateState === "checking"
      ? gt`Checking…`
      : updateState === "downloading"
        ? gt`Downloading…`
        : updateState === "ready"
          ? gt`Update ready`
          : updateState === "restarting"
            ? gt`Restarting…`
            : updateState === "current" && storeUpdate === null
              ? gt`Up to date`
              : null;

  const versionRow = (
    <View className="flex-row items-center gap-4 p-4">
      <SymbolView
        name="info.circle"
        size={22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <Text className="flex-1 text-lg text-foreground">
        <T>Version</T>
      </Text>
      <View className="items-end">
        <Text className="text-lg text-foreground-muted">{versionLabel}</Text>
        {statusLabel ? (
          <Text className="text-xs text-foreground-muted/70">{statusLabel}</Text>
        ) : null}
      </View>
    </View>
  );

  const apkUpdate = useAndroidApkUpdateSnapshot();
  const androidSelfUpdateSupported = isAndroidSelfUpdateSupported();
  const apkBusy =
    apkUpdate.state === "checking" ||
    apkUpdate.state === "downloading" ||
    apkUpdate.state === "installing";

  function handleAndroidApkUpdatePress() {
    if (apkBusy) return;
    if (apkUpdate.state === "available" && apkUpdate.available) {
      void downloadAndInstallAndroidApk(apkUpdate.available, { showErrors: true });
      return;
    }
    void checkForAndroidApkUpdate({ promptIfAvailable: true, showErrors: true });
  }

  const apkRowLabel =
    apkUpdate.state === "available" && apkUpdate.available
      ? `${gt`Update ready`} · ${apkUpdate.available.versionName}`
      : gt`Update ready`;
  const apkRowStatus =
    apkUpdate.state === "checking"
      ? gt`Checking…`
      : apkUpdate.state === "downloading"
        ? formatDownloadProgress(apkUpdate.progress, m)
        : apkUpdate.state === "installing"
          ? gt`Install Now`
          : apkUpdate.state === "available" && apkUpdate.available
            ? `#${apkUpdate.available.versionCode}`
            : apkUpdate.state === "current"
              ? gt`Up to date`
              : gt`Install Now`;

  return (
    <SettingsSection title={gt({ context: "settings section about this mobile app" })`App`}>
      {storeUpdate === null ? null : (
        <SettingsRow
          icon="arrow.down.circle"
          label={gt`Update available`}
          onPress={openStorePage}
        />
      )}
      {reviewUrl === null ? null : (
        <SettingsRow
          icon="star"
          label={gt`Rate T3 Code`}
          onPress={() => void tryOpenExternalUrl(reviewUrl)}
        />
      )}
      <SettingsRow icon="internaldrive" label={gt`Client Storage`} target="SettingsClientStorage" />
      <SettingsRow icon="stethoscope" label={gt`Diagnostics`} target="SettingsDiagnostics" />
      <SettingsRow
        icon="doc.on.doc"
        label={gt`Open source licenses`}
        target="SettingsOpenSourceLicenses"
      />
      <SettingsRow icon="doc.text" label={gt`Legal`} fullScreenTarget="SettingsLegal" />
      {androidSelfUpdateSupported ? (
        <Pressable
          accessibilityRole="button"
          disabled={apkBusy}
          onPress={handleAndroidApkUpdatePress}
        >
          <View className="flex-row items-center gap-4 p-4">
            <SymbolView
              name="arrow.down.circle"
              size={22}
              tintColorClassName="accent-icon"
              type="monochrome"
              weight="regular"
            />
            <Text className="flex-1 text-lg text-foreground">{apkRowLabel}</Text>
            <Text className="text-sm text-foreground-muted">{apkRowStatus}</Text>
          </View>
        </Pressable>
      ) : null}
      {updateCheckAvailable ? (
        <Pressable
          accessibilityLabel={gt`Version ${{ version: versionLabel }}`}
          accessibilityRole="text"
          disabled={busy}
          onPress={handleVersionPress}
        >
          {versionRow}
        </Pressable>
      ) : (
        versionRow
      )}
    </SettingsSection>
  );
}

function capitalize(value: string): string {
  return value.length > 0 ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}
