import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type {
  DesktopUpdateActionResult,
  DesktopUpdateChannel,
  DesktopUpdateCheckResult,
  DesktopUpdateState,
} from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import { normalizeLexicalPath } from "../app/ShadowHomeSanitizer.ts";
import { SHADOW_HOME_DIR_NAME } from "../app/ShadowIdentity.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import {
  createInitialDesktopUpdateState,
  reduceDesktopUpdateStateOnCheckFailure,
  reduceDesktopUpdateStateOnCheckStart,
  reduceDesktopUpdateStateOnDownloadComplete,
  reduceDesktopUpdateStateOnDownloadFailure,
  reduceDesktopUpdateStateOnDownloadStart,
  reduceDesktopUpdateStateOnInstallFailure,
  reduceDesktopUpdateStateOnNoUpdate,
  reduceDesktopUpdateStateOnUpdateAvailable,
} from "./updateMachine.ts";

export const ULTRA_APP_BUNDLE_PATH = "/Applications/Ultra.app";
const ULTRA_UPDATER_PYTHON_PATH = "/opt/homebrew/bin/python3";
const ULTRA_UPDATER_HELPER_RELATIVE_SEGMENTS = [".ultra-updater", "client", "ultra"] as const;
const ULTRA_UPDATER_MINIMAL_PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

export const ULTRA_CHECK_TIMEOUT_MS = 2 * 60_000;
const ULTRA_DOWNLOAD_TIMEOUT_MS = 90 * 60_000;
export const ULTRA_INSTALL_TIMEOUT_MS = 2 * 60_000;

const AUTO_UPDATE_STARTUP_DELAY = "15 seconds";
const AUTO_UPDATE_POLL_INTERVAL = "1 hour";
const AUTO_UPDATE_RETRY_DELAY = "2 minutes";
const UPDATE_CHECK_WAIT = Duration.seconds(90);
const HELPER_MAX_BUFFER_BYTES = 1024 * 1024;
const STABLE_ONLY_POLICY_MESSAGE = "Ultra updates only support the Stable channel.";

type UpdateAction = "check" | "download" | "install";

export type UltraUpdaterAction =
  | { readonly action: "app-check" }
  | { readonly action: "app-download"; readonly pin: string }
  | { readonly action: "app-install"; readonly pin: string };

interface PinnedVersion {
  readonly version: string;
  readonly pin: string;
}

const UltraHelperResponseSchema = Schema.Struct({
  status: Schema.Literals(["current", "available", "downloaded", "queued"]),
  version: Schema.String,
  pin: Schema.String,
  message: Schema.String,
  upstreamPending: Schema.optionalKey(Schema.Boolean),
});
type UltraHelperResponse = typeof UltraHelperResponseSchema.Type;
const decodeUltraHelperResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(UltraHelperResponseSchema),
);

const currentIsoTimestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const { logInfo: logUpdaterInfo, logError: logUpdaterError } =
  DesktopObservability.makeComponentLogger("ultra-desktop-updater");

export class UltraUpdaterExecError extends Schema.TaggedError<UltraUpdaterExecError>()(
  "UltraUpdaterExecError",
  {
    action: Schema.Literals(["app-check", "app-download", "app-install"]),
    exitCode: Schema.NullOr(Schema.Number),
    signal: Schema.NullOr(Schema.String),
    timedOut: Schema.Boolean,
    sanitizedMessage: Schema.String,
  },
) {
  override get message(): string {
    return this.sanitizedMessage;
  }
}

const isUpdaterExecError = Schema.is(UltraUpdaterExecError);

export interface UltraUpdaterExecInput {
  readonly executable: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly action: UltraUpdaterAction["action"];
}

export class UltraUpdaterRunner extends Context.Service<
  UltraUpdaterRunner,
  {
    readonly exec: (input: UltraUpdaterExecInput) => Effect.Effect<string, UltraUpdaterExecError>;
  }
>()("@t3tools/desktop/updates/UltraDesktopUpdates/UltraUpdaterRunner") {}

function resolveUltraUpdaterHelperPath(
  homeDirectory: string,
  joinPath: (first: string, ...segments: string[]) => string,
): string {
  return joinPath(homeDirectory, ...ULTRA_UPDATER_HELPER_RELATIVE_SEGMENTS);
}

export function buildUltraUpdaterArgs(
  helperPath: string,
  request: UltraUpdaterAction,
): ReadonlyArray<string> {
  switch (request.action) {
    case "app-check":
      return ["-B", helperPath, "app-check"];
    case "app-download":
      return ["-B", helperPath, "app-download", request.pin];
    case "app-install":
      return ["-B", helperPath, "app-install", request.pin];
  }
}

export function buildUltraUpdaterEnv(
  homeDirectory: string,
  hostEnv: Readonly<Record<string, string | undefined>> = {},
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: homeDirectory,
    PATH: ULTRA_UPDATER_MINIMAL_PATH,
  };
  const tmpdir = hostEnv.TMPDIR?.trim();
  if (tmpdir && tmpdir.length > 0) {
    env.TMPDIR = tmpdir;
  }
  const lang = hostEnv.LANG?.trim();
  if (lang && lang.length > 0) {
    env.LANG = lang;
  }
  return env;
}

function isValidOpaquePin(pin: string): boolean {
  return pin.trim().length > 0 && !/[\0\r\n]/u.test(pin);
}

function isValidVersion(version: string): boolean {
  return version.trim().length > 0 && !/[\0\r\n]/u.test(version);
}

function isOffered(state: DesktopUpdateState): boolean {
  return state.status === "available" || state.status === "downloaded";
}

export function sanitizeHelperStderr(raw: string, redactPin?: string): string {
  const withoutAnsi = raw.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "");
  const firstNonEmptyLine =
    withoutAnsi
      .split(/[\r\n]+/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  let sanitized = firstNonEmptyLine
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/giu, "[redacted URL]")
    .replace(/\b(?:Bearer|Basic)\s+[^\s,;]+/giu, "[redacted credential]")
    .replace(
      /\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*[:=].*$/giu,
      "[redacted header]",
    )
    .replace(
      /\b[\w-]*(?:token|password|secret|credential|api[_-]?key)[\w-]*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "[redacted credential]",
    )
    .replace(/\s+/gu, " ")
    .trim();
  if (redactPin && redactPin.length > 0) {
    sanitized = sanitized.split(redactPin).join("[redacted pin]");
  }
  return sanitized.slice(0, 512).replace(/\p{Surrogate}$/u, "");
}

function sanitizeHelperErrorMessage(input: {
  readonly action: UltraUpdaterAction["action"];
  readonly stderr: string;
  readonly errorCode: string | null;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly redactPin?: string;
}): string {
  const fromStderr = sanitizeHelperStderr(input.stderr, input.redactPin);
  if (fromStderr.length > 0) {
    return fromStderr;
  }
  if (input.timedOut) {
    return `Ultra updater ${input.action} timed out.`;
  }
  if (input.errorCode === "ENOENT") {
    return "Ultra updater executable was not found.";
  }
  if (input.exitCode !== null) {
    return `Ultra updater ${input.action} failed with exit code ${input.exitCode}.`;
  }
  return `Ultra updater ${input.action} failed.`;
}

export const execUltraHelperFile = (input: UltraUpdaterExecInput) => {
  const failure = (exitCode: number | null, stderr: string, timedOut: boolean) =>
    new UltraUpdaterExecError({
      action: input.action,
      exitCode,
      signal: null,
      timedOut,
      sanitizedMessage: sanitizeHelperErrorMessage({
        action: input.action,
        stderr,
        exitCode,
        errorCode: null,
        timedOut,
        ...(input.args[3] === undefined ? {} : { redactPin: input.args[3] }),
      }),
    });
  return Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const child = yield* spawner.spawn(
        ChildProcess.make(input.executable, input.args, {
          stdin: "ignore",
          env: input.env,
          extendEnv: false,
          shell: false,
        }),
      );
      const [stdout, stderr, code] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.stderr.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (Number(code) !== 0 || stdout.length > HELPER_MAX_BUFFER_BYTES)
        return yield* failure(Number(code), stderr, false);
      return stdout;
    }),
  ).pipe(
    Effect.timeout(input.timeoutMs),
    Effect.mapError((cause) =>
      isUpdaterExecError(cause) ? cause : failure(null, "", cause._tag === "TimeoutError"),
    ),
  );
};

export interface UltraEligibilityConfig {
  readonly mockUpdates: boolean;
  readonly disableAutoUpdate: boolean;
  readonly t3Home: Option.Option<string>;
  readonly patchUpdateFeed: Option.Option<string>;
}

/**
 * True only for packaged non-dev macOS `/Applications/Ultra.app` on the regular
 * `~/.mipmap-desktop/userdata` profile with the local updater helper present.
 */
export const isProductionUltraMacUpdateEligible = Effect.fn(
  "desktop.ultraUpdates.isProductionUltraMacUpdateEligible",
)(function* (input: {
  readonly config: UltraEligibilityConfig;
  readonly environment: DesktopEnvironment.DesktopEnvironment["Service"];
  readonly policy: DesktopUpdatePolicy.UpdatePolicy;
  readonly fileSystem: FileSystem.FileSystem;
}) {
  const { config, environment, policy, fileSystem } = input;
  if (config.mockUpdates || config.disableAutoUpdate) return false;
  if (policy.mode === "off") return false;
  if (environment.platform !== "darwin") return false;
  if (!environment.isPackaged || environment.isDevelopment) return false;
  if (Option.isSome(config.t3Home) || Option.isSome(config.patchUpdateFeed)) return false;

  const expectedBaseDir = normalizeLexicalPath(
    environment.path.join(environment.homeDirectory, SHADOW_HOME_DIR_NAME),
  );
  const expectedStateDir = normalizeLexicalPath(environment.path.join(expectedBaseDir, "userdata"));
  if (
    normalizeLexicalPath(environment.baseDir) !== expectedBaseDir ||
    normalizeLexicalPath(environment.stateDir) !== expectedStateDir
  ) {
    return false;
  }

  const normalizedAppPath = normalizeLexicalPath(environment.appPath);
  const normalizedResourcesPath = normalizeLexicalPath(environment.resourcesPath);
  if (
    !normalizedAppPath.startsWith(`${ULTRA_APP_BUNDLE_PATH}/Contents/`) ||
    normalizedResourcesPath !== `${ULTRA_APP_BUNDLE_PATH}/Contents/Resources`
  ) {
    return false;
  }

  const realAppBundlePath = yield* fileSystem.realPath(ULTRA_APP_BUNDLE_PATH).pipe(
    Effect.map(normalizeLexicalPath),
    Effect.orElseSucceed(() => null),
  );
  if (realAppBundlePath !== ULTRA_APP_BUNDLE_PATH) {
    return false;
  }

  const helperPath = resolveUltraUpdaterHelperPath(
    environment.homeDirectory,
    environment.path.join,
  );
  return yield* fileSystem.exists(helperPath).pipe(Effect.orElseSucceed(() => false));
});

const make = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const desktopState = yield* DesktopState.DesktopState;
  const powerMonitor = yield* ElectronPowerMonitor.ElectronPowerMonitor;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronAppOption = yield* Effect.serviceOption(ElectronApp.ElectronApp);
  const runnerOption = yield* Effect.serviceOption(UltraUpdaterRunner);
  const hostEnv = yield* HostProcess.Environment;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runner = Option.getOrElse(runnerOption, () =>
    UltraUpdaterRunner.of({
      exec: Effect.fn("UltraUpdaterRunner.exec")((input: UltraUpdaterExecInput) =>
        execUltraHelperFile(input).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    }),
  );

  const helperPath = resolveUltraUpdaterHelperPath(
    environment.homeDirectory,
    environment.path.join,
  );
  const minimalEnv = buildUltraUpdaterEnv(environment.homeDirectory, hostEnv);

  const activeUpdateActionRef = yield* Ref.make<Option.Option<UpdateAction>>(Option.none());
  const finishedUpdateActions = yield* PubSub.unbounded<UpdateAction>();
  const updaterConfiguredRef = yield* Ref.make(false);
  const lastCheckFailedRef = yield* Ref.make(false);
  const availablePinRef = yield* Ref.make<Option.Option<PinnedVersion>>(Option.none());
  const downloadedPinRef = yield* Ref.make<Option.Option<PinnedVersion>>(Option.none());

  const updateStateRef = yield* Ref.make<DesktopUpdateState>(
    createInitialDesktopUpdateState(environment.appVersion, environment.runtimeInfo, "latest"),
  );
  const stateChanges = yield* PubSub.sliding<DesktopUpdateState>(16);
  const stateMutex = yield* Semaphore.make(1);

  const emitState = Ref.get(updateStateRef).pipe(
    Effect.flatMap((state) => electronWindow.sendAll(IpcChannels.UPDATE_STATE_CHANNEL, state)),
  );

  const setState = (state: DesktopUpdateState): Effect.Effect<void> =>
    stateMutex
      .withPermits(1)(
        Ref.set(updateStateRef, state).pipe(Effect.andThen(PubSub.publish(stateChanges, state))),
      )
      .pipe(Effect.andThen(emitState));

  const updateState = (
    f: (state: DesktopUpdateState) => DesktopUpdateState,
  ): Effect.Effect<DesktopUpdateState> =>
    Ref.get(updateStateRef).pipe(
      Effect.flatMap((state) => {
        const nextState = f(state);
        return setState(nextState).pipe(Effect.as(nextState));
      }),
    );

  const tryStartUpdateAction = (action: UpdateAction): Effect.Effect<boolean> =>
    Ref.modify(activeUpdateActionRef, (activeAction) =>
      Option.isSome(activeAction) ? [false, activeAction] : [true, Option.some(action)],
    );

  const finishUpdateAction = (action: UpdateAction): Effect.Effect<void> =>
    Ref.modify(activeUpdateActionRef, (activeAction) => {
      const finished = Option.isSome(activeAction) && activeAction.value === action;
      return [finished, finished ? Option.none() : activeAction] as const;
    }).pipe(
      Effect.flatMap((finished) =>
        finished ? PubSub.publish(finishedUpdateActions, action).pipe(Effect.asVoid) : Effect.void,
      ),
    );

  const admitAfterCheck = Effect.fn("desktop.ultraUpdates.admitAfterCheck")(function* (
    admit: Effect.Effect<"admitted" | "refused" | "wait-for-check">,
  ) {
    const actionCompletions = yield* PubSub.subscribe(finishedUpdateActions);
    let admission = yield* stateMutex.withPermits(1)(admit);
    while (admission === "wait-for-check") {
      const finishedAction = yield* PubSub.take(actionCompletions).pipe(
        Effect.timeoutOption(UPDATE_CHECK_WAIT),
      );
      admission = Option.isNone(finishedAction)
        ? "refused"
        : yield* stateMutex.withPermits(1)(admit);
    }
    return admission;
  });

  const invokeHelper = Effect.fn("desktop.ultraUpdates.invokeHelper")(function* (
    request: UltraUpdaterAction,
    timeoutMs: number,
  ): Effect.fn.Return<UltraHelperResponse, UltraUpdaterExecError> {
    const stdout = yield* runner.exec({
      executable: ULTRA_UPDATER_PYTHON_PATH,
      args: buildUltraUpdaterArgs(helperPath, request),
      env: minimalEnv,
      timeoutMs,
      action: request.action,
    });
    const trimmed = stdout.trim();
    return yield* decodeUltraHelperResponse(trimmed).pipe(
      Effect.tapError((cause) =>
        logUpdaterError("Ultra updater returned invalid JSON.", {
          action: request.action,
          cause: DesktopUpdates.describeUpdateErrorCause(cause),
        }),
      ),
      Effect.mapError(
        () =>
          new UltraUpdaterExecError({
            action: request.action,
            exitCode: 0,
            signal: null,
            timedOut: false,
            sanitizedMessage: `Ultra updater ${request.action} returned invalid JSON.`,
          }),
      ),
    );
  });

  const checkForUpdates = Effect.fn("desktop.ultraUpdates.checkForUpdates")(function* (
    reason: string,
  ) {
    yield* Effect.annotateCurrentSpan({ reason });
    if (yield* Ref.get(desktopState.quitting)) return false;
    if (!(yield* Ref.get(updaterConfiguredRef))) return false;

    const initialState = yield* Ref.get(updateStateRef);
    if (initialState.status === "disabled" || initialState.status === "downloading") {
      return false;
    }

    if (!(yield* tryStartUpdateAction("check"))) {
      yield* logUpdaterInfo("skipping update check while another update action runs", { reason });
      return false;
    }

    const runCheck = Effect.gen(function* () {
      if (!isOffered(initialState)) {
        yield* setState(
          reduceDesktopUpdateStateOnCheckStart(initialState, yield* currentIsoTimestamp),
        );
      }
      yield* logUpdaterInfo("checking for Ultra updates", { reason });

      return yield* invokeHelper({ action: "app-check" }, ULTRA_CHECK_TIMEOUT_MS).pipe(
        Effect.flatMap((response) =>
          Effect.gen(function* () {
            const checkedAt = yield* currentIsoTimestamp;
            const current = yield* Ref.get(updateStateRef);
            const message = sanitizeHelperStderr(response.message, response.pin) || null;
            switch (response.status) {
              case "current": {
                yield* Ref.set(lastCheckFailedRef, false);
                yield* Ref.set(availablePinRef, Option.none());
                yield* Ref.set(downloadedPinRef, Option.none());
                yield* setState({
                  ...reduceDesktopUpdateStateOnNoUpdate(
                    { ...current, downloadedVersion: null },
                    checkedAt,
                  ),
                  message,
                  upstreamPending: response.upstreamPending === true,
                });
                yield* logUpdaterInfo("Ultra is up to date", {
                  version: response.version || environment.appVersion,
                });
                return true;
              }
              case "available": {
                if (!isValidVersion(response.version) || !isValidOpaquePin(response.pin)) {
                  return yield* new UltraUpdaterExecError({
                    action: "app-check",
                    exitCode: 0,
                    signal: null,
                    timedOut: false,
                    sanitizedMessage:
                      "Ultra updater returned an available update without a valid version or pin.",
                  });
                }
                const version = response.version.trim();
                yield* Ref.set(lastCheckFailedRef, false);
                yield* Ref.set(availablePinRef, Option.some({ version, pin: response.pin }));
                yield* Ref.set(downloadedPinRef, Option.none());
                yield* setState({
                  ...reduceDesktopUpdateStateOnUpdateAvailable(
                    { ...current, downloadedVersion: null },
                    version,
                    checkedAt,
                  ),
                  message,
                  upstreamPending: response.upstreamPending === true,
                });
                yield* logUpdaterInfo("Ultra update available", { version });
                return true;
              }
              case "downloaded": {
                if (!isValidVersion(response.version) || !isValidOpaquePin(response.pin)) {
                  return yield* new UltraUpdaterExecError({
                    action: "app-check",
                    exitCode: 0,
                    signal: null,
                    timedOut: false,
                    sanitizedMessage:
                      "Ultra updater returned a downloaded update without a valid version or pin.",
                  });
                }
                const version = response.version.trim();
                const pinned: PinnedVersion = { version, pin: response.pin };
                yield* Ref.set(lastCheckFailedRef, false);
                yield* Ref.set(availablePinRef, Option.some(pinned));
                yield* Ref.set(downloadedPinRef, Option.some(pinned));
                yield* setState({
                  ...reduceDesktopUpdateStateOnDownloadComplete({ ...current, checkedAt }, version),
                  message,
                  upstreamPending: response.upstreamPending === true,
                });
                yield* logUpdaterInfo("Ultra update already downloaded", { version });
                return true;
              }
              case "queued": {
                return yield* new UltraUpdaterExecError({
                  action: "app-check",
                  exitCode: 0,
                  signal: null,
                  timedOut: false,
                  sanitizedMessage: "Ultra updater returned unexpected queued status during check.",
                });
              }
            }
          }),
        ),
        Effect.catchTags({
          UltraUpdaterExecError: Effect.fn("desktop.ultraUpdates.handleCheckFailure")(
            function* (error) {
              yield* Ref.set(lastCheckFailedRef, true);
              const failedAt = yield* currentIsoTimestamp;
              yield* updateState((current) =>
                current.status === "available"
                  ? { ...current, checkedAt: failedAt }
                  : reduceDesktopUpdateStateOnCheckFailure(current, error.message, failedAt),
              );
              yield* logUpdaterError(error.message, {
                action: error.action,
                exitCode: error.exitCode,
                timedOut: error.timedOut,
              });
              return true;
            },
          ),
        }),
      );
    });

    return yield* runCheck.pipe(
      Effect.onInterrupt(() => setState(initialState)),
      Effect.ensuring(finishUpdateAction("check")),
    );
  });

  const downloadAvailableUpdate = Effect.fn("desktop.ultraUpdates.download")(function* () {
    const pinnedRef = yield* Ref.make<Option.Option<PinnedVersion>>(Option.none());
    const admission = yield* Effect.scoped(
      admitAfterCheck(
        Effect.gen(function* () {
          if ((yield* Ref.get(desktopState.quitting)) || !(yield* Ref.get(updaterConfiguredRef))) {
            return "refused" as const;
          }
          const state = yield* Ref.get(updateStateRef);
          const activeAction = yield* Ref.get(activeUpdateActionRef);
          if (Option.isSome(activeAction)) {
            return activeAction.value === "check"
              ? ("wait-for-check" as const)
              : ("refused" as const);
          }
          const canDownload =
            state.status === "available" ||
            (state.status === "error" &&
              state.errorContext === "download" &&
              state.availableVersion !== null);
          if (!canDownload || state.availableVersion === null) {
            return "refused" as const;
          }
          const pinned = yield* Ref.get(availablePinRef);
          if (
            Option.isNone(pinned) ||
            pinned.value.version !== state.availableVersion ||
            !isValidOpaquePin(pinned.value.pin)
          ) {
            return "refused" as const;
          }
          if (!(yield* tryStartUpdateAction("download"))) {
            return "refused" as const;
          }
          yield* Ref.set(pinnedRef, pinned);
          return "admitted" as const;
        }),
      ),
    );
    if (admission === "refused") {
      return {
        accepted: false,
        completed: false,
        state: yield* Ref.get(updateStateRef),
      } satisfies DesktopUpdateActionResult;
    }

    const pinned = yield* Ref.get(pinnedRef);
    if (Option.isNone(pinned)) {
      yield* finishUpdateAction("download");
      return {
        accepted: false,
        completed: false,
        state: yield* Ref.get(updateStateRef),
      } satisfies DesktopUpdateActionResult;
    }

    const previousState = yield* Ref.get(updateStateRef);
    return yield* Effect.gen(function* () {
      yield* setState({
        ...reduceDesktopUpdateStateOnDownloadStart(previousState),
        downloadPercent: null,
      });
      yield* logUpdaterInfo("downloading Ultra update", { version: pinned.value.version });

      const response = yield* invokeHelper(
        { action: "app-download", pin: pinned.value.pin },
        ULTRA_DOWNLOAD_TIMEOUT_MS,
      );

      switch (response.status) {
        case "downloaded": {
          if (!isValidVersion(response.version) || !isValidOpaquePin(response.pin)) {
            return yield* new UltraUpdaterExecError({
              action: "app-download",
              exitCode: 0,
              signal: null,
              timedOut: false,
              sanitizedMessage:
                "Ultra updater finished download without a valid version or install pin.",
            });
          }
          const version = response.version.trim();
          const downloadedPin: PinnedVersion = { version, pin: response.pin };
          yield* Ref.set(availablePinRef, Option.some(downloadedPin));
          yield* Ref.set(downloadedPinRef, Option.some(downloadedPin));
          const nextState = yield* updateState((current) => ({
            ...reduceDesktopUpdateStateOnDownloadComplete(current, version),
            message: sanitizeHelperStderr(response.message, response.pin) || null,
          }));
          yield* logUpdaterInfo("Ultra update downloaded", { version });
          return { accepted: true, completed: true, state: nextState };
        }
        case "current": {
          const checkedAt = yield* currentIsoTimestamp;
          yield* Ref.set(availablePinRef, Option.none());
          yield* Ref.set(downloadedPinRef, Option.none());
          const nextState = yield* updateState((current) =>
            reduceDesktopUpdateStateOnNoUpdate({ ...current, downloadedVersion: null }, checkedAt),
          );
          return { accepted: true, completed: false, state: nextState };
        }
        case "available": {
          const fallbackMessage =
            sanitizeHelperStderr(response.message, pinned.value.pin) ||
            "Ultra update download did not complete.";
          if (isValidVersion(response.version) && isValidOpaquePin(response.pin)) {
            yield* Ref.set(
              availablePinRef,
              Option.some({ version: response.version.trim(), pin: response.pin }),
            );
          }
          const nextState = yield* updateState((current) =>
            reduceDesktopUpdateStateOnDownloadFailure(current, fallbackMessage),
          );
          return { accepted: true, completed: false, state: nextState };
        }
        case "queued": {
          return yield* new UltraUpdaterExecError({
            action: "app-download",
            exitCode: 0,
            signal: null,
            timedOut: false,
            sanitizedMessage: "Ultra updater returned unexpected queued status during download.",
          });
        }
      }
    }).pipe(
      Effect.catchTags({
        UltraUpdaterExecError: Effect.fn("desktop.ultraUpdates.handleDownloadFailure")(
          function* (error) {
            const nextState = yield* updateState((current) =>
              reduceDesktopUpdateStateOnDownloadFailure(current, error.message),
            );
            yield* logUpdaterError(error.message, {
              action: error.action,
              exitCode: error.exitCode,
              timedOut: error.timedOut,
            });
            return { accepted: true, completed: false, state: nextState };
          },
        ),
      }),
      Effect.onInterrupt(() =>
        updateState((current) => (current.status === "downloading" ? previousState : current)).pipe(
          Effect.asVoid,
        ),
      ),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        const error = new DesktopUpdates.DesktopUpdateUnexpectedActionError({
          action: "download",
          cause,
        });
        return Effect.gen(function* () {
          const nextState = yield* updateState((current) =>
            reduceDesktopUpdateStateOnDownloadFailure(current, error.message),
          );
          yield* logUpdaterError(error.message, {
            errorTag: error._tag,
            cause: DesktopUpdates.describeUpdateErrorCause(error.cause),
          });
          return { accepted: true, completed: false, state: nextState };
        });
      }),
      Effect.ensuring(finishUpdateAction("download")),
    );
  });

  const installWithExpectedVersion = Effect.fn("desktop.ultraUpdates.install")(function* (
    expectedVersion?: string,
  ) {
    const pinnedRef = yield* Ref.make<Option.Option<PinnedVersion>>(Option.none());
    const admission = yield* Effect.scoped(
      admitAfterCheck(
        Effect.gen(function* () {
          if ((yield* Ref.get(desktopState.quitting)) || !(yield* Ref.get(updaterConfiguredRef))) {
            return "refused" as const;
          }
          const state = yield* Ref.get(updateStateRef);
          const activeAction = yield* Ref.get(activeUpdateActionRef);
          if (Option.isSome(activeAction)) {
            return activeAction.value === "check"
              ? ("wait-for-check" as const)
              : ("refused" as const);
          }
          const hasExpectedDownload =
            state.downloadedVersion !== null &&
            (expectedVersion === undefined || state.downloadedVersion === expectedVersion);
          const hasInstallableState =
            state.status === "downloaded" ||
            (state.status === "error" &&
              (state.errorContext === null || state.errorContext === "install"));
          if (!hasExpectedDownload || !hasInstallableState) {
            return "refused" as const;
          }
          const pinned = yield* Ref.get(downloadedPinRef);
          if (
            Option.isNone(pinned) ||
            pinned.value.version !== state.downloadedVersion ||
            !isValidOpaquePin(pinned.value.pin)
          ) {
            return "refused" as const;
          }
          if (!(yield* tryStartUpdateAction("install"))) {
            return "refused" as const;
          }
          yield* Ref.set(pinnedRef, pinned);
          return "admitted" as const;
        }),
      ),
    );
    if (admission === "refused") {
      return {
        accepted: false,
        completed: false,
        failed: false,
        state: yield* Ref.get(updateStateRef),
      };
    }

    const pinned = yield* Ref.get(pinnedRef);
    if (Option.isNone(pinned)) {
      yield* finishUpdateAction("install");
      return {
        accepted: false,
        completed: false,
        failed: false,
        state: yield* Ref.get(updateStateRef),
      };
    }

    return yield* Effect.gen(function* () {
      yield* logUpdaterInfo("queueing Ultra update install on quit", {
        version: pinned.value.version,
      });
      const response = yield* invokeHelper(
        { action: "app-install", pin: pinned.value.pin },
        ULTRA_INSTALL_TIMEOUT_MS,
      );
      if (response.status !== "queued") {
        return yield* new UltraUpdaterExecError({
          action: "app-install",
          exitCode: 0,
          signal: null,
          timedOut: false,
          sanitizedMessage:
            sanitizeHelperStderr(response.message, pinned.value.pin) ||
            `Ultra updater did not queue install (status: ${response.status}).`,
        });
      }
      if (Option.isNone(electronAppOption)) {
        return yield* new UltraUpdaterExecError({
          action: "app-install",
          exitCode: 0,
          signal: null,
          timedOut: false,
          sanitizedMessage: "ElectronApp is unavailable to complete the update restart.",
        });
      }
      yield* logUpdaterInfo("Ultra update queued; initiating graceful app quit", {
        version: pinned.value.version,
      });
      yield* electronAppOption.value.quit;
      return {
        accepted: true,
        completed: false,
        failed: false,
        state: yield* Ref.get(updateStateRef),
      };
    }).pipe(
      Effect.catchTags({
        UltraUpdaterExecError: Effect.fn("desktop.ultraUpdates.handleInstallFailure")(
          function* (error) {
            yield* finishUpdateAction("install");
            const nextState = yield* updateState((current) =>
              reduceDesktopUpdateStateOnInstallFailure(current, error.message),
            );
            yield* logUpdaterError(error.message, {
              action: error.action,
              exitCode: error.exitCode,
              timedOut: error.timedOut,
            });
            return {
              accepted: true,
              completed: false,
              failed: true,
              state: nextState,
            };
          },
        ),
      }),
      Effect.onInterrupt(() => finishUpdateAction("install")),
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.failCause(cause);
        }
        const error = new DesktopUpdates.DesktopUpdateUnexpectedActionError({
          action: "install",
          cause,
        });
        return Effect.gen(function* () {
          yield* finishUpdateAction("install");
          const nextState = yield* updateState((current) =>
            reduceDesktopUpdateStateOnInstallFailure(current, error.message),
          );
          yield* logUpdaterError(error.message, {
            errorTag: error._tag,
            cause: DesktopUpdates.describeUpdateErrorCause(error.cause),
          });
          return {
            accepted: true,
            completed: false,
            failed: true,
            state: nextState,
          };
        });
      }),
    );
  });

  const pollForUpdates = Effect.fn("desktop.ultraUpdates.pollForUpdates")(function* (
    poller: DesktopUpdates.DesktopUpdatePollerError["poller"],
  ) {
    if (!(yield* checkForUpdates(poller))) return;
    if (!(yield* Ref.get(lastCheckFailedRef))) return;
    yield* Effect.sleep(AUTO_UPDATE_RETRY_DELAY);
    if (yield* Ref.get(lastCheckFailedRef)) {
      yield* checkForUpdates(`${poller}-retry`);
    }
  });

  const forkPoller = (
    poller: DesktopUpdates.DesktopUpdatePollerError["poller"],
    schedule: (poll: Effect.Effect<void>) => Effect.Effect<unknown>,
  ) =>
    schedule(pollForUpdates(poller)).pipe(
      Effect.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Effect.void;
        }
        const error = new DesktopUpdates.DesktopUpdatePollerError({ poller, cause });
        return logUpdaterError(error.message, {
          errorTag: error._tag,
          cause: DesktopUpdates.describeUpdateErrorCause(error.cause),
          poller: error.poller,
        });
      }),
      Effect.forkScoped,
    );

  const startupDelay: Duration.Input = Option.match(config.updateStartupDelayMs, {
    onNone: () => AUTO_UPDATE_STARTUP_DELAY,
    onSome: Duration.millis,
  });

  const startUpdatePollers: Effect.Effect<void, never, Scope.Scope> = Effect.gen(function* () {
    yield* forkPoller("startup", (poll) => Effect.sleep(startupDelay).pipe(Effect.andThen(poll)));
    yield* forkPoller("poll", (poll) =>
      Effect.sleep(AUTO_UPDATE_POLL_INTERVAL).pipe(Effect.andThen(poll), Effect.forever),
    );
    const resumes = yield* Queue.sliding<void>(1);
    yield* powerMonitor.onSimpleEvent("resume", () => {
      Queue.offerUnsafe(resumes, undefined);
    });
    yield* forkPoller("resume", (poll) =>
      Queue.take(resumes).pipe(
        Effect.andThen(Effect.sleep(AUTO_UPDATE_STARTUP_DELAY)),
        Effect.andThen(poll),
        Effect.forever,
      ),
    );
  }).pipe(Effect.withSpan("desktop.ultraUpdates.startPollers"));

  return DesktopUpdates.DesktopUpdates.of({
    getState: Ref.get(updateStateRef),
    installsThroughPatcher: false,
    isActionActive: Ref.get(activeUpdateActionRef).pipe(Effect.map(Option.isSome)),
    isInstallActive: Ref.get(activeUpdateActionRef).pipe(
      Effect.map((action) => Option.isSome(action) && action.value === "install"),
    ),
    subscribe: stateMutex.withPermits(1)(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(stateChanges);
        const latest = yield* Ref.get(updateStateRef);
        return { latest, changes: Stream.fromSubscription(subscription) };
      }),
    ),
    emitState,
    disabledReason: Effect.succeedNone,
    configure: Effect.gen(function* () {
      yield* Ref.set(desktopState.canInstallUpdates, true);
      yield* Ref.set(updaterConfiguredRef, true);
      yield* setState({
        ...createInitialDesktopUpdateState(
          environment.appVersion,
          environment.runtimeInfo,
          "latest",
        ),
        enabled: true,
        status: "idle",
      });
      yield* startUpdatePollers;
    }).pipe(Effect.withSpan("desktop.ultraUpdates.configure")),
    setChannel: Effect.fn("desktop.ultraUpdates.setChannel")(function* (
      channel: DesktopUpdateChannel,
    ) {
      if (channel !== "latest") {
        return yield* new DesktopUpdates.DesktopUpdateChannelManagedError({
          channel,
          policyMessage: STABLE_ONLY_POLICY_MESSAGE,
        });
      }
      return yield* Ref.get(updateStateRef);
    }),
    check: Effect.fn("desktop.ultraUpdates.check")(function* (reason: string) {
      yield* Effect.annotateCurrentSpan({ reason });
      if (!(yield* Ref.get(updaterConfiguredRef))) {
        return {
          checked: false,
          state: yield* Ref.get(updateStateRef),
        } satisfies DesktopUpdateCheckResult;
      }
      const checked = yield* checkForUpdates(reason);
      return {
        checked,
        state: yield* Ref.get(updateStateRef),
      } satisfies DesktopUpdateCheckResult;
    }),
    download: downloadAvailableUpdate(),
    install: installWithExpectedVersion().pipe(
      Effect.map(({ accepted, completed, state }) => ({ accepted, completed, state })),
    ),
    installPrepared: Effect.fn("desktop.ultraUpdates.installPrepared")(function (expectedVersion) {
      return installWithExpectedVersion(expectedVersion);
    }),
  });
});

export const layer = Layer.effect(DesktopUpdates.DesktopUpdates, make);
