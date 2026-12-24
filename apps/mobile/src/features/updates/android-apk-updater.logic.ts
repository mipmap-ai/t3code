import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { ULTRA_APPLICATION_ID } from "../../lib/mobileBranding";

export function allowsAndroidApkUpdater(platform: string, applicationId: string | null): boolean {
  return platform === "android" && applicationId !== ULTRA_APPLICATION_ID;
}

export const DEFAULT_ANDROID_UPDATE_MANIFEST_URL =
  "https://github.com/BrettHamlin/t3-patcher/releases/download/android-latest/android-release.json";

export interface AndroidApkReleaseManifest {
  readonly versionCode: number;
  readonly versionName: string;
  readonly apkUrl: string;
  readonly sha256?: string;
  readonly notes?: string;
  readonly publishedAt?: string;
}

export type AndroidApkUpdateState =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "installing"
  | "current";

export interface AndroidApkUpdateSnapshot {
  readonly state: AndroidApkUpdateState;
  readonly available: AndroidApkReleaseManifest | null;
  readonly progress: number | null;
  readonly error: string | null;
}

export interface AndroidApkUpdaterNativeModule {
  canRequestPackageInstalls(): boolean;
  openUnknownSourcesSettings(): boolean;
  downloadApk(url: string, expectedSha256: string | null): Promise<string>;
  installApk(filePath: string): boolean;
  addListener?: (
    eventName: "onDownloadProgress",
    listener: (event: {
      readonly downloadedBytes: number;
      readonly totalBytes: number;
      readonly progress: number;
    }) => void,
  ) => { remove(): void };
}

export interface AndroidApkUpdateDeps {
  readonly fetchManifest: (url: string) => Promise<unknown>;
  readonly getInstalledVersionCode: () => number;
  readonly getManifestUrl: () => string | null;
  readonly getNativeModule: () => AndroidApkUpdaterNativeModule | null;
  readonly confirmUpdate: (manifest: AndroidApkReleaseManifest) => Promise<boolean>;
  readonly confirmUnknownSources: () => Promise<boolean>;
  readonly reportError: (message: string) => void;
}

let snapshot: AndroidApkUpdateSnapshot = {
  state: "idle",
  available: null,
  progress: null,
  error: null,
};
const listeners = new Set<() => void>();
const promptedVersionCodes = new Set<number>();
let checkInFlight: Promise<AndroidApkReleaseManifest | null> | null = null;
let downloadInFlight: Promise<boolean> | null = null;

function setSnapshot(next: AndroidApkUpdateSnapshot): void {
  snapshot = next;
  for (const listener of Array.from(listeners)) {
    listener();
  }
}

export function getAndroidApkUpdateSnapshot(): AndroidApkUpdateSnapshot {
  return snapshot;
}

export function subscribeAndroidApkUpdateSnapshot(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function parseInstalledVersionCode(value: string | null | undefined): number {
  if (!value) return 0;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export function parseAndroidApkReleaseManifest(value: unknown): AndroidApkReleaseManifest | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const versionCode = record.versionCode;
  const versionName = record.versionName;
  const apkUrl = record.apkUrl;
  if (
    typeof versionCode !== "number" ||
    !Number.isInteger(versionCode) ||
    versionCode <= 0 ||
    typeof versionName !== "string" ||
    versionName.trim().length === 0 ||
    typeof apkUrl !== "string" ||
    !apkUrl.startsWith("https://")
  ) {
    return null;
  }
  const sha256 =
    typeof record.sha256 === "string" && record.sha256.trim().length > 0
      ? record.sha256.trim().toLowerCase()
      : undefined;
  const notes =
    typeof record.notes === "string" && record.notes.trim().length > 0
      ? record.notes.trim()
      : undefined;
  const publishedAt =
    typeof record.publishedAt === "string" && record.publishedAt.trim().length > 0
      ? record.publishedAt.trim()
      : undefined;

  return {
    versionCode,
    versionName: versionName.trim(),
    apkUrl: apkUrl.trim(),
    ...(sha256 ? { sha256 } : {}),
    ...(notes ? { notes } : {}),
    ...(publishedAt ? { publishedAt } : {}),
  };
}

export function isAndroidApkUpdateNewer(
  manifest: AndroidApkReleaseManifest,
  installedVersionCode: number,
): boolean {
  return manifest.versionCode > installedVersionCode;
}

export function formatDownloadProgress(progress: number | null, m: MessageResolver): string {
  const base = m(msg("Downloading…"));
  if (progress === null || !Number.isFinite(progress) || progress < 0) {
    return base;
  }
  const percent = Math.round(Math.min(1, Math.max(0, progress)) * 100);
  return `${base} ${percent}%`;
}

export async function checkForAndroidApkUpdateWith(options: {
  readonly promptIfAvailable?: boolean;
  readonly showErrors?: boolean;
  readonly deps: AndroidApkUpdateDeps;
}): Promise<AndroidApkReleaseManifest | null> {
  if (checkInFlight) return checkInFlight;

  const deps = options.deps;
  const manifestUrl = deps.getManifestUrl();
  const nativeModule = deps.getNativeModule();
  if (!manifestUrl || !nativeModule) return null;

  const run = async (): Promise<AndroidApkReleaseManifest | null> => {
    setSnapshot({
      state: "checking",
      available: snapshot.available,
      progress: null,
      error: null,
    });
    try {
      const raw = await deps.fetchManifest(manifestUrl);
      const manifest = parseAndroidApkReleaseManifest(raw);
      if (!manifest) {
        throw new Error("Update manifest is invalid.");
      }
      const installedVersionCode = deps.getInstalledVersionCode();
      if (!isAndroidApkUpdateNewer(manifest, installedVersionCode)) {
        setSnapshot({
          state: "current",
          available: null,
          progress: null,
          error: null,
        });
        return null;
      }

      setSnapshot({
        state: "available",
        available: manifest,
        progress: null,
        error: null,
      });

      if (options.promptIfAvailable && !promptedVersionCodes.has(manifest.versionCode)) {
        promptedVersionCodes.add(manifest.versionCode);
        const accepted = await deps.confirmUpdate(manifest);
        if (accepted) {
          await downloadAndInstallAndroidApkWith(manifest, {
            showErrors: true,
            deps,
          });
        }
      }
      return manifest;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not check for updates.";
      setSnapshot({
        state: snapshot.available ? "available" : "idle",
        available: snapshot.available,
        progress: null,
        error: message,
      });
      if (options.showErrors) {
        deps.reportError(message);
      }
      return null;
    }
  };

  checkInFlight = run().finally(() => {
    checkInFlight = null;
  });
  return checkInFlight;
}

export async function downloadAndInstallAndroidApkWith(
  targetManifest: AndroidApkReleaseManifest | undefined,
  options: {
    readonly showErrors?: boolean;
    readonly deps: AndroidApkUpdateDeps;
  },
): Promise<boolean> {
  if (downloadInFlight) return downloadInFlight;

  const manifest = targetManifest ?? snapshot.available;
  const deps = options.deps;
  const nativeModule = deps.getNativeModule();
  if (!manifest || !nativeModule) return false;

  const run = async (): Promise<boolean> => {
    if (!nativeModule.canRequestPackageInstalls()) {
      const openSettings = await deps.confirmUnknownSources();
      if (openSettings) {
        nativeModule.openUnknownSourcesSettings();
      }
      return false;
    }

    setSnapshot({
      state: "downloading",
      available: manifest,
      progress: 0,
      error: null,
    });

    const subscription = nativeModule.addListener?.("onDownloadProgress", (event) => {
      setSnapshot({
        state: "downloading",
        available: manifest,
        progress: event.progress >= 0 ? event.progress : null,
        error: null,
      });
    });

    try {
      const apkPath = await nativeModule.downloadApk(manifest.apkUrl, manifest.sha256 ?? null);
      subscription?.remove();

      setSnapshot({
        state: "installing",
        available: manifest,
        progress: 1,
        error: null,
      });

      const launched = nativeModule.installApk(apkPath);
      if (!launched) {
        throw new Error("Could not open the Android package installer.");
      }

      setSnapshot({
        state: "available",
        available: manifest,
        progress: null,
        error: null,
      });
      return true;
    } catch (error) {
      subscription?.remove();
      const message = error instanceof Error ? error.message : "Could not install update.";
      setSnapshot({
        state: "available",
        available: manifest,
        progress: null,
        error: message,
      });
      if (options.showErrors !== false) {
        deps.reportError(message);
      }
      return false;
    }
  };

  downloadInFlight = run().finally(() => {
    downloadInFlight = null;
  });
  return downloadInFlight;
}

/** Test-only reset for module state. */
export function resetAndroidApkUpdateStateForTests(): void {
  snapshot = {
    state: "idle",
    available: null,
    progress: null,
    error: null,
  };
  promptedVersionCodes.clear();
  checkInFlight = null;
  downloadInFlight = null;
}
