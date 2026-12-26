import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopUpdateState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopNetworkCost from "../app/DesktopNetworkCost.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as ShadowServices from "../app/ShadowServices.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopAlwaysOn from "../backend/DesktopAlwaysOn.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import * as UltraDesktopUpdates from "./UltraDesktopUpdates.ts";

const defaultEnvInput: DesktopEnvironment.MakeDesktopEnvironmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.1.15",
  appPath: "/Applications/Ultra.app/Contents/Resources/app.asar",
  isPackaged: true,
  resourcesPath: "/Applications/Ultra.app/Contents/Resources",
  runningUnderArm64Translation: false,
};

function makeFileSystemLayer(options: {
  readonly realAppPath?: string | null;
  readonly helperExists?: boolean;
}) {
  const realAppPath =
    options.realAppPath === undefined
      ? UltraDesktopUpdates.ULTRA_APP_BUNDLE_PATH
      : options.realAppPath;
  const helperExists = options.helperExists ?? true;
  return FileSystem.layerNoop({
    realPath: (path) =>
      path === UltraDesktopUpdates.ULTRA_APP_BUNDLE_PATH && realAppPath !== null
        ? Effect.succeed(realAppPath)
        : Effect.fail(
            PlatformError.systemError({
              module: "FileSystem",
              method: "realPath",
              _tag: "NotFound",
              pathOrDescriptor: path,
            }),
          ),
    exists: (path) =>
      Effect.succeed(path === "/Users/alice/.ultra-updater/client/ultra" && helperExists),
  });
}

function makeHarness(options: {
  readonly exec: (
    input: UltraDesktopUpdates.UltraUpdaterExecInput,
  ) => Effect.Effect<string, UltraDesktopUpdates.UltraUpdaterExecError>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly envOverrides?: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput>;
  readonly fileSystem?: Layer.Layer<FileSystem.FileSystem>;
  readonly policy?: DesktopUpdatePolicy.UpdatePolicy;
}) {
  const sentStates: Array<unknown> = [];
  const quitCalls: Array<string> = [];
  const resumeListeners: Array<() => void> = [];

  const layerElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected BrowserWindow creation"),
    main: Effect.succeedNone,
    currentMainOrFirst: Effect.succeedNone,
    focusedMainOrFirst: Effect.succeedNone,
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: (channel, ...args) =>
      Effect.sync(() => {
        if (channel === IpcChannels.UPDATE_STATE_CHANNEL && args[0] !== undefined) {
          sentStates.push(args[0]);
        }
      }),
    destroyAll: Effect.void,
    syncAllAppearance: () => Effect.void,
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  const layerElectronApp = Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("Ultra"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit: Effect.sync(() => {
      quitCalls.push("quit");
    }),
    exit: () => Effect.void,
    relaunch: () => Effect.void,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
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

  const layerPowerMonitor = Layer.succeed(ElectronPowerMonitor.ElectronPowerMonitor, {
    isOnBatteryPower: Effect.succeed(false),
    getSystemIdleTime: Effect.succeed(0),
    getSystemIdleState: () => Effect.succeed("active"),
    getCurrentThermalState: Effect.succeed("nominal"),
    onSimpleEvent: (event, listener) =>
      Effect.sync(() => {
        if (event === "resume") {
          resumeListeners.push(listener);
        }
      }),
    onThermalStateChange: () => Effect.void,
    onSpeedLimitChange: () => Effect.void,
  } satisfies ElectronPowerMonitor.ElectronPowerMonitor["Service"]);

  const layerUpdater = Layer.succeed(ElectronUpdater.ElectronUpdater, {
    setFeedURL: () => Effect.die("stock ElectronUpdater must not be used"),
    setAutoDownload: () => Effect.die("stock ElectronUpdater must not be used"),
    setAutoInstallOnAppQuit: () => Effect.die("stock ElectronUpdater must not be used"),
    setChannel: () => Effect.die("stock ElectronUpdater must not be used"),
    setAllowPrerelease: () => Effect.die("stock ElectronUpdater must not be used"),
    allowDowngrade: Effect.die("stock ElectronUpdater must not be used"),
    setAllowDowngrade: () => Effect.die("stock ElectronUpdater must not be used"),
    setFullChangelog: () => Effect.die("stock ElectronUpdater must not be used"),
    setDisableDifferentialDownload: () => Effect.die("stock ElectronUpdater must not be used"),
    checkForUpdates: () => Effect.die("stock ElectronUpdater must not be used"),
    downloadUpdate: Effect.die("stock ElectronUpdater must not be used"),
    prepareInstall: Effect.die("stock ElectronUpdater must not be used"),
    quitAndInstall: () => Effect.die("stock ElectronUpdater must not be used"),
    on: () => Effect.die("stock ElectronUpdater must not be used"),
  } satisfies ElectronUpdater.ElectronUpdater["Service"]);

  const layerSshEnvironment = Layer.succeed(DesktopSshEnvironment.DesktopSshEnvironment, {
    discoverHosts: () => Effect.succeed([]),
    resolveHost: () => Effect.die("unexpected SSH host resolution"),
    ensureEnvironment: () => Effect.die("unexpected SSH environment ensure"),
    finishTunnelClaim: () => Effect.void,
    disconnectEnvironment: () => Effect.void,
    closeAllTunnels: Effect.void,
  } satisfies DesktopSshEnvironment.DesktopSshEnvironment["Service"]);

  const configLayer = DesktopConfig.layerTest(options.env ?? {});
  const fsLayer = options.fileSystem ?? makeFileSystemLayer({});
  const shadowEnvLayer = ShadowServices.layerDesktopEnvironment({
    ...defaultEnvInput,
    ...options.envOverrides,
  }).pipe(Layer.provide(Layer.mergeAll(fsLayer, NodePath.layerPosix, configLayer)));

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

  const baseDeps = Layer.mergeAll(
    DesktopAppSettings.layer,
    DesktopBackendPool.layerTest([inMemoryBackendInstance]),
    DesktopState.layer,
    Layer.succeed(
      DesktopUpdatePolicy.DesktopUpdatePolicy,
      options.policy ?? DesktopUpdatePolicy.unmanagedUpdatePolicy,
    ),
    Layer.succeed(UltraDesktopUpdates.UltraUpdaterRunner, { exec: options.exec }),
    Layer.succeed(
      HostProcess.Environment,
      options.hostEnv ?? {
        TMPDIR: "/var/folders/xx/tmp",
        LANG: "en_US.UTF-8",
        GITHUB_TOKEN: "ghp_super_secret_token",
        OPENAI_API_KEY: "sk-secret",
      },
    ),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
      ),
    ),
    Layer.succeed(DesktopAlwaysOn.DesktopAlwaysOn, { isAlwaysOn: () => Effect.succeed(true) }),
    Layer.succeed(DesktopNetworkCost.DesktopNetworkCost, {
      isMetered: () => Effect.succeed(false),
    }),
    layerElectronApp,
    layerPowerMonitor,
    layerSshEnvironment,
    layerUpdater,
    layerElectronWindow,
  ).pipe(
    Layer.provideMerge(shadowEnvLayer),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(fsLayer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodePath.layerPosix),
    Layer.provideMerge(NodeCrypto.layer),
  );

  const layer = ShadowServices.layerDesktopUpdates.pipe(
    Layer.provideMerge(ShadowServices.layerDesktopPatchUpdates),
    Layer.provide(baseDeps),
  );

  return {
    layer,
    sentStates,
    quitCalls,
    triggerResume: () => {
      for (const listener of resumeListeners) listener();
    },
  };
}

describe("UltraDesktopUpdates", () => {
  it("builds minimal environment and safe argument arrays without credentials", () => {
    const env = UltraDesktopUpdates.buildUltraUpdaterEnv("/Users/alice", {
      TMPDIR: "/var/folders/tmp",
      LANG: "en_US.UTF-8",
      PATH: "/evil/bin",
      HOME: "/evil/home",
      GITHUB_TOKEN: "ghp_secret",
      T3CODE_HOME: "/Users/alice/.t3",
    });
    assert.deepEqual(env, {
      HOME: "/Users/alice",
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: "/var/folders/tmp",
      LANG: "en_US.UTF-8",
    });

    const envWithoutOptional = UltraDesktopUpdates.buildUltraUpdaterEnv("/Users/alice", {
      TMPDIR: "   ",
      LANG: undefined,
    });
    assert.deepEqual(envWithoutOptional, {
      HOME: "/Users/alice",
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    });

    const helper = "/Users/alice/.ultra-updater/client/ultra";
    assert.deepEqual(UltraDesktopUpdates.buildUltraUpdaterArgs(helper, { action: "app-check" }), [
      "-B",
      helper,
      "app-check",
    ]);
    assert.deepEqual(
      UltraDesktopUpdates.buildUltraUpdaterArgs(helper, {
        action: "app-download",
        pin: "opaque-pin-123",
      }),
      ["-B", helper, "app-download", "opaque-pin-123"],
    );
    assert.deepEqual(
      UltraDesktopUpdates.buildUltraUpdaterArgs(helper, {
        action: "app-install",
        pin: "opaque-pin-456",
      }),
      ["-B", helper, "app-install", "opaque-pin-456"],
    );
  });

  it("sanitizes helper stderr by stripping ANSI codes, URLs, credentials, and pins", () => {
    const sanitized = UltraDesktopUpdates.sanitizeHelperStderr(
      "\u001b[31merror: fetch https://example.com/secret?a=1 failed with Bearer tok_123 for pin_abc\u001b[0m\nsecond line",
      "pin_abc",
    );
    assert.equal(
      sanitized,
      "error: fetch [redacted URL] failed with [redacted credential] for [redacted pin]",
    );
  });

  it.effect("execUltraHelperFile runs with shell disabled and sanitizes nonzero stderr", () =>
    Effect.gen(function* () {
      const stdout = yield* UltraDesktopUpdates.execUltraHelperFile({
        executable: process.execPath,
        args: [
          "-e",
          "process.stdout.write(JSON.stringify({ argv: process.argv.slice(1) }))",
          "app-check",
          "$(echo should-not-expand)",
        ],
        env: UltraDesktopUpdates.buildUltraUpdaterEnv("/Users/alice"),
        timeoutMs: 10_000,
        action: "app-check",
      });
      assert.deepEqual(JSON.parse(stdout), {
        argv: ["app-check", "$(echo should-not-expand)"],
      });

      const failure = yield* Effect.flip(
        UltraDesktopUpdates.execUltraHelperFile({
          executable: process.execPath,
          args: [
            "-e",
            "process.stderr.write('failed https://internal.invalid/x token=secret123\\n'); process.exit(2)",
          ],
          env: UltraDesktopUpdates.buildUltraUpdaterEnv("/Users/alice"),
          timeoutMs: 10_000,
          action: "app-check",
        }),
      );
      assert.equal(failure.exitCode, 2);
      assert.equal(failure.message, "failed [redacted URL] [redacted credential]");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "gates eligibility strictly to packaged real /Applications/Ultra.app regular macOS profile",
    () => {
      const checkEligibility = (options: {
        readonly env?: Readonly<Record<string, string | undefined>>;
        readonly envOverrides?: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput>;
        readonly realAppPath?: string | null;
        readonly helperExists?: boolean;
        readonly policy?: DesktopUpdatePolicy.UpdatePolicy;
      }) => {
        const configLayer = DesktopConfig.layerTest(options.env ?? {});
        const fsLayer = makeFileSystemLayer({
          ...(options.realAppPath !== undefined ? { realAppPath: options.realAppPath } : {}),
          ...(options.helperExists !== undefined ? { helperExists: options.helperExists } : {}),
        });
        const envLayer = ShadowServices.layerDesktopEnvironment({
          ...defaultEnvInput,
          ...options.envOverrides,
        }).pipe(Layer.provide(Layer.mergeAll(fsLayer, NodePath.layerPosix, configLayer)));

        return Effect.gen(function* () {
          const config = yield* DesktopConfig.DesktopConfig;
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          return yield* UltraDesktopUpdates.isProductionUltraMacUpdateEligible({
            config,
            environment,
            policy: options.policy ?? DesktopUpdatePolicy.unmanagedUpdatePolicy,
            fileSystem,
          });
        }).pipe(Effect.provide(Layer.mergeAll(envLayer, configLayer, fsLayer)));
      };

      return Effect.gen(function* () {
        assert.isTrue(yield* checkEligibility({}));
        assert.isFalse(yield* checkEligibility({ envOverrides: { platform: "linux" } }));
        assert.isFalse(yield* checkEligibility({ envOverrides: { isPackaged: false } }));
        assert.isFalse(
          yield* checkEligibility({ env: { VITE_DEV_SERVER_URL: "http://localhost:5173" } }),
        );
        assert.isFalse(yield* checkEligibility({ env: { T3CODE_HOME: "/tmp/isolated-journey" } }));
        assert.isFalse(
          yield* checkEligibility({
            env: { T3CODE_PATCH_UPDATE_FEED: "http://127.0.0.1:41234/index.json" },
          }),
        );
        assert.isFalse(yield* checkEligibility({ env: { T3CODE_DESKTOP_MOCK_UPDATES: "true" } }));
        assert.isFalse(yield* checkEligibility({ env: { T3CODE_DISABLE_AUTO_UPDATE: "true" } }));
        assert.isFalse(
          yield* checkEligibility({
            policy: { mode: "off", feedUrl: undefined, allowNightly: false, message: "Disabled" },
          }),
        );
        assert.isFalse(
          yield* checkEligibility({
            envOverrides: {
              appPath: "/Users/alice/Downloads/Ultra.app/Contents/Resources/app.asar",
              resourcesPath: "/Users/alice/Downloads/Ultra.app/Contents/Resources",
            },
          }),
        );
        assert.isFalse(yield* checkEligibility({ realAppPath: "/tmp/Ultra.app" }));
        assert.isFalse(yield* checkEligibility({ realAppPath: null }));
        assert.isFalse(yield* checkEligibility({ helperExists: false }));
      });
    },
  );

  it.effect(
    "runs full check -> download (90 min budget) -> install -> graceful ElectronApp quit with state streaming and opaque pin",
    () => {
      const calls: Array<UltraDesktopUpdates.UltraUpdaterExecInput> = [];
      const harness = makeHarness({
        exec: (input) =>
          Effect.sync(() => {
            calls.push(input);
            if (input.action === "app-check") {
              return JSON.stringify({
                status: "available",
                version: "0.2.0",
                pin: "pin-check-opaque-1",
                message: "New version ready",
              });
            }
            if (input.action === "app-download") {
              return JSON.stringify({
                status: "downloaded",
                version: "0.2.0",
                pin: "pin-download-opaque-2",
                message: "Build complete",
              });
            }
            return JSON.stringify({
              status: "queued",
              version: "0.2.0",
              pin: "pin-download-opaque-2",
              message: "Install queued on quit",
            });
          }),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          assert.equal(updates.installsThroughPatcher, false);
          assert.isTrue(Option.isNone(yield* updates.disabledReason));

          const { latest, changes } = yield* updates.subscribe;
          assert.equal(latest.status, "disabled");
          const streamedRef = yield* Ref.make<Array<DesktopUpdateState>>([]);
          yield* Stream.runForEach(changes, (state) =>
            Ref.update(streamedRef, (states) => [...states, state]),
          ).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;

          yield* updates.configure;
          const afterConfigure = yield* updates.getState;
          assert.equal(afterConfigure.enabled, true);
          assert.equal(afterConfigure.status, "idle");
          assert.equal(afterConfigure.channel, "latest");

          const checkResult = yield* updates.check("manual");
          assert.equal(checkResult.checked, true);
          assert.equal(checkResult.state.status, "available");
          assert.equal(checkResult.state.availableVersion, "0.2.0");

          const downloadResult = yield* updates.download;
          assert.equal(downloadResult.accepted, true);
          assert.equal(downloadResult.completed, true);
          assert.equal(downloadResult.state.status, "downloaded");
          assert.equal(downloadResult.state.downloadedVersion, "0.2.0");
          assert.equal(downloadResult.state.downloadPercent, 100);

          // Pin must never leak into any state emitted to the renderer.
          assert.isFalse(JSON.stringify(harness.sentStates).includes("pin-check-opaque-1"));
          assert.isFalse(JSON.stringify(harness.sentStates).includes("pin-download-opaque-2"));

          // Wrong expectedVersion is refused without invoking helper or quitting.
          const wrongInstall = yield* updates.installPrepared("0.1.99");
          assert.equal(wrongInstall.accepted, false);
          assert.equal(harness.quitCalls.length, 0);

          const installResult = yield* updates.installPrepared("0.2.0");
          assert.equal(installResult.accepted, true);
          assert.equal(installResult.failed, false);
          assert.deepEqual(harness.quitCalls, ["quit"]);

          // Verify exact helper invocations, timeouts, and minimal env.
          assert.equal(calls.length, 3);
          assert.equal(calls[0]?.executable, "/opt/homebrew/bin/python3");
          assert.deepEqual(calls[0]?.args, [
            "-B",
            "/Users/alice/.ultra-updater/client/ultra",
            "app-check",
          ]);
          assert.equal(calls[0]?.timeoutMs, UltraDesktopUpdates.ULTRA_CHECK_TIMEOUT_MS);
          assert.deepEqual(calls[0]?.env, {
            HOME: "/Users/alice",
            PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
            TMPDIR: "/var/folders/xx/tmp",
            LANG: "en_US.UTF-8",
          });

          assert.deepEqual(calls[1]?.args, [
            "-B",
            "/Users/alice/.ultra-updater/client/ultra",
            "app-download",
            "pin-check-opaque-1",
          ]);
          assert.equal(calls[1]?.timeoutMs, 90 * 60_000);

          assert.deepEqual(calls[2]?.args, [
            "-B",
            "/Users/alice/.ultra-updater/client/ultra",
            "app-install",
            "pin-download-opaque-2",
          ]);
          assert.equal(calls[2]?.timeoutMs, UltraDesktopUpdates.ULTRA_INSTALL_TIMEOUT_MS);

          yield* Effect.yieldNow;
          const streamed = yield* Ref.get(streamedRef);
          assert.deepEqual(
            streamed.map((state) => state.status),
            ["idle", "checking", "available", "downloading", "downloaded"],
          );
          assert.equal(streamed[3]?.downloadPercent, null);
        }),
      ).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "enforces Stable-only channel and rejects Nightly with DesktopUpdateChannelManagedError",
    () => {
      const harness = makeHarness({
        exec: () =>
          Effect.succeed(
            JSON.stringify({ status: "current", version: "0.1.15", pin: "", message: "" }),
          ),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const stable = yield* updates.setChannel("latest");
          assert.equal(stable.channel, "latest");

          const nightlyError = yield* Effect.flip(updates.setChannel("nightly"));
          assert.equal(nightlyError._tag, "DesktopUpdateChannelManagedError");
        }),
      ).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "handles lock races: deduplicates concurrent checks/downloads and queues download behind active check",
    () =>
      Effect.gen(function* () {
        const checkGate = yield* Deferred.make<void>();
        const downloadGate = yield* Deferred.make<void>();
        const calls: Array<string> = [];

        const harness = makeHarness({
          exec: (input) =>
            Effect.gen(function* () {
              calls.push(input.action);
              if (input.action === "app-check") {
                yield* Deferred.await(checkGate);
                return JSON.stringify({
                  status: "available",
                  version: "0.2.1",
                  pin: "pin-race-1",
                  message: "",
                });
              }
              yield* Deferred.await(downloadGate);
              return JSON.stringify({
                status: "downloaded",
                version: "0.2.1",
                pin: "pin-race-2",
                message: "",
              });
            }),
        });

        yield* Effect.scoped(
          Effect.gen(function* () {
            const updates = yield* DesktopUpdates.DesktopUpdates;
            yield* updates.configure;

            const firstCheck = yield* Effect.forkScoped(updates.check("manual-1"));
            yield* Effect.yieldNow;

            // Second concurrent check is skipped immediately.
            const secondCheck = yield* updates.check("manual-2");
            assert.equal(secondCheck.checked, false);

            // Download waits for the in-flight check to finish, then runs.
            const firstDownload = yield* Effect.forkScoped(updates.download);
            yield* Effect.yieldNow;
            yield* Deferred.succeed(checkGate, undefined);
            assert.equal((yield* Fiber.join(firstCheck)).checked, true);
            yield* Effect.yieldNow;

            // Second concurrent download is refused while first download holds the lock.
            const secondDownload = yield* updates.download;
            assert.equal(secondDownload.accepted, false);

            yield* Deferred.succeed(downloadGate, undefined);
            const downloadResult = yield* Fiber.join(firstDownload);
            assert.equal(downloadResult.accepted, true);
            assert.equal(downloadResult.completed, true);
            assert.deepEqual(calls, ["app-check", "app-download"]);
          }),
        ).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "handles failed checks, invalid JSON, empty pins, and preserves retryability on download/install failure",
    () => {
      let step = 0;
      const harness = makeHarness({
        exec: (input) => {
          step += 1;
          if (input.action === "app-check" && step === 1) {
            return Effect.fail(
              new UltraDesktopUpdates.UltraUpdaterExecError({
                action: "app-check",
                exitCode: 1,
                signal: null,
                timedOut: false,
                sanitizedMessage: "updater lock busy",
              }),
            );
          }
          if (input.action === "app-check" && step === 2) {
            return Effect.succeed("not-json");
          }
          if (input.action === "app-check" && step === 3) {
            return Effect.succeed(
              JSON.stringify({ status: "available", version: "0.3.0", pin: "   ", message: "" }),
            );
          }
          if (input.action === "app-check" && step === 4) {
            return Effect.succeed(
              JSON.stringify({
                status: "available",
                version: "0.3.0",
                pin: "pin-ok-1",
                message: "",
              }),
            );
          }
          if (input.action === "app-download" && step === 5) {
            return Effect.fail(
              new UltraDesktopUpdates.UltraUpdaterExecError({
                action: "app-download",
                exitCode: 1,
                signal: null,
                timedOut: false,
                sanitizedMessage: "build failed",
              }),
            );
          }
          if (input.action === "app-download" && step === 6) {
            return Effect.succeed(
              JSON.stringify({
                status: "downloaded",
                version: "0.3.0",
                pin: "pin-ok-2",
                message: "",
              }),
            );
          }
          if (input.action === "app-install" && step === 7) {
            return Effect.fail(
              new UltraDesktopUpdates.UltraUpdaterExecError({
                action: "app-install",
                exitCode: 1,
                signal: null,
                timedOut: false,
                sanitizedMessage: "could not queue install",
              }),
            );
          }
          return Effect.succeed(
            JSON.stringify({ status: "queued", version: "0.3.0", pin: "pin-ok-2", message: "" }),
          );
        },
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const failedCheck = yield* updates.check("manual");
          assert.equal(failedCheck.checked, true);
          assert.equal(failedCheck.state.status, "error");
          assert.equal(failedCheck.state.errorContext, "check");
          assert.equal(failedCheck.state.canRetry, true);
          assert.equal(failedCheck.state.message, "updater lock busy");

          const invalidJson = yield* updates.check("manual");
          assert.equal(invalidJson.state.status, "error");
          assert.include(invalidJson.state.message ?? "", "invalid JSON");

          const emptyPin = yield* updates.check("manual");
          assert.equal(emptyPin.state.status, "error");
          assert.equal((yield* updates.download).accepted, false);

          const okCheck = yield* updates.check("manual");
          assert.equal(okCheck.state.status, "available");

          const failedDownload = yield* updates.download;
          assert.equal(failedDownload.accepted, true);
          assert.equal(failedDownload.completed, false);
          assert.equal(failedDownload.state.status, "available");
          assert.equal(failedDownload.state.errorContext, "download");
          assert.equal(failedDownload.state.canRetry, true);

          const retryDownload = yield* updates.download;
          assert.equal(retryDownload.accepted, true);
          assert.equal(retryDownload.completed, true);
          assert.equal(retryDownload.state.status, "downloaded");

          const failedInstall = yield* updates.install;
          assert.equal(failedInstall.accepted, true);
          assert.equal(failedInstall.state.status, "downloaded");
          assert.equal(failedInstall.state.errorContext, "install");
          assert.equal(failedInstall.state.canRetry, true);
          assert.equal(harness.quitCalls.length, 0);

          const retryInstall = yield* updates.install;
          assert.equal(retryInstall.accepted, true);
          assert.deepEqual(harness.quitCalls, ["quit"]);
        }),
      ).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "runs startup check, retries failed startup check after 2 minutes, and polls on resume and hourly",
    () => {
      let checkCalls = 0;
      const harness = makeHarness({
        env: { T3CODE_UPDATE_STARTUP_DELAY_MS: "1000" },
        exec: () => {
          checkCalls += 1;
          if (checkCalls === 1) {
            return Effect.fail(
              new UltraDesktopUpdates.UltraUpdaterExecError({
                action: "app-check",
                exitCode: 1,
                signal: null,
                timedOut: false,
                sanitizedMessage: "offline",
              }),
            );
          }
          return Effect.succeed(
            JSON.stringify({ status: "current", version: "0.1.15", pin: "", message: "" }),
          );
        },
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          yield* TestClock.adjust(Duration.seconds(1));
          assert.equal(checkCalls, 1);
          assert.equal((yield* updates.getState).status, "error");

          // Failed startup check retries once after 2 minutes.
          yield* TestClock.adjust(Duration.minutes(2));
          assert.equal(checkCalls, 2);
          assert.equal((yield* updates.getState).status, "up-to-date");

          // Resume triggers a check after 15 seconds.
          harness.triggerResume();
          yield* TestClock.adjust(Duration.seconds(15));
          assert.equal(checkCalls, 3);

          // Hourly poll triggers another check.
          yield* TestClock.adjust(Duration.hours(1));
          assert.equal(checkCalls, 4);
        }),
      ).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "recovers already-downloaded status from app-check and preserves available offer on transient check failure",
    () => {
      let callCount = 0;
      const harness = makeHarness({
        exec: (input) => {
          callCount += 1;
          if (input.action === "app-check" && callCount === 1) {
            return Effect.succeed(
              JSON.stringify({
                status: "available",
                version: "0.4.0",
                pin: "pin-avail-1",
                message: "",
              }),
            );
          }
          if (input.action === "app-check" && callCount === 2) {
            return Effect.fail(
              new UltraDesktopUpdates.UltraUpdaterExecError({
                action: "app-check",
                exitCode: 1,
                signal: null,
                timedOut: false,
                sanitizedMessage: "temporary network error",
              }),
            );
          }
          if (input.action === "app-check" && callCount === 3) {
            return Effect.succeed(
              JSON.stringify({
                status: "downloaded",
                version: "0.4.0",
                pin: "pin-ready-4",
                message: "Already built",
              }),
            );
          }
          assert.deepEqual(input.args, [
            "-B",
            "/Users/alice/.ultra-updater/client/ultra",
            "app-install",
            "pin-ready-4",
          ]);
          return Effect.succeed(
            JSON.stringify({
              status: "queued",
              version: "0.4.0",
              pin: "pin-ready-4",
              message: "Queued",
            }),
          );
        },
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;

          const first = yield* updates.check("manual");
          assert.equal(first.state.status, "available");
          assert.equal(first.state.availableVersion, "0.4.0");

          // Transient check failure keeps the existing available offer intact.
          const failed = yield* updates.check("poll");
          assert.equal(failed.checked, true);
          assert.equal(failed.state.status, "available");
          assert.equal(failed.state.availableVersion, "0.4.0");

          // Helper reporting already-downloaded transitions directly to downloaded.
          const ready = yield* updates.check("manual");
          assert.equal(ready.state.status, "downloaded");
          assert.equal(ready.state.downloadedVersion, "0.4.0");
          assert.equal(ready.state.downloadPercent, 100);

          const installed = yield* updates.installPrepared("0.4.0");
          assert.equal(installed.accepted, true);
          assert.equal(installed.failed, false);
          assert.deepEqual(harness.quitCalls, ["quit"]);
        }),
      ).pipe(Effect.provide(harness.layer));
    },
  );

  it.effect(
    "keeps updates disabled via ShadowServices when not eligible on non-production environment",
    () => {
      const harness = makeHarness({
        env: { T3CODE_HOME: "/tmp/isolated-journey" },
        exec: () => Effect.die("helper must not be invoked when disabled"),
      });

      return Effect.scoped(
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          const state = yield* updates.getState;
          assert.equal(state.enabled, false);
          assert.equal(state.status, "disabled");
          assert.isTrue(Option.isSome(yield* updates.disabledReason));
          assert.equal((yield* updates.check("manual")).checked, false);
        }),
      ).pipe(Effect.provide(harness.layer));
    },
  );
});
