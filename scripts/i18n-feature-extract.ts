#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  computeFeatureCatalogDelta,
  formatSortedCatalogJson,
  getFeaturesDir,
  I18nFeatureError,
  readJsonRecord,
  stageComposedCatalogsForGt,
  toI18nFeatureError,
} from "./lib/i18n-features.ts";

const extractFeatureTranslations = Effect.fn("i18n.extractFeatureTranslations")(function* (input: {
  readonly app: string;
  readonly feature: string;
  readonly check: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const root = path.resolve(import.meta.dirname, "..");
  const appDir = path.resolve(root, input.app);
  const staged = yield* stageComposedCatalogsForGt(appDir);
  const { inputs } = staged;

  const child = yield* spawner.spawn(
    ChildProcess.make(
      process.execPath,
      ["node_modules/gt/bin/main.js", "generate", "--config", staged.configPath],
      {
        cwd: appDir,
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new I18nFeatureError({ detail: `gt generate exited with code ${exitCode}.` });
  }

  const extractedByLocale: Record<string, Record<string, unknown>> = {};
  for (const locale of inputs.locales) {
    const filePath = path.join(staged.catalogDir, `${locale}.json`);
    extractedByLocale[locale] = yield* readJsonRecord(filePath);
  }

  const nextByLocale = yield* Effect.try({
    try: () =>
      computeFeatureCatalogDelta({
        feature: input.feature,
        defaultLocale: inputs.gtConfig.defaultLocale,
        locales: inputs.locales,
        baseByLocale: inputs.baseByLocale,
        existingModules: inputs.modules,
        extractedByLocale,
      }),
    catch: toI18nFeatureError,
  });

  const featureDir = path.join(yield* getFeaturesDir(appDir), input.feature);
  let drifted = false;
  for (const locale of inputs.locales) {
    const destPath = path.join(featureDir, `${locale}.json`);
    const nextContent = formatSortedCatalogJson(nextByLocale[locale] ?? {});
    const prevContent = (yield* fs.exists(destPath)) ? yield* fs.readFileString(destPath) : "";
    if (prevContent !== nextContent) {
      drifted = true;
      if (!input.check) {
        yield* fs.makeDirectory(featureDir, { recursive: true });
        yield* fs.writeFileString(destPath, nextContent);
      }
    }
  }

  if (input.check && drifted) {
    return yield* new I18nFeatureError({
      detail: `${input.app} feature "${input.feature}" translations are out of date.`,
    });
  }

  const count = Object.keys(nextByLocale[inputs.gtConfig.defaultLocale] ?? {}).length;
  yield* Console.log(
    `${input.check ? "Verified" : "Updated"} ${input.app}/src/i18n/features/${input.feature} (${count} keys across ${inputs.locales.length} locales).`,
  );
}, Effect.scoped);

const command = Command.make(
  "i18n-feature-extract",
  {
    app: Argument.String("app").pipe(
      Argument.withDescription("App directory relative to repo root (e.g. apps/web, apps/mobile)."),
    ),
    feature: Argument.String("feature").pipe(Argument.withDescription("Feature module ID.")),
    check: Flag.Boolean("check").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Fail without writing if extracted feature catalogs differ."),
    ),
  },
  extractFeatureTranslations,
).pipe(Command.withDescription("Extract feature-owned translations via gt generate."));

NodeRuntime.runMain(
  Command.run(command, { version: "0.0.0" }).pipe(Effect.provide(NodeServices.layer)),
);
