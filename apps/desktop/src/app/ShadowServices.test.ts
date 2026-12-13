import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopPatchUpdates from "../updates/DesktopPatchUpdates.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as ShadowServices from "./ShadowServices.ts";

const layerShadowEnvironment = ShadowServices.layerDesktopEnvironment({
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.1.16",
  appPath: "/Applications/Mipmap Desktop.app/Contents/Resources/app.asar",
  isPackaged: true,
  resourcesPath: "/Applications/Mipmap Desktop.app/Contents/Resources",
  runningUnderArm64Translation: false,
}).pipe(
  Layer.provide(
    Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest({})),
  ),
);

describe("ShadowServices.layerShadowPatcherLauncher", () => {
  it.effect("allows launches strictly within the isolated shadow baseDir", () => {
    const launched: Array<string> = [];
    const upstreamLauncher = Layer.succeed(DesktopPatchUpdates.PatcherLauncher, {
      launch: (input) =>
        Effect.sync(() => {
          launched.push(input.cwd);
          return { exited: Effect.succeed(0) };
        }),
    });

    return Effect.gen(function* () {
      const launcher = yield* DesktopPatchUpdates.PatcherLauncher;
      const handle = yield* launcher.launch({
        command: "/Users/alice/.mipmap-desktop/patcher/bin/patcher",
        args: ["--userdata", "/Users/alice/.mipmap-desktop/userdata"],
        cwd: "/Users/alice/.mipmap-desktop/patcher",
        path: "/usr/bin:/bin",
        log: "/Users/alice/.mipmap-desktop/logs/patcher.log",
      });
      assert.equal(yield* handle.exited, 0);
      assert.deepEqual(launched, ["/Users/alice/.mipmap-desktop/patcher"]);
    }).pipe(
      Effect.provide(
        ShadowServices.layerShadowPatcherLauncher.pipe(
          Layer.provide(upstreamLauncher),
          Layer.provide(layerShadowEnvironment),
        ),
      ),
    );
  });

  it.effect("rejects launches targeting live ~/.t3 or paths outside shadow baseDir", () => {
    const launched: Array<string> = [];
    const upstreamLauncher = Layer.succeed(DesktopPatchUpdates.PatcherLauncher, {
      launch: (input) =>
        Effect.sync(() => {
          launched.push(input.cwd);
          return { exited: Effect.succeed(0) };
        }),
    });

    return Effect.gen(function* () {
      const launcher = yield* DesktopPatchUpdates.PatcherLauncher;
      const liveCwdExit = yield* Effect.exit(
        launcher.launch({
          command: "/Users/alice/.t3/patcher/bin/patcher",
          args: ["--userdata", "/Users/alice/.mipmap-desktop/userdata"],
          cwd: "/Users/alice/.t3/patcher",
          path: "/usr/bin:/bin",
          log: "/Users/alice/.mipmap-desktop/logs/patcher.log",
        }),
      );
      assert.equal(liveCwdExit._tag, "Failure");

      const liveUserdataExit = yield* Effect.exit(
        launcher.launch({
          command: "/Users/alice/.mipmap-desktop/patcher/bin/patcher",
          args: ["--userdata", "/Users/alice/.t3/userdata"],
          cwd: "/Users/alice/.mipmap-desktop/patcher",
          path: "/usr/bin:/bin",
          log: "/Users/alice/.mipmap-desktop/logs/patcher.log",
        }),
      );
      assert.equal(liveUserdataExit._tag, "Failure");

      const outsideLogExit = yield* Effect.exit(
        launcher.launch({
          command: "/Users/alice/.mipmap-desktop/patcher/bin/patcher",
          args: ["--userdata", "/Users/alice/.mipmap-desktop/userdata"],
          cwd: "/Users/alice/.mipmap-desktop/patcher",
          path: "/usr/bin:/bin",
          log: "/Users/alice/.t3/logs/patcher.log",
        }),
      );
      assert.equal(outsideLogExit._tag, "Failure");
      assert.deepEqual(launched, []);
    }).pipe(
      Effect.provide(
        ShadowServices.layerShadowPatcherLauncher.pipe(
          Layer.provide(upstreamLauncher),
          Layer.provide(layerShadowEnvironment),
        ),
      ),
    );
  });
});
