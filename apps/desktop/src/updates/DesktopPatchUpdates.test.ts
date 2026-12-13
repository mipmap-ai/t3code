import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopPatchUpdateState, DesktopPatchUpdateStep } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopPatchUpdates from "./DesktopPatchUpdates.ts";

const FEED = "https://raw.githubusercontent.com/BrettHamlin/t3-patcher/main/patches/index.json";
const HOME = "/t3-home";
const USERDATA = `${HOME}/userdata/patcher`;
const REPORT = `${USERDATA}/last-run.json`;
const LOG = `${USERDATA}/update.log`;

const installedRecord: DesktopPatchUpdates.InstalledRecord = {
  t3Version: "0.1.11",
  patches: [
    { id: "journey-kit", version: 1 },
    { id: "picks", version: 1 },
  ],
  installedAt: "2026-11-24T10:00:00.000Z",
  feed: FEED,
  update: {
    command: [
      "/opt/homebrew/bin/python3",
      "/repo/scripts/patcher.py",
      "update",
      "--userdata",
      "/u",
    ],
    cwd: "/repo",
    path: "/repo/node_modules/.bin:/opt/homebrew/bin:/usr/bin:/bin",
  },
};

const feedOf = (versions: Record<string, number>) => ({
  patches: Object.entries(versions).map(([id, version]) => ({
    id,
    title: `Title ${id}`,
    summary: `Summary ${id}`,
    version,
  })),
});

interface Launch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly path: string;
  readonly log: string;
}

const idle: DesktopPatchUpdateState = {
  status: "idle",
  updates: [],
  runnable: true,
  t3Version: null,
  changes: null,
  steps: [],
  message: null,
  errorContext: null,
  logPath: null,
  checkedAt: null,
};

/** A T3 home in memory, with `installed` as the patcher's record, and fakes for the feed and the launch. */
const setup = Effect.fn("setup")(function* (options: {
  readonly installed?: DesktopPatchUpdates.InstalledRecord;
  readonly stack?: {
    readonly entries: ReadonlyArray<{ readonly id: string; readonly enabled: boolean }>;
  };
  /** The patcher's feeds.json: the feeds of the patch repositories that are on now. */
  readonly feeds?: ReadonlyArray<string>;
  /** The response for each feed URL read. */
  readonly feed?: (url: string) => Response;
  /** When given, reading the feed waits for it. */
  readonly feedGate?: Deferred.Deferred<void>;
  /** The patcher can't be started. */
  readonly launchFails?: boolean;
  /** When given, starting the patcher waits for it. */
  readonly launchGate?: Deferred.Deferred<void>;
  readonly env?: Record<string, string>;
}) {
  const files = new Map<string, string>();
  if (options.installed !== undefined) {
    files.set(`${USERDATA}/installed.json`, JSON.stringify(options.installed));
  }
  if (options.stack !== undefined) {
    files.set(`${USERDATA}/stack.json`, JSON.stringify(options.stack));
  }
  if (options.feeds !== undefined) {
    files.set(`${USERDATA}/feeds.json`, JSON.stringify({ feeds: options.feeds }));
  }
  const fetched: string[] = [];
  const launches: Launch[] = [];
  const sent: DesktopPatchUpdateState[] = [];
  const exit = yield* Deferred.make<number>();
  const env = { T3CODE_HOME: HOME, ...options.env };
  const layer = DesktopPatchUpdates.layer.pipe(
    Layer.provide(
      FileSystem.layerNoop({
        readFileString: (path) => {
          const text = files.get(path);
          return text === undefined
            ? Effect.fail(
                PlatformError.systemError({
                  module: "FileSystem",
                  method: "readFileString",
                  _tag: "NotFound",
                  pathOrDescriptor: path,
                }),
              )
            : Effect.succeed(text);
        },
        makeDirectory: () => Effect.void,
      }),
    ),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          (options.feedGate === undefined ? Effect.void : Deferred.await(options.feedGate)).pipe(
            Effect.andThen(
              Effect.sync(() => {
                fetched.push(request.url);
                return HttpClientResponse.fromWeb(
                  request,
                  options.feed?.(request.url) ??
                    Response.json(feedOf({ "journey-kit": 1, picks: 1 })),
                );
              }),
            ),
          ),
        ),
      ),
    ),
    Layer.provide(
      Layer.succeed(DesktopPatchUpdates.PatcherLauncher, {
        launch: (input) =>
          options.launchFails === true
            ? Effect.fail(
                new DesktopPatchUpdates.PatcherLaunchError({
                  command: input.command,
                  cause: "ENOENT",
                }),
              )
            : (options.launchGate === undefined
                ? Effect.void
                : Deferred.await(options.launchGate)
              ).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    launches.push(input);
                    return { exited: Deferred.await(exit) };
                  }),
                ),
              ),
      }),
    ),
    Layer.provide(
      Layer.succeed(ElectronWindow.ElectronWindow, {
        create: () => Effect.die("unexpected window creation"),
        main: Effect.die("unexpected main window read"),
        currentMainOrFirst: Effect.die("unexpected current window read"),
        focusedMainOrFirst: Effect.die("unexpected focused window read"),
        setMain: () => Effect.void,
        clearMain: () => Effect.void,
        prepareReveal: () => Effect.succeed(false),
        reveal: () => Effect.void,
        sendAll: (_channel, state) =>
          Effect.sync(() => {
            sent.push(state as DesktopPatchUpdateState);
          }),
        destroyAll: Effect.void,
        syncAllAppearance: () => Effect.void,
      }),
    ),
    Layer.provide(
      DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: HOME,
        platform: "darwin",
        processArch: "arm64",
        appVersion: "0.1.11",
        appPath: "/repo",
        isPackaged: true,
        resourcesPath: "/missing/resources",
        runningUnderArm64Translation: false,
      }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest(env)))),
    ),
    Layer.provide(DesktopConfig.layerTest(env)),
  );
  const service = yield* DesktopPatchUpdates.DesktopPatchUpdates.pipe(Effect.provide(layer));
  const writeReport = (report: unknown) => files.set(REPORT, JSON.stringify(report));
  const writeLog = (text: string) => files.set(LOG, text);
  /** Lets the report follower read once more, and run what that wakes. */
  const poll = TestClock.adjust("500 millis").pipe(Effect.andThen(Effect.yieldNow));
  return { service, fetched, launches, sent, exit, writeReport, writeLog, poll };
});

const withoutTime = (state: DesktopPatchUpdateState): DesktopPatchUpdateState => ({
  ...state,
  checkedAt: null,
});

const step = (
  kind: string,
  name: string,
  status: DesktopPatchUpdateStep["status"],
  note = "",
): DesktopPatchUpdateStep => ({
  kind,
  name,
  status,
  note,
});

describe("DesktopPatchUpdates", () => {
  it.effect("is off on a build the patcher didn't install: no record, nothing checked or run", () =>
    Effect.gen(function* () {
      const { service, fetched, launches } = yield* setup({});
      const checked = yield* service.check("web-ui");
      const ran = yield* service.run({ t3Version: "0.1.12" });
      assert.deepStrictEqual(
        { installed: service.installed, checked, ran: ran.accepted, fetched, launches },
        {
          installed: Option.none(),
          checked: { ...idle, status: "disabled", runnable: false },
          ran: false,
          fetched: [],
          launches: [],
        },
      );
    }),
  );

  it.effect(
    "offers newer versions of installed patches and brand-new published patches, skipping any disabled in stack.json",
    () =>
      Effect.gen(function* () {
        const { service, fetched, sent } = yield* setup({
          installed: installedRecord,
          stack: {
            entries: [
              { id: "journey-kit", enabled: true },
              { id: "picks", enabled: true },
              { id: "turned-off", enabled: false },
            ],
          },
          feed: () =>
            Response.json(feedOf({ "journey-kit": 1, picks: 2, "brand-new": 1, "turned-off": 5 })),
        });
        const checked = yield* service.check("web-ui");
        const offered: DesktopPatchUpdateState = {
          ...idle,
          status: "available",
          updates: [
            { id: "picks", title: "Title picks", installedVersion: 1, availableVersion: 2 },
            {
              id: "brand-new",
              title: "Title brand-new",
              installedVersion: null,
              availableVersion: 1,
            },
          ],
        };
        assert.deepStrictEqual(
          {
            installed: service.installed,
            checked: withoutTime(checked),
            sent: sent.map(withoutTime),
            fetched,
          },
          {
            installed: Option.some(installedRecord),
            checked: offered,
            sent: [{ ...idle, status: "checking" }, offered],
            fetched: [FEED],
          },
        );
        assert.isTrue(checked.checkedAt !== null && !Number.isNaN(Date.parse(checked.checkedAt)));
      }),
  );

  it.effect(
    "is up to date when the feed has no newer versions, and reads the feed the env names",
    () =>
      Effect.gen(function* () {
        const { service, fetched } = yield* setup({
          installed: installedRecord,
          env: { T3CODE_PATCH_UPDATE_FEED: "http://127.0.0.1:9/index.json" },
        });
        const checked = yield* service.check("web-ui");
        assert.deepStrictEqual(
          { checked: withoutTime(checked), fetched },
          {
            checked: { ...idle, status: "up-to-date" },
            fetched: ["http://127.0.0.1:9/index.json"],
          },
        );
      }),
  );

  it.effect(
    "reads every patch repository's feed, from feeds.json before the record: the first's version wins a patch two list, and the env's feed replaces them all",
    () =>
      Effect.gen(function* () {
        const OTHER = "https://raw.githubusercontent.com/alice/patches/dev/patches/index.json";
        const feeds = (url: string) =>
          Response.json(
            url === FEED
              ? feedOf({ "journey-kit": 1, picks: 2 })
              : feedOf({ picks: 9, "alice-only": 3 }),
          );
        const both = yield* setup({
          installed: { ...installedRecord, feeds: [FEED, OTHER] },
          feed: feeds,
        });
        const overridden = yield* setup({
          installed: { ...installedRecord, feeds: [FEED, OTHER] },
          feed: feeds,
          env: { T3CODE_PATCH_UPDATE_FEED: OTHER },
        });
        const current = yield* setup({
          installed: { ...installedRecord, feeds: [FEED] },
          feeds: [OTHER, FEED],
          feed: feeds,
        });
        const none = yield* setup({ installed: { ...installedRecord, feed: "", feeds: [] } });
        assert.deepStrictEqual(
          {
            both: withoutTime(yield* both.service.check("web-ui")),
            bothFetched: both.fetched,
            overridden: withoutTime(yield* overridden.service.check("web-ui")).updates,
            overriddenFetched: overridden.fetched,
            current: withoutTime(yield* current.service.check("web-ui")).updates,
            currentFetched: current.fetched,
            none: yield* none.service.check("web-ui"),
            noneFetched: none.fetched,
          },
          {
            both: {
              ...idle,
              status: "available",
              updates: [
                { id: "picks", title: "Title picks", installedVersion: 1, availableVersion: 2 },
                {
                  id: "alice-only",
                  title: "Title alice-only",
                  installedVersion: null,
                  availableVersion: 3,
                },
              ],
            },
            bothFetched: [FEED, OTHER],
            overridden: [
              { id: "picks", title: "Title picks", installedVersion: 1, availableVersion: 9 },
              {
                id: "alice-only",
                title: "Title alice-only",
                installedVersion: null,
                availableVersion: 3,
              },
            ],
            overriddenFetched: [OTHER],
            current: [
              { id: "picks", title: "Title picks", installedVersion: 1, availableVersion: 9 },
              {
                id: "alice-only",
                title: "Title alice-only",
                installedVersion: null,
                availableVersion: 3,
              },
            ],
            currentFetched: [OTHER, FEED],
            none: idle,
            noneFetched: [],
          },
        );
      }),
  );

  it.effect(
    "leaves out a feed it can't read, or a repository's with no feed, and every later one, and fails the check when the first can't be read",
    () =>
      Effect.gen(function* () {
        const OTHER = "https://raw.githubusercontent.com/alice/patches/dev/patches/index.json";
        const LATER = "https://raw.githubusercontent.com/bob/patches/main/patches/index.json";
        const oneDown = yield* setup({
          installed: { ...installedRecord, feeds: [FEED, OTHER, LATER] },
          feed: (url) =>
            url === OTHER
              ? new Response("nope", { status: 500 })
              : url === FEED
                ? Response.json(feedOf({ "journey-kit": 2, picks: 1 }))
                : Response.json(feedOf({ picks: 7 })),
        });
        const feedless = yield* setup({
          installed: { ...installedRecord, feeds: [FEED, "", LATER] },
          feed: (url) =>
            url === FEED
              ? Response.json(feedOf({ "journey-kit": 2, picks: 1 }))
              : Response.json(feedOf({ picks: 7 })),
        });
        const firstDown = yield* setup({
          installed: { ...installedRecord, feeds: [FEED, OTHER] },
          feed: (url) =>
            url === FEED
              ? new Response("nope", { status: 500 })
              : Response.json(feedOf({ "journey-kit": 2, picks: 1 })),
        });
        assert.deepStrictEqual(
          [
            withoutTime(yield* oneDown.service.check("web-ui")),
            withoutTime(yield* feedless.service.check("web-ui")),
            feedless.fetched,
            withoutTime(yield* firstDown.service.check("web-ui")),
          ],
          [
            {
              ...idle,
              status: "available",
              updates: [
                {
                  id: "journey-kit",
                  title: "Title journey-kit",
                  installedVersion: 1,
                  availableVersion: 2,
                },
              ],
            },
            {
              ...idle,
              status: "available",
              updates: [
                {
                  id: "journey-kit",
                  title: "Title journey-kit",
                  installedVersion: 1,
                  availableVersion: 2,
                },
              ],
            },
            [FEED, LATER],
            {
              ...idle,
              status: "error",
              message: "Could not check for patch updates.",
              errorContext: "check",
            },
          ],
        );
      }),
  );

  it.effect("shows a feed that fails or isn't a feed as a quiet check error", () =>
    Effect.gen(function* () {
      const failing = yield* setup({
        installed: installedRecord,
        feed: () => new Response("nope", { status: 500 }),
      });
      const malformed = yield* setup({
        installed: installedRecord,
        feed: () => Response.json({ patches: "no" }),
      });
      const checkError: DesktopPatchUpdateState = {
        ...idle,
        status: "error",
        message: "Could not check for patch updates.",
        errorContext: "check",
      };
      assert.deepStrictEqual(
        [
          withoutTime(yield* failing.service.check("web-ui")),
          withoutTime(yield* malformed.service.check("web-ui")),
        ],
        [checkError, checkError],
      );
    }),
  );

  it.effect("checks 15 seconds after start, then every 4 hours", () =>
    Effect.gen(function* () {
      const { service, fetched } = yield* setup({ installed: installedRecord });
      yield* service.configure;
      const counts = [fetched.length];
      yield* TestClock.adjust("15 seconds");
      counts.push(fetched.length);
      yield* TestClock.adjust("4 hours");
      counts.push(fetched.length);
      assert.deepStrictEqual(counts, [0, 1, 2]);
    }).pipe(Effect.scoped),
  );

  it.effect("stays off when auto-update checks are disabled", () =>
    Effect.gen(function* () {
      const { service, fetched } = yield* setup({
        installed: installedRecord,
        env: { T3CODE_DISABLE_AUTO_UPDATE: "true" },
      });
      yield* service.configure;
      yield* TestClock.adjust("15 seconds");
      assert.deepStrictEqual(
        { state: yield* service.getState, fetched },
        {
          state: {
            ...idle,
            status: "disabled",
            runnable: false,
            message: "Patch updates are disabled by the T3CODE_DISABLE_AUTO_UPDATE setting.",
          },
          fetched: [],
        },
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "runs the record's update command with the T3 version and its pid, and shows the report's steps until it passes",
    () =>
      Effect.gen(function* () {
        const { service, launches, exit, writeReport, poll } = yield* setup({
          installed: installedRecord,
          feed: () => Response.json(feedOf({ "journey-kit": 2, picks: 1 })),
        });
        writeReport({ version: "0.1.10", install: true, steps: [step("source", "old", "passed")] });
        yield* service.check("web-ui");
        const ran = yield* service.run({ t3Version: "0.1.12" });
        const again = yield* service.run({ t3Version: null });
        const updates = [
          {
            id: "journey-kit",
            title: "Title journey-kit",
            installedVersion: 1,
            availableVersion: 2,
          },
        ];
        const updating: DesktopPatchUpdateState = {
          ...idle,
          status: "updating",
          updates,
          t3Version: "0.1.12",
          logPath: LOG,
        };
        assert.deepStrictEqual(
          { ran: { ...ran, state: withoutTime(ran.state) }, again: again.accepted, launches },
          {
            ran: { accepted: true, state: updating },
            again: true,
            launches: [
              {
                command: "/opt/homebrew/bin/python3",
                args: [
                  "/repo/scripts/patcher.py",
                  "update",
                  "--userdata",
                  "/u",
                  "--t3",
                  "0.1.12",
                  "--relaunch",
                  String(process.pid),
                ],
                cwd: "/repo",
                path: "/repo/node_modules/.bin:/opt/homebrew/bin:/usr/bin:/bin",
                log: LOG,
              },
            ],
          },
        );

        // The report left by an earlier run isn't this one's.
        yield* poll;
        yield* poll;
        const unchanged = withoutTime(yield* service.getState);
        const running = [
          step("pull", "patches", "passed", "abc → def"),
          step("build", "app", "running"),
        ];
        writeReport({ version: "0.1.12", install: true, steps: running });
        yield* poll;
        const following = withoutTime(yield* service.getState);
        const done = [step("pull", "patches", "passed"), step("install", "install", "passed")];
        writeReport({ version: "0.1.12", install: true, steps: done });
        yield* Deferred.succeed(exit, 0);
        yield* Effect.yieldNow;
        assert.deepStrictEqual(
          { unchanged, following, finished: withoutTime(yield* service.getState) },
          {
            unchanged: updating,
            following: { ...updating, steps: running },
            finished: { ...updating, status: "up-to-date", updates: [], steps: done },
          },
        );
      }),
  );

  it.effect("shows the failed step and the log when the update fails", () =>
    Effect.gen(function* () {
      const { service, launches, exit, writeReport, poll } = yield* setup({
        installed: installedRecord,
      });
      yield* service.run({ t3Version: null });
      const steps = [
        step("pull", "patches", "passed"),
        step("build", "app", "failed", "app failed (exit 1; log /w/logs/app.log): boom"),
        step("install", "install", "skipped"),
      ];
      writeReport({ version: "0.1.11", install: true, steps });
      yield* poll;
      const failed = withoutTime(yield* service.getState);
      yield* Deferred.succeed(exit, 1);
      yield* Effect.yieldNow;
      const shown: DesktopPatchUpdateState = {
        ...idle,
        status: "error",
        steps,
        message: "failed at app: app failed (exit 1; log /w/logs/app.log): boom",
        errorContext: "update",
        logPath: LOG,
      };
      assert.deepStrictEqual(
        {
          failed,
          afterExit: withoutTime(yield* service.getState),
          args: launches.map((launch) => launch.args),
        },
        {
          failed: shown,
          afterExit: shown,
          args: [
            [
              "/repo/scripts/patcher.py",
              "update",
              "--userdata",
              "/u",
              "--relaunch",
              String(process.pid),
            ],
          ],
        },
      );
    }),
  );

  it.effect("says the patcher stopped when it exits before reporting a result", () =>
    Effect.gen(function* () {
      const { service, exit } = yield* setup({ installed: installedRecord });
      yield* service.run({ t3Version: null });
      yield* Deferred.succeed(exit, 2);
      yield* Effect.yieldNow;
      assert.deepStrictEqual(withoutTime(yield* service.getState), {
        ...idle,
        status: "error",
        message: "T3 Patcher stopped (exit 2) before finishing.",
        errorContext: "update",
        logPath: LOG,
      });
    }),
  );
  it.effect("honors T3CODE_UPDATE_STARTUP_DELAY_MS for the initial startup check", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { service, fetched } = yield* setup({
          installed: installedRecord,
          feed: () => Response.json(feedOf({ "journey-kit": 2, picks: 1 })),
          env: { T3CODE_UPDATE_STARTUP_DELAY_MS: "100" },
        });
        yield* service.configure;
        yield* TestClock.adjust("50 millis");
        const before = fetched.length;
        yield* TestClock.adjust("50 millis");
        const after = withoutTime(yield* service.getState);
        assert.deepStrictEqual(
          { before, fetched: fetched.length, status: after.status },
          { before: 0, fetched: 1, status: "available" },
        );
      }),
    ),
  );
});

describe("DesktopPatchUpdates while an update runs", () => {
  it.effect(
    "shows what the run itself updates, from its report, removals included, not the earlier offer",
    () =>
      Effect.gen(function* () {
        const { service, writeReport, poll } = yield* setup({
          installed: installedRecord,
          feed: () => Response.json(feedOf({ "journey-kit": 2, picks: 1 })),
        });
        yield* service.check("web-ui");
        yield* service.run({ t3Version: null });
        const changes = [
          { name: "journey-kit", from: "1", to: "3" },
          { name: "picks", from: "1", to: "removed" },
        ];
        writeReport({
          version: "0.1.11",
          install: true,
          updating: changes,
          steps: [step("pull", "patches", "passed"), step("build", "app", "running")],
        });
        yield* poll;
        const state = withoutTime(yield* service.getState);
        assert.deepStrictEqual(
          {
            status: state.status,
            changes: state.changes,
            offered: state.updates.map((each) => each.availableVersion),
          },
          { status: "updating", changes, offered: [2] },
        );
      }),
  );

  it.effect("drops a feed check that finishes during the run, and starts none while it runs", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const { service, fetched } = yield* setup({
        installed: installedRecord,
        feed: () => Response.json(feedOf({ "journey-kit": 2, picks: 1 })),
        feedGate: gate,
      });
      const started = yield* Effect.forkChild(service.check("poll"));
      yield* Effect.yieldNow;
      const ran = yield* service.run({ t3Version: null });
      yield* Deferred.succeed(gate, undefined);
      const finished = withoutTime(yield* Fiber.join(started));
      const again = withoutTime(yield* service.check("web-ui"));
      const updating: DesktopPatchUpdateState = { ...idle, status: "updating", logPath: LOG };
      assert.deepStrictEqual(
        {
          ran: withoutTime(ran.state),
          finished,
          again,
          now: withoutTime(yield* service.getState),
          fetched: fetched.length,
        },
        { ran: updating, finished: updating, again: updating, now: updating, fetched: 1 },
      );
    }),
  );

  it.effect(
    "keeps a quick failure: a feed check from before the run that ends after it changes nothing",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const { service, fetched } = yield* setup({
          installed: installedRecord,
          feed: () => Response.json(feedOf({ "journey-kit": 2, picks: 1 })),
          feedGate: gate,
          launchFails: true,
        });
        const started = yield* Effect.forkChild(service.check("poll"));
        yield* Effect.yieldNow;
        const ran = yield* service.run({ t3Version: null });
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(started);
        const failed: DesktopPatchUpdateState = {
          ...idle,
          status: "error",
          message: "Could not start T3 Patcher (/opt/homebrew/bin/python3).",
          errorContext: "update",
          logPath: LOG,
        };
        assert.deepStrictEqual(
          {
            accepted: ran.accepted,
            ran: withoutTime(ran.state),
            now: withoutTime(yield* service.getState),
            fetched: fetched.length,
          },
          { accepted: false, ran: failed, now: failed, fetched: 1 },
        );
      }),
  );

  it.effect(
    "reserves the run before starting the patcher: a check in that gap neither reads the feed nor overwrites it",
    () =>
      Effect.gen(function* () {
        const launchGate = yield* Deferred.make<void>();
        const { service, fetched, launches } = yield* setup({
          installed: installedRecord,
          feed: () => Response.json(feedOf({ "journey-kit": 2, picks: 1 })),
          launchGate,
        });
        const running = yield* Effect.forkChild(service.run({ t3Version: null }));
        yield* Effect.yieldNow;
        const inTheGap = withoutTime(yield* service.check("poll"));
        const afterCheck = withoutTime(yield* service.getState);
        yield* Deferred.succeed(launchGate, undefined);
        const ran = yield* Fiber.join(running);
        const updating: DesktopPatchUpdateState = { ...idle, status: "updating", logPath: LOG };
        assert.deepStrictEqual(
          {
            inTheGap,
            afterCheck,
            ran: { accepted: ran.accepted, state: withoutTime(ran.state) },
            now: withoutTime(yield* service.getState),
            fetched: fetched.length,
            launched: launches.length,
          },
          {
            inTheGap: updating,
            afterCheck: updating,
            ran: { accepted: true, state: updating },
            now: updating,
            fetched: 0,
            launched: 1,
          },
        );
      }),
  );

  it.effect(
    "shows the end of the run's log when the patcher stops without reporting a failed step",
    () =>
      Effect.gen(function* () {
        const { service, exit, writeLog } = yield* setup({ installed: installedRecord });
        yield* service.run({ t3Version: null });
        writeLog(
          [
            "one",
            "two",
            "three",
            "",
            "four",
            "five",
            "t3-patcher: the cache folder /Volumes/MicroBay/Downloads/b-stack-cache isn't available",
            "",
          ].join("\n"),
        );
        yield* Deferred.succeed(exit, 1);
        yield* Effect.yieldNow;
        assert.deepStrictEqual(withoutTime(yield* service.getState), {
          ...idle,
          status: "error",
          message: [
            "T3 Patcher stopped (exit 1) before finishing: two",
            "three",
            "four",
            "five",
            "t3-patcher: the cache folder /Volumes/MicroBay/Downloads/b-stack-cache isn't available",
          ].join("\n"),
          errorContext: "update",
          logPath: LOG,
        });
      }),
  );
});

describe("DesktopPatchUpdates without an update command", () => {
  it.effect(
    "isn't runnable: Update is refused with the command to run, and nothing is started",
    () =>
      Effect.gen(function* () {
        const { update: _update, ...withoutCommand } = installedRecord;
        const { service, launches } = yield* setup({
          installed: withoutCommand,
          feed: () => Response.json(feedOf({ "journey-kit": 2, picks: 1 })),
        });
        const checked = withoutTime(yield* service.check("web-ui"));
        const ran = yield* service.run({ t3Version: "0.1.12" });
        assert.deepStrictEqual(
          {
            runnable: checked.runnable,
            status: checked.status,
            accepted: ran.accepted,
            message: ran.state.message,
            launches,
          },
          {
            runnable: false,
            status: "available",
            accepted: false,
            message: `This build updates from the command line: ${DesktopPatchUpdates.COMMAND_LINE_UPDATE}`,
            launches: [],
          },
        );
      }),
  );
});

describe("layerPatcherLauncher", () => {
  it.live(
    "runs the command in its folder with the recorded PATH, appending its output to the log",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.realPath(
          yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-patcher-launch-" }),
        );
        const log = `${root}/update.log`;
        yield* fileSystem.writeFileString(log, "earlier\n");
        const launcher = yield* DesktopPatchUpdates.PatcherLauncher.pipe(
          Effect.provide(DesktopPatchUpdates.layerPatcherLauncher),
        );
        const launched = yield* launcher.launch({
          command: "/bin/sh",
          args: ["-c", 'printf "%s|%s|%s\\n" "$PATH" "$(pwd -P)" "$1"', "sh", "--relaunch"],
          cwd: root,
          path: "/patcher/tools:/opt/homebrew/bin:/usr/bin:/bin",
          log,
        });
        const code = yield* launched.exited;
        assert.deepStrictEqual(
          { code, log: yield* fileSystem.readFileString(log) },
          {
            code: 0,
            log: `earlier\n/patcher/tools:/opt/homebrew/bin:/usr/bin:/bin|${root}|--relaunch\n`,
          },
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
