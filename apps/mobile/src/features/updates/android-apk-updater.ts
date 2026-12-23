import * as Application from "expo-application";
import Constants from "expo-constants";
import { requireOptionalNativeModule } from "expo";
import { getMessages, msg } from "gt-react-native";
import { useSyncExternalStore } from "react";
import { AppState, Platform } from "react-native";

import {
  type AndroidApkReleaseManifest,
  type AndroidApkUpdateDeps,
  type AndroidApkUpdaterNativeModule,
  type AndroidApkUpdateSnapshot,
  allowsAndroidApkUpdater,
  checkForAndroidApkUpdateWith,
  DEFAULT_ANDROID_UPDATE_MANIFEST_URL,
  downloadAndInstallAndroidApkWith,
  getAndroidApkUpdateSnapshot,
  parseInstalledVersionCode,
  subscribeAndroidApkUpdateSnapshot,
} from "./android-apk-updater.logic";

export { formatDownloadProgress } from "./android-apk-updater.logic";

const FOREGROUND_RECHECK_AFTER_MS = 15 * 60 * 1000;
const STARTUP_CHECK_DELAY_MS = 2_000;

export function useAndroidApkUpdateSnapshot(): AndroidApkUpdateSnapshot {
  return useSyncExternalStore(
    subscribeAndroidApkUpdateSnapshot,
    getAndroidApkUpdateSnapshot,
    getAndroidApkUpdateSnapshot,
  );
}

export function isAndroidSelfUpdateSupported(): boolean {
  if (Platform.OS !== "android") return false;
  if (typeof __DEV__ !== "undefined" && __DEV__) return false;
  return getDefaultManifestUrl() !== null && getNativeApkUpdaterModule() !== null;
}

function getDefaultManifestUrl(): string | null {
  const extra = Constants.expoConfig?.extra as
    | { readonly androidSelfUpdate?: { readonly manifestUrl?: unknown } }
    | undefined;
  const configured = extra?.androidSelfUpdate?.manifestUrl;
  if (typeof configured === "string" && configured.trim().startsWith("https://")) {
    return configured.trim();
  }
  return DEFAULT_ANDROID_UPDATE_MANIFEST_URL;
}

function getNativeApkUpdaterModule(): AndroidApkUpdaterNativeModule | null {
  if (!allowsAndroidApkUpdater(Platform.OS, Application.applicationId)) return null;
  return requireOptionalNativeModule<AndroidApkUpdaterNativeModule>("T3ApkUpdater");
}

async function defaultFetchManifest(url: string): Promise<unknown> {
  const separator = url.includes("?") ? "&" : "?";
  const response = await fetch(`${url}${separator}t=${Date.now()}`, {
    headers: { Accept: "application/json", "Cache-Control": "no-cache" },
  });
  if (!response.ok) {
    throw new Error(`Update feed returned HTTP ${response.status}.`);
  }
  return response.json();
}

async function defaultConfirmUpdate(manifest: AndroidApkReleaseManifest): Promise<boolean> {
  const [Dialog, m] = await Promise.all([import("../../components/ui/Dialog"), getMessages()]);
  const versionLine = `${manifest.versionName} (${manifest.versionCode})`;
  const details = manifest.notes ? `${versionLine}\n\n${manifest.notes}` : versionLine;
  return new Promise<boolean>((resolve) => {
    Dialog.alert(
      m(msg("Update ready")),
      details,
      [
        { text: m(msg("Later")), style: "cancel", onPress: () => resolve(false) },
        { text: m(msg("Install Now")), onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

async function defaultConfirmUnknownSources(): Promise<boolean> {
  const [Dialog, m] = await Promise.all([import("../../components/ui/Dialog"), getMessages()]);
  return new Promise<boolean>((resolve) => {
    Dialog.alert(
      m(msg("Open Settings")),
      m(msg("Install Now")),
      [
        { text: m(msg("Cancel")), style: "cancel", onPress: () => resolve(false) },
        { text: m(msg("Open Settings")), onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

function defaultReportError(message: string): void {
  void Promise.all([import("../../components/ui/Dialog"), getMessages()]).then(([Dialog, m]) => {
    Dialog.alert(m(msg("Update failed")), message);
  });
}

const defaultDeps: AndroidApkUpdateDeps = {
  fetchManifest: defaultFetchManifest,
  getInstalledVersionCode: () => parseInstalledVersionCode(Application.nativeBuildVersion),
  getManifestUrl: getDefaultManifestUrl,
  getNativeModule: getNativeApkUpdaterModule,
  confirmUpdate: defaultConfirmUpdate,
  confirmUnknownSources: defaultConfirmUnknownSources,
  reportError: defaultReportError,
};

export function checkForAndroidApkUpdate(
  options: {
    readonly promptIfAvailable?: boolean;
    readonly showErrors?: boolean;
  } = {},
): Promise<AndroidApkReleaseManifest | null> {
  return checkForAndroidApkUpdateWith({ ...options, deps: defaultDeps });
}

export function downloadAndInstallAndroidApk(
  targetManifest?: AndroidApkReleaseManifest,
  options: { readonly showErrors?: boolean } = {},
): Promise<boolean> {
  return downloadAndInstallAndroidApkWith(targetManifest, { ...options, deps: defaultDeps });
}

export function installAndroidApkUpdateChecks(): () => void {
  if (!isAndroidSelfUpdateSupported()) return () => undefined;

  const startupTimer = setTimeout(() => {
    void checkForAndroidApkUpdate({ promptIfAvailable: true, showErrors: false });
  }, STARTUP_CHECK_DELAY_MS);

  let backgroundedAtMs: number | null = null;
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "background") {
      backgroundedAtMs = Date.now();
      return;
    }
    if (state !== "active") return;
    if (backgroundedAtMs !== null && Date.now() - backgroundedAtMs >= FOREGROUND_RECHECK_AFTER_MS) {
      backgroundedAtMs = null;
      void checkForAndroidApkUpdate({ promptIfAvailable: true, showErrors: false });
    } else {
      backgroundedAtMs = null;
    }
  });

  return () => {
    clearTimeout(startupTimer);
    subscription.remove();
  };
}
