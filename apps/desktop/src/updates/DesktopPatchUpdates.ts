// Patch updates on a build made by T3 Patcher, which writes <T3 home>/userdata/patcher/installed.json. Only then
// are the feed's newer versions of the installed patches offered; the patcher's update rebuilds and installs the
// app, quitting it first and opening it again after.
import type {
  DesktopPatchUpdateItem,
  DesktopPatchUpdateState,
  DesktopPatchUpdateStep,
} from "@t3tools/contracts/ipc";
import {
  DesktopPatchUpdateChangeSchema,
  DesktopPatchUpdateStepSchema,
} from "@t3tools/contracts/ipc";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as IpcChannels from "../ipc/channels.ts";

const STARTUP_DELAY = "15 seconds";
const POLL_INTERVAL = "4 hours";
const FEED_TIMEOUT = "20 seconds";
const REPORT_POLL_INTERVAL = "500 millis";

/** <T3 home>/userdata/patcher/installed.json, as the patcher writes it. */
export const InstalledRecord = Schema.Struct({
  t3Version: Schema.String,
  patches: Schema.Array(Schema.Struct({ id: Schema.String, version: Schema.Number })),
  installedAt: Schema.String,
  feed: Schema.String,
  /** Every patch repository's feed, in the patcher's order; missing from older patchers, which have only `feed`. */
  feeds: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Missing when the patcher was installed without a command to update it: update from the command line. */
  update: Schema.optionalKey(
    Schema.Struct({
      command: Schema.NonEmptyArray(Schema.String),
      cwd: Schema.String,
      /** The PATH the patcher ran with, which the command runs with. */
      path: Schema.String,
    }),
  ),
});
export type InstalledRecord = typeof InstalledRecord.Type;

/** patches/index.json on the patcher's main branch. */
export const PatchFeed = Schema.Struct({
  patches: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      summary: Schema.String,
      version: Schema.Number,
    }),
  ),
});
export type PatchFeed = typeof PatchFeed.Type;

/** <userdata>/stack.json: which patches are explicitly turned on or off on this machine. */
const SavedStack = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ id: Schema.String, enabled: Schema.Boolean })),
});

/** <userdata>/last-run.json: the patcher's report of its run, rewritten as each step changes. */
const RunReport = Schema.Struct({
  version: Schema.String,
  install: Schema.Boolean,
  updating: Schema.optionalKey(Schema.Array(DesktopPatchUpdateChangeSchema)),
  steps: Schema.Array(DesktopPatchUpdateStepSchema),
});
const decodeInstalledRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(InstalledRecord));
const decodeSavedStack = Schema.decodeUnknownEffect(Schema.fromJsonString(SavedStack));
/** <userdata>/feeds.json: the feeds of the patch repositories that are on now, saved by the patcher as they change. */
const SavedFeeds = Schema.Struct({ feeds: Schema.Array(Schema.String) });
const decodeSavedFeeds = Schema.decodeUnknownEffect(Schema.fromJsonString(SavedFeeds));
const decodeRunReport = Schema.decodeUnknownEffect(Schema.fromJsonString(RunReport));

export class PatcherLaunchError extends Schema.TaggedError<PatcherLaunchError>()(
  "PatcherLaunchError",
  { command: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not start T3 Patcher (${this.command}).`;
  }
}

/** Starts the patcher's update so it outlives this app: the patcher quits the app before replacing it. */
export class PatcherLauncher extends Context.Service<
  PatcherLauncher,
  {
    /**
     * Starts `command` with `args` in `cwd` and `path` as its PATH, its output appended to `log`; `exited` waits for
     * its exit code.
     */
    readonly launch: (input: {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string;
      readonly path: string;
      readonly log: string;
    }) => Effect.Effect<{ readonly exited: Effect.Effect<number> }, PatcherLaunchError>;
  }
>()("@t3tools/desktop/updates/DesktopPatchUpdates/PatcherLauncher") {}

/**
 * A detached process in its own scope that nothing closes, so the app's shutdown never kills it. `/bin/sh` appends
 * its output to the log and execs it.
 */
export const layerPatcherLauncher = Layer.effect(
  PatcherLauncher,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return PatcherLauncher.of({
      launch: Effect.fn("desktop.patchUpdates.launch")(function* (input) {
        const outliving = yield* Scope.make();
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(
              "/bin/sh",
              [
                "-c",
                'log=$1; shift; exec "$@" >>"$log" 2>&1',
                "sh",
                input.log,
                input.command,
                ...input.args,
              ],
              {
                cwd: input.cwd,
                // The PATH the patcher ran with: this app's own (from Finder, /usr/bin:/bin) lacks its tools.
                env: { PATH: input.path },
                extendEnv: true,
                detached: true,
                stdin: "ignore",
                stdout: "ignore",
                stderr: "ignore",
              },
            ),
          )
          .pipe(
            Scope.provide(outliving),
            Effect.mapError((cause) => new PatcherLaunchError({ command: input.command, cause })),
          );
        return { exited: handle.exitCode.pipe(Effect.orElseSucceed(() => -1)) };
      }),
    });
  }),
);

export class DesktopPatchUpdates extends Context.Service<
  DesktopPatchUpdates,
  {
    /** The patcher's installed record: present only on a patched build. */
    readonly installed: Option.Option<InstalledRecord>;
    readonly getState: Effect.Effect<DesktopPatchUpdateState>;
    /** Starts the feed checks: 15 seconds after start, then every 4 hours, as for app updates. */
    readonly configure: Effect.Effect<void, never, Scope.Scope>;
    readonly check: (reason: string) => Effect.Effect<DesktopPatchUpdateState>;
    /**
     * Runs the patcher's update for every patch update, and for T3 Code `t3Version` when given. Refused (not
     * accepted) on an unpatched build; accepted without starting another while one runs.
     */
    readonly run: (options: {
      readonly t3Version: string | null;
    }) => Effect.Effect<{ readonly accepted: boolean; readonly state: DesktopPatchUpdateState }>;
  }
>()("@t3tools/desktop/updates/DesktopPatchUpdates") {}

const { logInfo, logWarning } = DesktopObservability.makeComponentLogger("desktop-patch-updates");

/** Without an update command in the installed record, the popover says to run this instead. */
export const COMMAND_LINE_UPDATE = "python3 scripts/patcher.py update";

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

/** The feeds of several patch repositories as one: where two list a patch of the same id, the first's is kept. */
function mergedFeed(feeds: ReadonlyArray<PatchFeed>): PatchFeed {
  const seen = new Set<string>();
  return {
    patches: feeds.flatMap((feed) =>
      feed.patches.filter((entry) => {
        if (seen.has(entry.id)) return false;
        seen.add(entry.id);
        return true;
      }),
    ),
  };
}

/**
 * The feeds a check reads, in order: the one the env names, else the patcher's feeds.json (the repositories on now),
 * else every feed the record lists (or its one `feed`, from older patchers). "" stands for a repository with no feed:
 * it keeps its place, as a feed that can't be read. None when no repository has a feed.
 */
function feedUrlsOf(
  record: InstalledRecord,
  override: Option.Option<string>,
  saved: Option.Option<ReadonlyArray<string>>,
): ReadonlyArray<string> {
  const urls = Option.match(override, {
    onNone: () => Option.getOrElse(saved, () => record.feeds ?? [record.feed]),
    onSome: (url) => [url],
  });
  return urls.some((url) => url !== "") ? urls : [];
}

/**
 * Newer versions of installed patches, plus newly published patches not yet installed, except any patch explicitly
 * turned off in `stack.json`.
 */
function patchUpdatesFrom(
  installed: InstalledRecord,
  feed: PatchFeed,
  disabled: ReadonlySet<string> = new Set(),
): ReadonlyArray<DesktopPatchUpdateItem> {
  const installedIds = new Set(installed.patches.map((patch) => patch.id));
  const bumped = installed.patches.flatMap((patch) => {
    if (disabled.has(patch.id)) return [];
    const published = feed.patches.find((entry) => entry.id === patch.id);
    return published !== undefined && published.version > patch.version
      ? [
          {
            id: patch.id,
            title: published.title,
            installedVersion: patch.version,
            availableVersion: published.version,
          },
        ]
      : [];
  });
  const added = feed.patches
    .filter((entry) => !installedIds.has(entry.id) && !disabled.has(entry.id))
    .map((published) => ({
      id: published.id,
      title: published.title,
      installedVersion: null,
      availableVersion: published.version,
    }));
  return [...bumped, ...added];
}

/** The arguments the update runs with: the record's command, the T3 Code version to build, and this app's pid. */
function patcherUpdateArgs(
  command: ReadonlyArray<string>,
  t3Version: string | null,
  pid: number,
): ReadonlyArray<string> {
  return [
    ...command.slice(1),
    ...(t3Version === null ? [] : ["--t3", t3Version]),
    "--relaunch",
    String(pid),
  ];
}

/** The last `count` lines of `text` with something on them, joined. */
function lastLines(text: string, count: number): string {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .slice(-count)
    .join("\n");
}

/** "failed at <step>: <note>", or null while no step has failed. */
function failedStepMessage(steps: ReadonlyArray<DesktopPatchUpdateStep>): string | null {
  const failed = steps.find((step) => step.status === "failed");
  return failed === undefined ? null : `failed at ${failed.name}: ${failed.note}`;
}

const make = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = yield* HttpClient.HttpClient;
  const launcher = yield* PatcherLauncher;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const path = environment.path;

  const userdata = path.join(environment.baseDir, "userdata", "patcher");
  const installed = yield* fileSystem
    .readFileString(path.join(userdata, "installed.json"))
    .pipe(Effect.flatMap(decodeInstalledRecord), Effect.option);
  const reportPath = path.join(userdata, "last-run.json");
  const logPath = path.join(userdata, "update.log");

  const initial: DesktopPatchUpdateState = Option.isNone(installed)
    ? disabledPatchUpdateState
    : config.disableAutoUpdate
      ? {
          ...disabledPatchUpdateState,
          message: "Patch updates are disabled by the T3CODE_DISABLE_AUTO_UPDATE setting.",
        }
      : {
          ...disabledPatchUpdateState,
          status: "idle",
          runnable: installed.value.update !== undefined,
        };
  // The state, and its generation: each update run and each check starts a new one, and a check started in an earlier
  // one is out of date when it ends (only the latest check's result stands). One Ref, so a run's reservation and a check's start or result are each one atomic step.
  const core = yield* Ref.make({ state: initial, generation: 0 });
  const getState = Ref.get(core).pipe(Effect.map(({ state }) => state));
  const publish = (state: DesktopPatchUpdateState) =>
    electronWindow.sendAll(IpcChannels.PATCH_UPDATE_STATE_CHANNEL, state);
  const setState = (state: DesktopPatchUpdateState) =>
    Ref.update(core, (held) => ({ ...held, state })).pipe(Effect.andThen(publish(state)));
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const check = Effect.fn("desktop.patchUpdates.check")(function* (reason: string) {
    if (Option.isNone(installed)) return yield* getState;
    const saved = yield* fileSystem.readFileString(path.join(userdata, "feeds.json")).pipe(
      Effect.flatMap(decodeSavedFeeds),
      Effect.map((file) => file.feeds),
      Effect.option,
    );
    const feedUrls = feedUrlsOf(installed.value, config.patchUpdateFeed, saved);
    if (feedUrls.length === 0) {
      // No repository to check: offers from an earlier check no longer stand.
      const cleared = yield* Ref.modify(core, (held) => {
        if (held.state.status === "disabled" || held.state.status === "updating")
          return [undefined, held];
        const generation = held.generation + 1;
        if (held.state.updates.length === 0) return [undefined, { ...held, generation }];
        const state: DesktopPatchUpdateState = { ...held.state, status: "idle", updates: [] };
        return [state, { state, generation }];
      });
      if (cleared !== undefined) yield* publish(cleared);
      return yield* getState;
    }
    // Not while a run is reserved or going; otherwise "checking", in this generation.
    const started = yield* Ref.modify(core, (held) => {
      if (held.state.status === "disabled" || held.state.status === "updating")
        return [undefined, held];
      const checking: DesktopPatchUpdateState = { ...held.state, status: "checking" };
      const generation = held.generation + 1;
      return [
        { generation, state: checking },
        { state: checking, generation },
      ];
    });
    if (started === undefined) return yield* getState;
    yield* publish(started.state);
    yield* logInfo("checking for patch updates", { reason });
    // Every repository's feed, in order. Once one can't be read, the later ones are left out too: a patch the unread
    // one also lists would be installed from it, so a later feed's version of it can't be offered.
    const results = yield* Effect.forEach(
      feedUrls,
      (url) =>
        url === ""
          ? Effect.succeed(Option.none<PatchFeed>())
          : httpClient
              .get(url)
              .pipe(
                Effect.flatMap(HttpClientResponse.filterStatusOk),
                Effect.flatMap(HttpClientResponse.schemaBodyJson(PatchFeed)),
                Effect.timeout(FEED_TIMEOUT),
                Effect.option,
              ),
      { concurrency: "unbounded" },
    );
    const unread = results.findIndex(Option.isNone);
    const read = (unread === -1 ? results : results.slice(0, unread)).flatMap((each) =>
      Option.isSome(each) ? [each.value] : [],
    );
    const checkedAt = yield* now;
    for (const [index, each] of results.entries()) {
      if (Option.isNone(each) && feedUrls[index] !== "")
        yield* logWarning("could not read the patch update feed", {
          reason,
          feed: feedUrls[index],
        });
    }
    const fetched = read.length === 0 ? undefined : mergedFeed(read);
    const disabled = yield* fileSystem.readFileString(path.join(userdata, "stack.json")).pipe(
      Effect.flatMap(decodeSavedStack),
      Effect.map(
        (stack) =>
          new Set(stack.entries.filter((entry) => !entry.enabled).map((entry) => entry.id)),
      ),
      Effect.orElseSucceed(() => new Set<string>()),
    );
    const record = installed.value;
    const result = (current: DesktopPatchUpdateState): DesktopPatchUpdateState => {
      if (fetched === undefined) {
        return {
          ...current,
          status: "error",
          updates: [],
          message: "Could not check for patch updates.",
          errorContext: "check",
          checkedAt,
        };
      }
      const updates = patchUpdatesFrom(record, fetched, disabled);
      return {
        ...current,
        status: updates.length > 0 ? "available" : "up-to-date",
        updates,
        message: null,
        errorContext: null,
        checkedAt,
      };
    };
    // Published only if no run or other check started since this check did: their state stands.
    const next = yield* Ref.modify(core, (held) => {
      if (held.generation !== started.generation) return [undefined, held];
      const checked = result(held.state);
      return [checked, { ...held, state: checked }];
    });
    if (next === undefined) return yield* getState;
    yield* publish(next);
    return next;
  });

  /** Follows the patcher's run report until the process exits, showing each step. */
  const follow = Effect.fn("desktop.patchUpdates.follow")(function* (
    before: Option.Option<string>,
    exited: Effect.Effect<number>,
  ) {
    const seen = yield* Ref.make(before);
    const readReport = Effect.gen(function* () {
      const text = yield* fileSystem.readFileString(reportPath).pipe(Effect.option);
      if (Option.isNone(text)) return;
      // The report still there from an earlier run isn't this one's.
      const previous = yield* Ref.getAndSet(seen, text);
      if (Option.isSome(previous) && previous.value === text.value) return;
      const report = yield* decodeRunReport(text.value).pipe(Effect.option);
      if (Option.isNone(report)) return;
      const message = failedStepMessage(report.value.steps);
      const state = yield* getState;
      yield* setState({
        ...state,
        steps: report.value.steps,
        changes: report.value.updating ?? state.changes,
        ...(message === null ? {} : { status: "error", message, errorContext: "update" }),
      });
    });
    const code = yield* Effect.raceFirst(
      exited,
      readReport.pipe(Effect.andThen(Effect.sleep(REPORT_POLL_INTERVAL)), Effect.forever),
    );
    yield* readReport;
    const state = yield* getState;
    if (state.status !== "updating") return;
    if (code === 0) {
      yield* setState({ ...state, status: "up-to-date", updates: [], message: null });
      return;
    }
    // No step failed, so the patcher stopped before or outside its run (e.g. the cache drive isn't mounted): its log
    // says why.
    const log = yield* fileSystem.readFileString(logPath).pipe(
      Effect.map((text) => lastLines(text, 5)),
      Effect.orElseSucceed(() => ""),
    );
    yield* setState({
      ...state,
      status: "error",
      message: `T3 Patcher stopped (exit ${code}) before finishing${log === "" ? "." : `: ${log}`}`,
      errorContext: "update",
    });
  });

  const run = Effect.fn("desktop.patchUpdates.run")(function* (options: {
    readonly t3Version: string | null;
  }) {
    const state = yield* getState;
    if (Option.isNone(installed)) return { accepted: false, state };
    const update = installed.value.update;
    if (update === undefined) {
      const refused: DesktopPatchUpdateState = {
        ...state,
        message: `This build updates from the command line: ${COMMAND_LINE_UPDATE}`,
      };
      return { accepted: false, state: refused };
    }
    // Reserve the run before any I/O, in one step: a new generation and "updating", with no steps yet. Checks are
    // refused from here on, and one already going can't publish.
    const updating = yield* Ref.modify(core, (held) => {
      if (held.state.status === "updating") return [undefined, held];
      const reserved: DesktopPatchUpdateState = {
        ...held.state,
        status: "updating",
        t3Version: options.t3Version,
        changes: null,
        steps: [],
        message: null,
        errorContext: null,
        logPath,
      };
      return [reserved, { state: reserved, generation: held.generation + 1 }];
    });
    if (updating === undefined) return { accepted: true, state: yield* getState };
    yield* publish(updating);
    const before = yield* fileSystem.readFileString(reportPath).pipe(Effect.option);
    yield* fileSystem.makeDirectory(userdata, { recursive: true }).pipe(Effect.ignore);
    const launched = yield* launcher
      .launch({
        command: update.command[0],
        args: patcherUpdateArgs(update.command, options.t3Version, process.pid),
        cwd: update.cwd,
        path: update.path,
        log: logPath,
      })
      .pipe(Effect.result);
    if (launched._tag === "Failure") {
      const failed: DesktopPatchUpdateState = {
        ...updating,
        status: "error",
        message: launched.failure.message,
        errorContext: "update",
        logPath,
      };
      yield* setState(failed);
      return { accepted: false, state: failed };
    }
    yield* logInfo("started the patcher's update", { t3Version: options.t3Version ?? "unchanged" });
    yield* follow(before, launched.success.exited).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : logWarning("lost track of the patcher's update"),
      ),
      Effect.forkDetach,
    );
    return { accepted: true, state: updating };
  });

  const startupDelay: Duration.Input = Option.match(config.updateStartupDelayMs, {
    onNone: () => STARTUP_DELAY,
    onSome: Duration.millis,
  });

  return DesktopPatchUpdates.of({
    installed,
    getState,
    configure: Effect.gen(function* () {
      const state = yield* getState;
      if (state.status === "disabled") return;
      yield* Effect.sleep(startupDelay).pipe(
        Effect.andThen(check("startup")),
        Effect.andThen(
          Effect.sleep(POLL_INTERVAL).pipe(Effect.andThen(check("poll")), Effect.forever),
        ),
        Effect.forkScoped,
      );
    }),
    check,
    run,
  });
});

export const layer = Layer.effect(DesktopPatchUpdates, make);
