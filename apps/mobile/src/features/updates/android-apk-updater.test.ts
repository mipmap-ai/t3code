import { mSource } from "gt-react-native";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  type AndroidApkReleaseManifest,
  type AndroidApkUpdaterNativeModule,
  type AndroidApkUpdateDeps,
  allowsAndroidApkUpdater,
  checkForAndroidApkUpdateWith,
  downloadAndInstallAndroidApkWith,
  formatDownloadProgress,
  getAndroidApkUpdateSnapshot,
  isAndroidApkUpdateNewer,
  parseAndroidApkReleaseManifest,
  parseInstalledVersionCode,
  resetAndroidApkUpdateStateForTests,
} from "./android-apk-updater.logic";

afterEach(() => {
  resetAndroidApkUpdateStateForTests();
});

describe("android-apk-updater parsing and version comparison", () => {
  it("parses valid manifests and rejects malformed or non-HTTPS ones", () => {
    expect(
      parseAndroidApkReleaseManifest({
        versionCode: 29935001,
        versionName: "0.1.13",
        apkUrl:
          "https://github.com/BrettHamlin/t3-patcher/releases/download/android-latest/t3-code-android.apk",
        sha256: "ABCDEF0123456789",
        notes: "Includes mobile notification center",
      }),
    ).toEqual({
      versionCode: 29935001,
      versionName: "0.1.13",
      apkUrl:
        "https://github.com/BrettHamlin/t3-patcher/releases/download/android-latest/t3-code-android.apk",
      sha256: "abcdef0123456789",
      notes: "Includes mobile notification center",
    });

    expect(
      parseAndroidApkReleaseManifest({
        versionCode: 10,
        versionName: "0.1.13",
        apkUrl: "http://insecure.example/app.apk",
      }),
    ).toBeNull();

    expect(
      parseAndroidApkReleaseManifest({
        versionCode: 0,
        versionName: "0.1.13",
        apkUrl: "https://example.com/app.apk",
      }),
    ).toBeNull();
  });

  it("parses installed version codes and compares monotonically", () => {
    expect(parseInstalledVersionCode("29935000")).toBe(29935000);
    expect(parseInstalledVersionCode("abc")).toBe(0);
    expect(parseInstalledVersionCode(null)).toBe(0);

    const manifest: AndroidApkReleaseManifest = {
      versionCode: 29935001,
      versionName: "0.1.13",
      apkUrl: "https://example.com/app.apk",
    };
    expect(isAndroidApkUpdateNewer(manifest, 29935000)).toBe(true);
    expect(isAndroidApkUpdateNewer(manifest, 29935001)).toBe(false);
    expect(isAndroidApkUpdateNewer(manifest, 29935002)).toBe(false);
  });

  it("formats download progress cleanly", () => {
    expect(formatDownloadProgress(null, mSource)).toBe("Downloading…");
    expect(formatDownloadProgress(0, mSource)).toBe("Downloading… 0%");
    expect(formatDownloadProgress(0.424, mSource)).toBe("Downloading… 42%");
    expect(formatDownloadProgress(1, mSource)).toBe("Downloading… 100%");
  });
});

describe("android-apk-updater flow", () => {
  function makeDeps(overrides: Partial<AndroidApkUpdateDeps>): AndroidApkUpdateDeps {
    const unused = (name: string) => () => {
      throw new Error(`unused ${name}`);
    };
    return {
      fetchManifest: unused("fetchManifest"),
      getInstalledVersionCode: unused("getInstalledVersionCode"),
      getManifestUrl: unused("getManifestUrl"),
      getNativeModule: unused("getNativeModule"),
      confirmUpdate: unused("confirmUpdate"),
      confirmUnknownSources: unused("confirmUnknownSources"),
      reportError: unused("reportError"),
      ...overrides,
    };
  }

  function createNativeModule(
    overrides: Partial<AndroidApkUpdaterNativeModule> = {},
  ): AndroidApkUpdaterNativeModule {
    return {
      canRequestPackageInstalls: vi.fn(() => true),
      openUnknownSourcesSettings: vi.fn(() => true),
      downloadApk: vi.fn(async () => "/cache/t3-updates/update.apk"),
      installApk: vi.fn(() => true),
      ...overrides,
    };
  }

  it("keeps Ultra Play off the APK feed and installer while preserving stock Android", async () => {
    expect(allowsAndroidApkUpdater("android", "com.t3tools.t3code")).toBe(true);
    expect(allowsAndroidApkUpdater("ios", "ai.mipmap.ultra")).toBe(false);
    const deps = makeDeps({
      getManifestUrl: () => "https://example.com/manifest.json",
      getNativeModule: () =>
        allowsAndroidApkUpdater("android", "ai.mipmap.ultra") ? createNativeModule() : null,
    });
    expect(await checkForAndroidApkUpdateWith({ deps })).toBeNull();
    expect(
      await downloadAndInstallAndroidApkWith(
        { versionCode: 3, versionName: "1.0.1", apkUrl: "https://example.com/update.apk" },
        { deps },
      ),
    ).toBe(false);
    expect(getAndroidApkUpdateSnapshot().state).toBe("idle");
  });

  it("reports current when installed build is up to date", async () => {
    const nativeModule = createNativeModule();
    const result = await checkForAndroidApkUpdateWith({
      deps: makeDeps({
        fetchManifest: async () => ({
          versionCode: 100,
          versionName: "0.1.13",
          apkUrl: "https://example.com/app.apk",
        }),
        getInstalledVersionCode: () => 100,
        getManifestUrl: () => "https://example.com/manifest.json",
        getNativeModule: () => nativeModule,
      }),
    });
    expect(result).toBeNull();
    expect(getAndroidApkUpdateSnapshot().state).toBe("current");
  });

  it("prompts, downloads with progress, and launches the installer when a newer build exists", async () => {
    let emitProgress:
      | ((event: { downloadedBytes: number; totalBytes: number; progress: number }) => void)
      | undefined;
    const nativeModule = createNativeModule({
      addListener: (_event, listener) => {
        emitProgress = listener;
        return { remove: vi.fn() };
      },
      downloadApk: vi.fn(async () => {
        emitProgress?.({ downloadedBytes: 50, totalBytes: 100, progress: 0.5 });
        return "/cache/t3-updates/update.apk";
      }),
    });

    const result = await checkForAndroidApkUpdateWith({
      promptIfAvailable: true,
      deps: makeDeps({
        fetchManifest: async () => ({
          versionCode: 105,
          versionName: "0.1.14",
          apkUrl: "https://example.com/app.apk",
          sha256: "deadbeef",
        }),
        getInstalledVersionCode: () => 100,
        getManifestUrl: () => "https://example.com/manifest.json",
        getNativeModule: () => nativeModule,
        confirmUpdate: async () => true,
        confirmUnknownSources: async () => false,
        reportError: vi.fn(),
      }),
    });

    expect(result?.versionCode).toBe(105);
    expect(nativeModule.downloadApk).toHaveBeenCalledWith(
      "https://example.com/app.apk",
      "deadbeef",
    );
    expect(nativeModule.installApk).toHaveBeenCalledWith("/cache/t3-updates/update.apk");
  });

  it("opens Android unknown sources settings when package install permission is not granted yet", async () => {
    const nativeModule = createNativeModule({
      canRequestPackageInstalls: vi.fn(() => false),
    });

    const installed = await downloadAndInstallAndroidApkWith(
      {
        versionCode: 105,
        versionName: "0.1.14",
        apkUrl: "https://example.com/app.apk",
      },
      {
        deps: makeDeps({
          getNativeModule: () => nativeModule,
          confirmUnknownSources: async () => true,
          reportError: vi.fn(),
        }),
      },
    );

    expect(installed).toBe(false);
    expect(nativeModule.openUnknownSourcesSettings).toHaveBeenCalledTimes(1);
    expect(nativeModule.downloadApk).not.toHaveBeenCalled();
  });
});
