// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fixture must exist before a synchronous layer build.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type * as Electron from "electron";

import * as DesktopAlwaysOn from "../backend/DesktopAlwaysOn.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopPatchUpdates from "../updates/DesktopPatchUpdates.ts";
import * as DesktopUpdatePolicy from "../updates/DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";
import * as DesktopNetworkCost from "./DesktopNetworkCost.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import {
  SHADOW_APP_BUNDLE_ID,
  SHADOW_APP_COPYRIGHT,
  SHADOW_APP_DISPLAY_NAME,
  SHADOW_HOME_DIR_NAME,
  SHADOW_PROTOCOL_SCHEME,
  SHADOW_PROTOCOL_SCHEME_DEV,
  extractMacOsBundleVersion,
  isIsolatedPatcherLaunchAllowed,
  isLiveT3HomePath,
  isLoopbackHttpUrl,
  resolveShadowUserDataPath,
  sanitizeAmbientT3HomeEnv,
  sanitizeShadowT3Home,
} from "./ShadowIdentity.ts";
import * as ShadowServices from "./ShadowServices.ts";

const defaultEnvironmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.1.15",
  appPath: "/Applications/Ultra.app/Contents/Resources/app.asar",
  isPackaged: true,
  resourcesPath: "/Applications/Ultra.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerShadowEnvironment = (
  env: Record<string, string | undefined> = {},
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
) =>
  ShadowServices.layerDesktopEnvironment({
    ...defaultEnvironmentInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const layerInMemoryWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
  create: () => Effect.die("unexpected BrowserWindow creation"),
  main: Effect.succeedNone,
  currentMainOrFirst: Effect.succeedNone,
  focusedMainOrFirst: Effect.succeedNone,
  setMain: () => Effect.void,
  clearMain: () => Effect.void,
  prepareReveal: () => Effect.succeed(false),
  reveal: () => Effect.void,
  sendAll: () => Effect.void,
  destroyAll: Effect.void,
  syncAllAppearance: () => Effect.void,
} satisfies ElectronWindow.ElectronWindow["Service"]);

const layerInMemoryUpdater = Layer.succeed(ElectronUpdater.ElectronUpdater, {
  setFeedURL: () => Effect.void,
  setAutoDownload: () => Effect.void,
  setAutoInstallOnAppQuit: () => Effect.void,
  setChannel: () => Effect.void,
  setAllowPrerelease: () => Effect.void,
  allowDowngrade: Effect.succeed(false),
  setAllowDowngrade: () => Effect.void,
  setFullChangelog: () => Effect.void,
  setDisableDifferentialDownload: () => Effect.void,
  checkForUpdates: () => Effect.void,
  downloadUpdate: Effect.void,
  prepareInstall: Effect.void,
  quitAndInstall: () => Effect.void,
  on: () => Effect.void,
} satisfies ElectronUpdater.ElectronUpdater["Service"]);

const layerInMemoryPowerMonitor = Layer.succeed(ElectronPowerMonitor.ElectronPowerMonitor, {
  isOnBatteryPower: Effect.succeed(false),
  getSystemIdleTime: Effect.succeed(0),
  getSystemIdleState: () => Effect.succeed("active"),
  getCurrentThermalState: Effect.succeed("nominal"),
  onSimpleEvent: () => Effect.void,
  onThermalStateChange: () => Effect.void,
  onSpeedLimitChange: () => Effect.void,
} satisfies ElectronPowerMonitor.ElectronPowerMonitor["Service"]);

const layerInMemorySshEnvironment = Layer.succeed(DesktopSshEnvironment.DesktopSshEnvironment, {
  discoverHosts: () => Effect.succeed([]),
  resolveHost: () => Effect.die("unexpected SSH host resolution"),
  ensureEnvironment: () => Effect.die("unexpected SSH environment ensure"),
  finishTunnelClaim: () => Effect.void,
  disconnectEnvironment: () => Effect.void,
  closeAllTunnels: Effect.void,
} satisfies DesktopSshEnvironment.DesktopSshEnvironment["Service"]);

const layerInMemoryElectronApp = (input: {
  readonly setNameCalls: Array<string>;
  readonly aboutCalls: Array<Electron.AboutPanelOptionsOptions>;
}) =>
  Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("Ultra"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit: Effect.void,
    exit: () => Effect.void,
    relaunch: () => Effect.void,
    setPath: () => Effect.void,
    setName: (name) =>
      Effect.sync(() => {
        input.setNameCalls.push(name);
      }),
    setAboutPanelOptions: (options) =>
      Effect.sync(() => {
        input.aboutCalls.push(options);
      }),
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    setDesktopName: () => Effect.void,
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    on: () => Effect.void,
  } satisfies ElectronApp.ElectronApp["Service"]);

const inMemoryBackendInstance: DesktopBackendPool.DesktopBackendInstance = {
  id: DesktopBackendPool.PRIMARY_INSTANCE_ID,
  label: Effect.succeed("Primary"),
  start: Effect.void,
  stop: () => Effect.void,
  currentConfig: Effect.succeedNone,
  snapshot: Effect.succeed({
    desiredRunning: false,
    ready: false,
    activePid: Option.none(),
    restartAttempt: 0,
    restartScheduled: false,
  }),
  waitForReady: () => Effect.succeed(true),
};

describe("ShadowIdentity and ShadowServices", () => {
  it("uses Ultra identity, bundle id, scheme, and home directory", () => {
    assert.equal(SHADOW_APP_DISPLAY_NAME, "Ultra Code");
    assert.equal(SHADOW_APP_BUNDLE_ID, "ai.mipmap.desktop");
    assert.equal(SHADOW_PROTOCOL_SCHEME, "mipmap-desktop");
    assert.equal(SHADOW_PROTOCOL_SCHEME_DEV, "mipmap-desktop-dev");
    assert.equal(SHADOW_HOME_DIR_NAME, ".mipmap-desktop");
  });

  it("rejects ambient T3CODE_HOME pointing to or inside live ~/.t3 while honoring isolated homes", () => {
    assert.isTrue(isLiveT3HomePath("/Users/alice/.t3", "/Users/alice"));
    assert.isTrue(isLiveT3HomePath("/Users/alice/.t3/userdata", "/Users/alice"));
    assert.isTrue(isLiveT3HomePath("~/.t3", "/Users/alice"));
    assert.isFalse(isLiveT3HomePath("/Users/alice/.mipmap-desktop", "/Users/alice"));
    assert.isFalse(isLiveT3HomePath("/tmp/t3-patch-updates-123/t3", "/Users/alice"));

    assert.isTrue(
      Option.isNone(sanitizeShadowT3Home(Option.some("/Users/alice/.t3"), "/Users/alice")),
    );
    assert.isTrue(Option.isNone(sanitizeShadowT3Home(Option.some("~/.t3/sub"), "/Users/alice")));
    assert.deepEqual(
      sanitizeShadowT3Home(Option.some("/tmp/t3-patch-updates-123/t3"), "/Users/alice"),
      Option.some("/tmp/t3-patch-updates-123/t3"),
    );

    const liveEnv: Record<string, string | undefined> = { T3CODE_HOME: "/Users/alice/.t3" };
    assert.isTrue(sanitizeAmbientT3HomeEnv(liveEnv, "/Users/alice"));
    assert.isUndefined(liveEnv.T3CODE_HOME);

    const isolatedEnv: Record<string, string | undefined> = { T3CODE_HOME: "/tmp/isolated-t3" };
    assert.isFalse(sanitizeAmbientT3HomeEnv(isolatedEnv, "/Users/alice"));
    assert.equal(isolatedEnv.T3CODE_HOME, "/tmp/isolated-t3");
  });

  it("validates loopback URLs and isolated patcher launch boundaries", () => {
    assert.isTrue(isLoopbackHttpUrl("http://127.0.0.1:41234/index.json"));
    assert.isTrue(isLoopbackHttpUrl("http://localhost:41234/latest-mac.yml"));
    assert.isFalse(isLoopbackHttpUrl("https://127.0.0.1:41234/index.json"));
    assert.isFalse(isLoopbackHttpUrl("https://raw.githubusercontent.com/org/repo/main/index.json"));

    assert.isTrue(
      isIsolatedPatcherLaunchAllowed({
        baseDir: "/tmp/t3-patch-updates-abc/t3",
        homeDirectory: "/Users/alice",
        cwd: "/tmp/t3-patch-updates-abc",
        log: "/tmp/t3-patch-updates-abc/t3/userdata/patcher/update.log",
        args: ["stub.sh", "update", "--userdata", "/tmp/t3-patch-updates-abc/t3/userdata/patcher"],
      }),
    );

    assert.isFalse(
      isIsolatedPatcherLaunchAllowed({
        baseDir: "/Users/alice/.t3",
        homeDirectory: "/Users/alice",
        cwd: "/Users/alice",
        log: "/Users/alice/.t3/userdata/patcher/update.log",
        args: ["update", "--userdata", "/Users/alice/.t3/userdata/patcher"],
      }),
    );

    assert.isFalse(
      isIsolatedPatcherLaunchAllowed({
        baseDir: "/tmp/t3-patch-updates-abc/t3",
        homeDirectory: "/Users/alice",
        cwd: "/tmp/t3-patch-updates-abc",
        log: "/tmp/t3-patch-updates-abc/t3/userdata/patcher/update.log",
        args: ["update", "--userdata", "/Users/alice/.t3/userdata/patcher"],
      }),
    );
  });

  it.effect("isolates DesktopEnvironment home, branding, and appUserModelId", () =>
    Effect.gen(function* () {
      const env = yield* DesktopEnvironment.DesktopEnvironment;
      assert.equal(env.baseDir, "/Users/alice/.mipmap-desktop");
      assert.equal(env.stateDir, "/Users/alice/.mipmap-desktop/userdata");
      assert.equal(env.displayName, "Ultra Code");
      assert.equal(env.branding.baseName, "Ultra");
      assert.equal(env.appUserModelId, "ai.mipmap.desktop");
      assert.equal(env.linuxDesktopEntryName, "ai.mipmap.desktop.desktop");
    }).pipe(Effect.provide(layerShadowEnvironment({ T3CODE_HOME: "/Users/alice/.t3" }))),
  );

  it.effect("disables legacy local storage import and global CLI command installation", () =>
    Effect.gen(function* () {
      const legacy = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
      yield* legacy.load("/Users/alice/Library/Application Support/mipmap-desktop");
      assert.isTrue(Option.isNone(yield* legacy.take));
      yield* legacy.complete;

      const cli = yield* DesktopCliCommand.DesktopCliCommand;
      const state = yield* cli.state;
      assert.equal(state.supported, false);
      assert.equal(state.installedPath, null);
      assert.equal(state.onPath, false);
      assert.equal(state.launcherPath, null);
      yield* cli.installOnFirstLaunch;
      const installExit = yield* Effect.exit(cli.install);
      assert.equal(installExit._tag, "Failure");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ShadowServices.layerLegacyLocalStorage,
          ShadowServices.layerDesktopCliCommand,
        ),
      ),
    ),
  );

  it.effect("disables DesktopUpdates and DesktopPatchUpdates by default", () =>
    Effect.gen(function* () {
      const updates = yield* DesktopUpdates.DesktopUpdates;
      const updateState = yield* updates.getState;
      assert.equal(updateState.enabled, false);
      assert.equal(updateState.status, "disabled");
      assert.equal(updates.installsThroughPatcher, false);
      const checkResult = yield* updates.check("manual");
      assert.equal(checkResult.checked, false);

      const patchUpdates = yield* DesktopPatchUpdates.DesktopPatchUpdates;
      assert.isTrue(Option.isNone(patchUpdates.installed));
      const patchState = yield* patchUpdates.getState;
      assert.equal(patchState.status, "disabled");
      const runResult = yield* patchUpdates.run({ t3Version: "0.1.16" });
      assert.equal(runResult.accepted, false);
    }).pipe(
      Effect.provide(
        ShadowServices.layerDesktopUpdates.pipe(
          Layer.provideMerge(ShadowServices.layerDesktopPatchUpdates),
          Layer.provide(
            Layer.mergeAll(
              DesktopAppSettings.layer,
              DesktopBackendPool.layerTest([inMemoryBackendInstance]),
              DesktopState.layer,
              Layer.succeed(
                DesktopUpdatePolicy.DesktopUpdatePolicy,
                DesktopUpdatePolicy.unmanagedUpdatePolicy,
              ),
              Layer.succeed(DesktopAlwaysOn.DesktopAlwaysOn, {
                isAlwaysOn: () => Effect.succeed(true),
              }),
              Layer.succeed(DesktopNetworkCost.DesktopNetworkCost, {
                isMetered: () => Effect.succeed(false),
              }),
              layerInMemoryPowerMonitor,
              layerInMemorySshEnvironment,
              layerInMemoryUpdater,
              layerInMemoryWindow,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
                  ),
                ),
              ),
            ).pipe(
              Layer.provideMerge(layerShadowEnvironment()),
              Layer.provideMerge(DesktopConfig.layerTest({})),
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
      ),
    ),
  );

  it.effect("guards ElectronUpdater to loopback generic feeds and blocks download/install", () =>
    Effect.gen(function* () {
      const updater = yield* ElectronUpdater.ElectronUpdater;
      yield* updater.setFeedURL({
        provider: "github",
        owner: "pingdotgg",
        repo: "t3code",
      });
      const blockedCheck = yield* Effect.exit(updater.checkForUpdates(false));
      assert.equal(blockedCheck._tag, "Failure");

      yield* updater.setFeedURL({
        provider: "generic",
        url: "http://127.0.0.1:41234",
      });
      yield* updater.checkForUpdates(false);

      const blockedDownload = yield* Effect.exit(updater.downloadUpdate);
      assert.equal(blockedDownload._tag, "Failure");

      const blockedPrepare = yield* Effect.exit(updater.prepareInstall);
      assert.equal(blockedPrepare._tag, "Failure");

      const blockedInstall = yield* Effect.exit(
        updater.quitAndInstall({ isSilent: true, isForceRunAfter: true }),
      );
      assert.equal(blockedInstall._tag, "Failure");
    }).pipe(
      Effect.provide(
        ShadowServices.layerShadowElectronUpdater.pipe(Layer.provide(layerInMemoryUpdater)),
      ),
    ),
  );

  it.effect("configures Ultra identity with copyright and isolated userData", () => {
    const setNameCalls: Array<string> = [];
    const aboutCalls: Array<Electron.AboutPanelOptionsOptions> = [];
    const userData = resolveShadowUserDataPath({
      appDataDirectory: "/Users/alice/Library/Application Support",
      homeDirectory: "/Users/alice",
      isDevelopment: false,
      joinPath: (...parts) => parts.join("/"),
      t3Home: Option.none(),
    });
    assert.equal(userData, "/Users/alice/Library/Application Support/mipmap-desktop");

    return Effect.gen(function* () {
      DesktopUserData.configureUserDataPathResolver(() => userData);
      const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
      assert.equal(yield* identity.resolveUserDataPath, userData);
      yield* identity.configure;
      assert.deepEqual(setNameCalls, ["Ultra"]);
      assert.equal(aboutCalls[0]?.applicationName, "Ultra Code");
      assert.equal(aboutCalls[0]?.copyright, SHADOW_APP_COPYRIGHT);
    }).pipe(
      Effect.ensuring(Effect.sync(() => DesktopUserData.configureUserDataPathResolver(undefined))),
      Effect.provide(
        ShadowServices.layerDesktopAppIdentity.pipe(
          Layer.provide(layerShadowEnvironment()),
          Layer.provide(NodePath.layerPosix),
          Layer.provide(
            FileSystem.layerNoop({
              readFileString: () => Effect.succeed('{"t3codeCommitHash":"abcdef1234567890"}'),
            }),
          ),
          Layer.provide(
            Layer.succeed(DesktopAssets.DesktopAssets, {
              iconPaths: Effect.succeed({
                ico: Option.none(),
                icns: Option.none(),
                png: Option.none(),
              }),
              resolveResourcePath: () => Effect.succeedNone,
            }),
          ),
          Layer.provide(layerInMemoryElectronApp({ setNameCalls, aboutCalls })),
        ),
      ),
    );
  });

  it("extracts distinct macOS CFBundleVersion values from Info.plist", () => {
    const testFlightPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleShortVersionString</key>
  <string>0.1.15</string>
  <key>CFBundleVersion</key>
  <string>42</string>
</dict>
</plist>`;
    assert.equal(extractMacOsBundleVersion(testFlightPlist, "0.1.15"), "42");
    assert.equal(extractMacOsBundleVersion(testFlightPlist, "42"), null);
    assert.equal(extractMacOsBundleVersion("<plist><dict></dict></plist>", "0.1.15"), null);
  });

  it("reads macOS Info.plist CFBundleVersion synchronously into packaged desktop branding", () => {
    const contents = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/ultra-plist-`);
    try {
      NodeFS.mkdirSync(`${contents}/Resources`);
      NodeFS.writeFileSync(
        `${contents}/Info.plist`,
        "<plist><dict><key>CFBundleVersion</key><string>42</string></dict></plist>",
      );
      // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- This layer builds before Electron "ready"; runSync fails if it ever turns async again.
      const env = Effect.runSync(
        DesktopEnvironment.DesktopEnvironment.pipe(
          Effect.provide(
            ShadowServices.layerDesktopEnvironment({
              ...defaultEnvironmentInput,
              resourcesPath: `${contents}/Resources`,
            }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({})))),
          ),
        ),
      );
      assert.equal(env.branding.buildNumber, "42");
    } finally {
      NodeFS.rmSync(contents, { recursive: true, force: true });
    }
  });
});
