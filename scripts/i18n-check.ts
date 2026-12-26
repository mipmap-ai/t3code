#!/usr/bin/env node
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, locale keys differ, or a feature catalog or static registry is out of sync.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Option from "effect/Option";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import {
  hasFeatureTranslations,
  stageComposedCatalogsForGt,
  verifyStaticFeatureRegistry,
} from "./lib/i18n-features.ts";
import { parseGtCheckTimeoutMs, runGtGenerateCheck } from "./lib/i18n-gt-check.ts";

const STATIC_REGISTRIES_BY_APP: Readonly<
  Record<string, ReadonlyArray<{ readonly relativePath: string; readonly constantName: string }>>
> = {
  "apps/mobile": [
    {
      relativePath: "apps/mobile/src/i18n/featureTranslations.ts",
      constantName: "MOBILE_FEATURE_CATALOGS",
    },
    {
      relativePath: "apps/mobile-nitro/src/i18n/featureTranslations.ts",
      constantName: "MOBILE_NITRO_FEATURE_CATALOGS",
    },
  ],
};

const APPS = ["apps/web", "apps/mobile", "apps/desktop"] as const;

export const checkCatalogs = Effect.fn("i18nCheck")(function* (apps: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gtTimeoutMs = parseGtCheckTimeoutMs(
    Option.getOrUndefined(yield* Config.option(Config.String("I18N_CHECK_TIMEOUT"))),
  );
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  let failed = false;
  let drifted = false;

  const check = Effect.fnUntraced(function* (app: string) {
    const cwd = path.join(root, app);
    if (!(yield* fs.exists(path.join(cwd, "node_modules/gt/bin/main.js")))) {
      failed = true;
      yield* Console.error(
        `${app}: GT CLI is missing. Install this app's dependencies before checking catalogs.`,
      );
      return;
    }
    const gt = yield* Effect.scoped(
      Effect.gen(function* () {
        if (!(yield* hasFeatureTranslations(cwd)))
          return yield* runGtGenerateCheck(cwd, gtTimeoutMs);
        const staged = yield* stageComposedCatalogsForGt(cwd);
        for (const registry of STATIC_REGISTRIES_BY_APP[app] ?? []) {
          yield* verifyStaticFeatureRegistry({
            registryPath: path.join(root, registry.relativePath),
            constantName: registry.constantName,
            inputs: staged.inputs,
          });
        }
        return yield* runGtGenerateCheck(cwd, gtTimeoutMs, staged.configPath);
      }),
    ).pipe(Effect.result);
    if (gt._tag === "Failure") {
      failed = true;
      drifted = true;
      yield* Console.error(`${app}: catalog check failed\n${gt.failure.message}`);
    } else if (!gt.success.ok) {
      failed = true;
      drifted ||= gt.success.drifted;
      yield* Console.error(`${app}: catalog check failed\n${gt.success.output}`);
    }
  });
  yield* Effect.forEach(new Set(apps), check, { concurrency: "unbounded", discard: true });

  if (failed) {
    if (drifted) {
      yield* Console.error(
        "\nRun `pnpm --filter @t3tools/web i18n:generate <feature>` or `pnpm --filter @t3tools/mobile i18n:generate <feature>` (or `node scripts/i18n-feature-extract.ts <app> <feature>`) for feature-owned translations, or `pnpm --filter @t3tools/desktop i18n:generate` for desktop catalogs, then translate any new keys in every locale.",
      );
    }
    yield* Effect.sync(() => (process.exitCode = 1));
  } else {
    yield* Console.log(`i18n catalogs match the source in ${apps.join(", ")}.`);
  }
});

const command = Command.make(
  "i18n-check",
  {
    apps: Argument.Literals("app", APPS).pipe(
      Argument.withDescription("Apps to check. Defaults to all of them."),
      Argument.variadic(),
    ),
  },
  ({ apps }) => checkCatalogs(apps.length > 0 ? apps : APPS),
).pipe(Command.withDescription("Check that committed GT catalogs match the source."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
