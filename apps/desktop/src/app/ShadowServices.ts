import type {
  DesktopCliCommandState,
  DesktopPatchUpdateState,
  DesktopUpdateChannel,
  DesktopUpdateState,
} from "@t3tools/contracts/ipc";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Read before app "ready"; see readMacOsBundleVersion.
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopPatchUpdates from "../updates/DesktopPatchUpdates.ts";
import * as DesktopUpdatePolicy from "../updates/DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as UltraDesktopUpdates from "../updates/UltraDesktopUpdates.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";
import * as DesktopUserData from "./DesktopUserData.ts";
import {
  SHADOW_APP_COPYRIGHT,
  SHADOW_CLI_COMMAND_DISABLED_REASON,
  SHADOW_UPDATES_DISABLED_REASON,
  extractMacOsBundleVersion,
  isIsolatedPatcherLaunchAllowed,
  isLiveT3HomePath,
  isLoopbackHttpUrl,
  resolveShadowAppUserModelId,
  resolveShadowBaseDir,
  resolveShadowDesktopAppBranding,
  resolveShadowLinuxDesktopEntryName,
  resolveShadowProcessName,
  resolveShadowStateDir,
} from "./ShadowIdentity.ts";

const COMMIT_HASH_PATTERN = /^[0-9a-f]{7,40}$/i;
const COMMIT_HASH_DISPLAY_LENGTH = 12;

const AppPackageMetadata = Schema.Struct({
  t3codeCommitHash: Schema.optional(Schema.String),
});
const decodeAppPackageMetadata = Schema.decodeEffect(Schema.fromJsonString(AppPackageMetadata));

const normalizeCommitHash = (value: string): Option.Option<string> => {
  const trimmed = value.trim();
  return COMMIT_HASH_PATTERN.test(trimmed)
    ? Option.some(trimmed.slice(0, COMMIT_HASH_DISPLAY_LENGTH).toLowerCase())
    : Option.none();
};

const disabledCliCommandState: DesktopCliCommandState = {
  supported: false,
  installedPath: null,
  onPath: false,
  launcherPath: null,
};

const disabledPatchUpdateState: DesktopPatchUpdateState = {
  status: "disabled",
  updates: [],
  runnable: false,
  t3Version: null,
  changes: null,
  steps: [],
  message: null,
  errorContext: null,
  logPath: null,
  checkedAt: null,
};

function makeDisabledUpdateState(
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  channel: DesktopUpdateChannel = "latest",
): DesktopUpdateState {
  return {
    enabled: false,
    status: "disabled",
    channel,
    currentVersion: environment.appVersion,
    hostArch: environment.runtimeInfo.hostArch,
    appArch: environment.runtimeInfo.appArch,
    runningUnderArm64Translation: environment.runtimeInfo.runningUnderArm64Translation,
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: SHADOW_UPDATES_DISABLED_REASON,
    errorContext: null,
    canRetry: false,
  };
}

function isAllowedLoopbackFeedOptions(options: ElectronUpdater.ElectronUpdaterFeedUrl): boolean {
  if (typeof options !== "object" || options === null) {
    return false;
  }
  if (!("provider" in options) || options.provider !== "generic") {
    return false;
  }
  if (!("url" in options) || typeof options.url !== "string") {
    return false;
  }
  return isLoopbackHttpUrl(options.url);
}

function readMacOsBundleVersion(plistPath: string, appVersion: string): string | null {
  try {
    return extractMacOsBundleVersion(NodeFS.readFileSync(plistPath, "utf8"), appVersion);
  } catch {
    return null;
  }
}

/**
 * Shadow DesktopEnvironment: isolates default home (`~/.mipmap-desktop`), rejects ambient
 * `T3CODE_HOME` pointing to live `~/.t3`, and applies Ultra identity fields.
 */
export const layerDesktopEnvironment = (input: DesktopEnvironment.MakeDesktopEnvironmentInput) =>
  Layer.effect(
    DesktopEnvironment.DesktopEnvironment,
    Effect.gen(function* () {
      const upstream = yield* DesktopEnvironment.DesktopEnvironment;
      const config = yield* DesktopConfig.DesktopConfig;
      const path = upstream.path;
      const baseDir = resolveShadowBaseDir({
        homeDirectory: upstream.homeDirectory,
        joinPath: path.join,
        t3Home: config.t3Home,
      });
      const stateDir = resolveShadowStateDir({
        baseDir,
        homeDirectory: upstream.homeDirectory,
        isDevelopment: upstream.isDevelopment,
        joinPath: path.join,
        t3Home: config.t3Home,
      });
      // Synchronous: this layer builds before app "ready", and yielding to the event loop here
      // lets ready fire before the Clerk bridge registers its privileged scheme.
      const buildNumber =
        upstream.platform === "darwin" && upstream.isPackaged
          ? readMacOsBundleVersion(
              path.resolve(upstream.resourcesPath, "../Info.plist"),
              upstream.appVersion,
            )
          : null;
      const branding = resolveShadowDesktopAppBranding({
        isDevelopment: upstream.isDevelopment,
        buildNumber,
      });
      return DesktopEnvironment.DesktopEnvironment.of({
        ...upstream,
        baseDir,
        stateDir,
        desktopSettingsPath: path.join(stateDir, "desktop-settings.json"),
        clientSettingsPath: path.join(stateDir, "client-settings.json"),
        savedEnvironmentRegistryPath: path.join(stateDir, "saved-environments.json"),
        serverSettingsPath: path.join(stateDir, "settings.json"),
        logDir: path.join(stateDir, "logs"),
        browserArtifactsDir: path.join(stateDir, "browser-artifacts"),
        branding,
        displayName: branding.displayName,
        appUserModelId: Option.getOrElse(config.appUserModelIdOverride, () =>
          resolveShadowAppUserModelId(upstream.isDevelopment),
        ),
        linuxDesktopEntryName: resolveShadowLinuxDesktopEntryName(upstream.isDevelopment),
      });
    }),
  ).pipe(Layer.provide(DesktopEnvironment.layer(input)));

/**
 * Shadow DesktopAppIdentity: sets Ultra process name, About panel with copyright,
 * isolated AppUserModelId, and isolated userData path.
 */
export const layerDesktopAppIdentity = Layer.effect(
  DesktopAppIdentity.DesktopAppIdentity,
  Effect.gen(function* () {
    const assets = yield* DesktopAssets.DesktopAssets;
    const electronApp = yield* ElectronApp.ElectronApp;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const fileSystem = yield* FileSystem.FileSystem;
    const userDataContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
    const commitHashCache = yield* Ref.make<Option.Option<Option.Option<string>>>(Option.none());

    const resolveEmbeddedCommitHash = Effect.gen(function* () {
      const packageJsonPath = environment.path.join(environment.appRoot, "package.json");
      const raw = yield* fileSystem.readFileString(packageJsonPath).pipe(Effect.option);
      return yield* Option.match(raw, {
        onNone: () => Effect.succeed(Option.none<string>()),
        onSome: (value) =>
          decodeAppPackageMetadata(value).pipe(
            Effect.map((parsed) =>
              Option.fromNullishOr(parsed.t3codeCommitHash).pipe(
                Option.flatMap(normalizeCommitHash),
              ),
            ),
            Effect.orElseSucceed(() => Option.none<string>()),
          ),
      });
    });

    const resolveAboutCommitHash = Effect.gen(function* () {
      const cached = yield* Ref.get(commitHashCache);
      if (Option.isSome(cached)) {
        return cached.value;
      }
      const override = Option.flatMap(environment.commitHashOverride, normalizeCommitHash);
      if (Option.isSome(override)) {
        yield* Ref.set(commitHashCache, Option.some(override));
        return override;
      }
      if (!environment.isPackaged) {
        const empty = Option.none<string>();
        yield* Ref.set(commitHashCache, Option.some(empty));
        return empty;
      }
      const commitHash = yield* resolveEmbeddedCommitHash;
      yield* Ref.set(commitHashCache, Option.some(commitHash));
      return commitHash;
    });

    const userDataPath = DesktopUserData.resolveUserDataPath(environment).pipe(
      Effect.provide(userDataContext),
    );

    const configure = Effect.gen(function* () {
      const commitHash = yield* resolveAboutCommitHash;
      yield* electronApp.setName(resolveShadowProcessName(environment.isDevelopment));
      yield* electronApp.setAboutPanelOptions({
        applicationName: environment.displayName,
        applicationVersion: environment.appVersion,
        version: Option.getOrElse(commitHash, () => "unknown"),
        copyright: SHADOW_APP_COPYRIGHT,
      });

      if (environment.platform === "win32") {
        yield* electronApp.setAppUserModelId(environment.appUserModelId);
      }

      if (environment.platform === "darwin" && !environment.isPackaged) {
        const iconPaths = yield* assets.iconPaths;
        yield* Option.match(iconPaths.png, {
          onNone: () => Effect.void,
          onSome: electronApp.setDockIcon,
        });
      }
    }).pipe(Effect.withSpan("desktop.shadowAppIdentity.configure"));

    return DesktopAppIdentity.DesktopAppIdentity.of({
      resolveUserDataPath: userDataPath,
      configure,
    });
  }),
);

/** Shadow DesktopLegacyLocalStorage: never imports or reads live T3 Code V1 profiles. */
export const layerLegacyLocalStorage = Layer.succeed(
  DesktopLegacyLocalStorage.DesktopLegacyLocalStorage,
  DesktopLegacyLocalStorage.DesktopLegacyLocalStorage.of({
    load: Effect.fn("DesktopLegacyLocalStorage.DesktopLegacyLocalStorage.load")(() => Effect.void),
    take: Effect.succeedNone,
    complete: Effect.void,
  }),
);

/** Shadow DesktopCliCommand: disables global `t3` CLI installs and PATH edits. */
export const layerDesktopCliCommand = Layer.succeed(
  DesktopCliCommand.DesktopCliCommand,
  DesktopCliCommand.DesktopCliCommand.of({
    state: Effect.succeed(disabledCliCommandState),
    install: Effect.fail(
      new DesktopCliCommand.DesktopCliCommandError({
        message: SHADOW_CLI_COMMAND_DISABLED_REASON,
      }),
    ),
    uninstall: Effect.fail(
      new DesktopCliCommand.DesktopCliCommandError({
        message: SHADOW_CLI_COMMAND_DISABLED_REASON,
      }),
    ),
    addToPath: Effect.fail(
      new DesktopCliCommand.DesktopCliCommandError({
        message: SHADOW_CLI_COMMAND_DISABLED_REASON,
      }),
    ),
    installOnFirstLaunch: Effect.void,
  }),
);

/**
 * Shadow ElectronUpdater guard: permits only loopback generic update checks (for isolated
 * loopback fixtures), and always blocks non-loopback feeds, downloads, and quitAndInstall.
 */
export const layerShadowElectronUpdater = Layer.effect(
  ElectronUpdater.ElectronUpdater,
  Effect.gen(function* () {
    const upstream = yield* ElectronUpdater.ElectronUpdater;
    const loopbackFeedConfiguredRef = yield* Ref.make(false);

    return ElectronUpdater.ElectronUpdater.of({
      setFeedURL: Effect.fn("ElectronUpdater.ElectronUpdater.setFeedURL")((options) =>
        isAllowedLoopbackFeedOptions(options)
          ? Ref.set(loopbackFeedConfiguredRef, true).pipe(
              Effect.andThen(upstream.setFeedURL(options)),
            )
          : Ref.set(loopbackFeedConfiguredRef, false),
      ),
      setAutoDownload: Effect.fn("ElectronUpdater.ElectronUpdater.setAutoDownload")(() =>
        upstream.setAutoDownload(false),
      ),
      setAutoInstallOnAppQuit: Effect.fn("ElectronUpdater.ElectronUpdater.setAutoInstallOnAppQuit")(
        () => upstream.setAutoInstallOnAppQuit(false),
      ),
      setChannel: upstream.setChannel,
      setAllowPrerelease: upstream.setAllowPrerelease,
      allowDowngrade: upstream.allowDowngrade,
      setAllowDowngrade: upstream.setAllowDowngrade,
      setFullChangelog: upstream.setFullChangelog,
      setDisableDifferentialDownload: upstream.setDisableDifferentialDownload,
      checkForUpdates: Effect.fn("ElectronUpdater.ElectronUpdater.checkForUpdates")(
        function* (manualInstall) {
          const allowed = yield* Ref.get(loopbackFeedConfiguredRef);
          if (!allowed) {
            return yield* new ElectronUpdater.ElectronUpdaterCheckForUpdatesError({
              channel: null,
              cause: new Error(SHADOW_UPDATES_DISABLED_REASON),
            });
          }
          return yield* upstream.checkForUpdates(manualInstall);
        },
      ),
      downloadUpdate: Effect.fail(
        new ElectronUpdater.ElectronUpdaterDownloadUpdateError({
          channel: null,
          cause: new Error(SHADOW_UPDATES_DISABLED_REASON),
        }),
      ),
      prepareInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: null,
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error(SHADOW_UPDATES_DISABLED_REASON),
        }),
      ),
      quitAndInstall: Effect.fn("ElectronUpdater.ElectronUpdater.quitAndInstall")((options) =>
        Effect.fail(
          new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
            channel: null,
            isSilent: options.isSilent,
            isForceRunAfter: options.isForceRunAfter,
            cause: new Error(SHADOW_UPDATES_DISABLED_REASON),
          }),
        ),
      ),
      on: upstream.on,
    });
  }),
);

const layerLoopbackOnlyHttpClient = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const upstream = yield* HttpClient.HttpClient;
    return HttpClient.make((request) =>
      isLoopbackHttpUrl(request.url)
        ? upstream.execute(request)
        : Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 403 }))),
    );
  }),
);

/**
 * Shadow PatcherLauncher guard: bounds patcher launches strictly to isolated non-`~/.t3`
 * paths so production patcher directories can never be written.
 */
export const layerShadowPatcherLauncher = Layer.effect(
  DesktopPatchUpdates.PatcherLauncher,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const upstream = yield* DesktopPatchUpdates.PatcherLauncher;
    return DesktopPatchUpdates.PatcherLauncher.of({
      launch: Effect.fn("DesktopPatchUpdates.PatcherLauncher.launch")((input) =>
        isIsolatedPatcherLaunchAllowed({
          baseDir: environment.baseDir,
          homeDirectory: environment.homeDirectory,
          cwd: input.cwd,
          log: input.log,
          args: input.args,
        })
          ? upstream.launch(input)
          : Effect.fail(
              new DesktopPatchUpdates.PatcherLaunchError({
                command: input.command,
                cause: new Error("Patcher launch rejected outside isolated Ultra shadow paths."),
              }),
            ),
      ),
    });
  }),
);

/**
 * Shadow DesktopPatchUpdates: disabled by default; delegates to upstream DesktopPatchUpdates
 * only when configured with an explicit loopback `T3CODE_PATCH_UPDATE_FEED` and an isolated
 * non-`~/.t3` base directory, with loopback-only HTTP and path-bounded launcher guards.
 */
export const layerDesktopPatchUpdates = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* DesktopConfig.DesktopConfig;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const hasLoopbackFeed = Option.exists(config.patchUpdateFeed, isLoopbackHttpUrl);
    const hasIsolatedBase = !isLiveT3HomePath(environment.baseDir, environment.homeDirectory);

    if (hasLoopbackFeed && hasIsolatedBase) {
      return DesktopPatchUpdates.layer.pipe(
        Layer.provide(layerLoopbackOnlyHttpClient),
        Layer.provide(
          layerShadowPatcherLauncher.pipe(Layer.provide(DesktopPatchUpdates.layerPatcherLauncher)),
        ),
      );
    }

    return Layer.succeed(
      DesktopPatchUpdates.DesktopPatchUpdates,
      DesktopPatchUpdates.DesktopPatchUpdates.of({
        installed: Option.none(),
        getState: Effect.succeed(disabledPatchUpdateState),
        configure: Effect.void,
        check: Effect.fn("DesktopPatchUpdates.DesktopPatchUpdates.check")(() =>
          Effect.succeed(disabledPatchUpdateState),
        ),
        run: Effect.fn("DesktopPatchUpdates.DesktopPatchUpdates.run")(() =>
          Effect.succeed({ accepted: false, state: disabledPatchUpdateState }),
        ),
      }),
    );
  }),
);

/**
 * Shadow DesktopUpdates: disabled by default with zero official updater contact; delegates
 * to upstream DesktopUpdates with the loopback-only ElectronUpdater guard when
 * `T3CODE_DESKTOP_MOCK_UPDATES` is enabled, or to `UltraDesktopUpdates` on eligible
 * packaged production `/Applications/Ultra.app` macOS installs with the regular profile.
 */
export const layerDesktopUpdates = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* DesktopConfig.DesktopConfig;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const policy = yield* DesktopUpdatePolicy.DesktopUpdatePolicy;
    const fileSystem = yield* FileSystem.FileSystem;

    if (config.mockUpdates) {
      return DesktopUpdates.layer.pipe(Layer.provide(layerShadowElectronUpdater));
    }

    const ultraEligible = yield* UltraDesktopUpdates.isProductionUltraMacUpdateEligible({
      config,
      environment,
      policy,
      fileSystem,
    });
    if (ultraEligible) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      return UltraDesktopUpdates.layer.pipe(
        Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      );
    }

    const disabledState = makeDisabledUpdateState(environment);
    return Layer.succeed(
      DesktopUpdates.DesktopUpdates,
      DesktopUpdates.DesktopUpdates.of({
        getState: Effect.succeed(disabledState),
        installsThroughPatcher: false,
        isActionActive: Effect.succeed(false),
        isInstallActive: Effect.succeed(false),
        subscribe: Effect.succeed({
          latest: disabledState,
          changes: Stream.empty,
        }),
        emitState: electronWindow.sendAll(IpcChannels.UPDATE_STATE_CHANNEL, disabledState),
        disabledReason: Effect.succeedSome(SHADOW_UPDATES_DISABLED_REASON),
        configure: Effect.void,
        setChannel: Effect.fn("DesktopUpdates.DesktopUpdates.setChannel")((channel) =>
          Effect.succeed(makeDisabledUpdateState(environment, channel)),
        ),
        check: Effect.fn("DesktopUpdates.DesktopUpdates.check")(() =>
          Effect.succeed({ checked: false, state: disabledState }),
        ),
        download: Effect.succeed({ accepted: false, completed: false, state: disabledState }),
        install: Effect.succeed({ accepted: false, completed: false, state: disabledState }),
        installPrepared: Effect.fn("DesktopUpdates.DesktopUpdates.installPrepared")(() =>
          Effect.succeed({
            accepted: false,
            completed: false,
            failed: false,
            state: disabledState,
          }),
        ),
      }),
    );
  }),
);
