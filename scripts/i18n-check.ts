#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A one-shot CI check; Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, or a locale catalog's keys differ from en.json, or feature-owned translation
// modules fail parity, collision, upstream-preservation, explicit-override, or static-registry checks.
// Needs no GT credentials or network.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  hasFeatureTranslations,
  stageComposedCatalogsForGt,
  verifyStaticFeatureRegistry,
} from "./lib/i18n-features.ts";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");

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

const gtCliExists = (cwd: string) =>
  Effect.runPromise(
    FileSystem.FileSystem.use((fs) =>
      fs.exists(NodePath.join(cwd, "node_modules/gt/bin/main.js")),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

interface GtCheckResult {
  readonly ok: boolean;
  /** False when the check itself could not run, so regenerating catalogs would not help. */
  readonly drifted: boolean;
  readonly output: string;
}

function runGtGenerateCheck(appDir: string, configPath?: string): Promise<GtCheckResult> {
  return new Promise((resolve) => {
    const args = ["node_modules/gt/bin/main.js", "generate", "--check"];
    if (configPath !== undefined) {
      args.push("--config", configPath);
    }
    // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
    const child = NodeChildProcess.spawn(process.execPath, args, {
      cwd: appDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      resolve({
        ok: false,
        drifted: false,
        output: `GT check did not complete: ${error.message}`,
      });
    });
    child.once("close", (status, signal) => {
      if (signal !== null) {
        resolve({ ok: false, drifted: false, output: `GT check did not complete: ${signal}` });
        return;
      }
      resolve({ ok: status === 0, drifted: status !== 0, output: stdout + stderr });
    });
  });
}

const perAppResults = await Promise.all(
  APPS.map(async (app) => {
    const appDir = NodePath.join(root, app);
    try {
      if (!(await gtCliExists(appDir))) {
        return {
          app,
          ok: false,
          drifted: false,
          output: "GT CLI is missing. Install this app's dependencies before checking catalogs.",
        };
      }
      const hasFeatures = await Effect.runPromise(
        hasFeatureTranslations(appDir).pipe(Effect.provide(NodeServices.layer)),
      );
      if (!hasFeatures) {
        const result = await runGtGenerateCheck(appDir);
        return { app, ...result };
      }

      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const staged = yield* stageComposedCatalogsForGt(appDir);
            const registries = STATIC_REGISTRIES_BY_APP[app] ?? [];
            for (const registry of registries) {
              yield* verifyStaticFeatureRegistry({
                registryPath: NodePath.join(root, registry.relativePath),
                constantName: registry.constantName,
                inputs: staged.inputs,
              });
            }
            return yield* Effect.promise(() => runGtGenerateCheck(appDir, staged.configPath));
          }),
        ).pipe(Effect.provide(NodeServices.layer)),
      );
      return { app, ...result };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { app, ok: false, drifted: true, output: message };
    }
  }),
);

let failed = false;
let drifted = false;
for (const { app, output, ...result } of perAppResults) {
  if (!result.ok) {
    failed = true;
    drifted ||= result.drifted;
    console.error(`${app}: catalog check failed\n${output}`);
  }
}

if (failed) {
  if (drifted) {
    console.error(
      "\nRun `pnpm --filter @t3tools/web i18n:generate <feature>` or `pnpm --filter @t3tools/mobile i18n:generate <feature>` (or `node scripts/i18n-feature-extract.ts <app> <feature>`) for feature-owned translations, or `pnpm --filter @t3tools/desktop i18n:generate` for desktop catalogs, then translate any new keys in every locale.",
    );
  }
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
