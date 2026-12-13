import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  composeAppCatalogsFromDisk,
  computeFeatureCatalogDelta,
  formatSortedCatalogJson,
  loadAppTranslationInputs,
  readJsonRecord,
  stageComposedCatalogsForGt,
  verifyStaticFeatureRegistry,
} from "./i18n-features.ts";

const encodePrettyJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

const createFixtureApp = Effect.fn("i18n.test.createFixtureApp")(function* (params: {
  readonly locales?: ReadonlyArray<string>;
  readonly baseByLocale: Readonly<Record<string, Record<string, unknown>>>;
  readonly features?: Readonly<
    Record<
      string,
      {
        readonly entries: Readonly<Record<string, Record<string, unknown>>>;
        readonly overrides?: Readonly<Record<string, Record<string, unknown>>>;
      }
    >
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const locales = params.locales ?? ["en", "de", "fr"];
  const [defaultLocale, ...otherLocales] = locales;
  const appDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-i18n-test-" });

  const configJson = yield* encodePrettyJson({
    defaultLocale,
    locales: otherLocales,
    src: ["src/**/*.{ts,tsx}"],
    files: { gt: { output: "src/i18n/translations/[locale].json" } },
  });
  yield* fs.writeFileString(path.join(appDir, "gt.config.json"), configJson);

  const translationsDir = path.join(appDir, "src", "i18n", "translations");
  yield* fs.makeDirectory(translationsDir, { recursive: true });
  for (const [locale, catalog] of Object.entries(params.baseByLocale)) {
    yield* fs.writeFileString(
      path.join(translationsDir, `${locale}.json`),
      formatSortedCatalogJson(catalog),
    );
  }

  for (const [feature, spec] of Object.entries(params.features ?? {})) {
    const featureDir = path.join(appDir, "src", "i18n", "features", feature);
    yield* fs.makeDirectory(featureDir, { recursive: true });
    for (const [locale, entries] of Object.entries(spec.entries)) {
      yield* fs.writeFileString(
        path.join(featureDir, `${locale}.json`),
        formatSortedCatalogJson(entries),
      );
    }
    if (spec.overrides !== undefined) {
      const overridesDir = path.join(featureDir, "overrides");
      yield* fs.makeDirectory(overridesDir, { recursive: true });
      for (const [locale, overrides] of Object.entries(spec.overrides)) {
        yield* fs.writeFileString(
          path.join(overridesDir, `${locale}.json`),
          formatSortedCatalogJson(overrides),
        );
      }
    }
  }

  return appDir;
});

it.layer(NodeServices.layer)("i18n-features", (it) => {
  it.effect(
    "retires only a matching upstream string in every locale without rewriting upstream",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const app = yield* createFixtureApp({
          locales: ["en", "de"],
          baseByLocale: { en: { a: "Old" }, de: { a: "Alt" } },
          features: { example: { entries: { en: {}, de: {} } } },
        });
        const dir = path.join(app, "src/i18n/features/example/retired");
        yield* fs.makeDirectory(dir);
        const file = path.join(dir, "upstream.json");
        yield* fs.writeFileString(file, JSON.stringify({ a: "Old" }));
        expect((yield* composeAppCatalogsFromDisk(app)).composedByLocale).toEqual({
          en: {},
          de: {},
        });
        expect(yield* readJsonRecord(path.join(app, "src/i18n/translations/en.json"))).toEqual({
          a: "Old",
        });
        yield* fs.writeFileString(file, JSON.stringify({ a: "Changed" }));
        expect((yield* Effect.flip(composeAppCatalogsFromDisk(app))).message).toContain(
          "Stale retired key",
        );
      }),
  );

  it.effect(
    "composes apps/web and apps/mobile catalogs across all 11 locales with full parity",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repoRoot = path.resolve(import.meta.dirname, "../..");

        for (const app of ["apps/web", "apps/mobile"]) {
          const appDir = path.join(repoRoot, app);
          if (!(yield* fs.exists(path.join(appDir, "gt.config.json")))) continue;
          const { inputs, composedByLocale } = yield* composeAppCatalogsFromDisk(appDir);
          expect(inputs.locales).toHaveLength(11);
          expect(inputs.hasFeatures).toBe(true);

          const enKeys = Object.keys(composedByLocale.en ?? {}).toSorted();
          for (const locale of inputs.locales) {
            expect(Object.keys(composedByLocale[locale] ?? {}).toSorted()).toEqual(enKeys);
          }
        }
      }),
  );

  it.effect(
    "verifies both mobile and mobile-nitro static registries match apps/mobile catalogs",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const repoRoot = path.resolve(import.meta.dirname, "../..");
        const inputs = yield* loadAppTranslationInputs(path.join(repoRoot, "apps/mobile"));

        yield* verifyStaticFeatureRegistry({
          registryPath: path.join(repoRoot, "apps/mobile/src/i18n/featureTranslations.ts"),
          constantName: "MOBILE_FEATURE_CATALOGS",
          inputs,
        });
        yield* verifyStaticFeatureRegistry({
          registryPath: path.join(repoRoot, "apps/mobile-nitro/src/i18n/featureTranslations.ts"),
          constantName: "MOBILE_NITRO_FEATURE_CATALOGS",
          inputs,
        });
      }),
  );

  it.effect(
    "rejects drifted mobile and mobile-nitro static registries including missing locales, wrong paths, and overrides",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const appDir = yield* createFixtureApp({
            locales: ["en", "de", "pt-BR"],
            baseByLocale: {
              en: { u1: "Upstream" },
              de: { u1: "Basis" },
              "pt-BR": { u1: "Base" },
            },
            features: {
              alpha: {
                entries: {
                  en: { a1: "Alpha" },
                  de: { a1: "Alpha-de" },
                  "pt-BR": { a1: "Alpha-pt" },
                },
                overrides: {
                  en: { u1: "Upstream" },
                  de: { u1: "Basis-Override" },
                  "pt-BR": { u1: "Base-Override" },
                },
              },
              beta: {
                entries: {
                  en: { b1: "Beta" },
                  de: { b1: "Beta-de" },
                  "pt-BR": { b1: "Beta-pt" },
                },
              },
            },
          });

          const inputs = yield* loadAppTranslationInputs(appDir);
          const mobileRegistryPath = path.join(appDir, "src", "i18n", "featureTranslations.ts");
          const nitroRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-i18n-nitro-" });
          const nitroDir = path.join(nitroRoot, "src", "i18n");
          yield* fs.makeDirectory(nitroDir, { recursive: true });
          const nitroRegistryPath = path.join(nitroDir, "featureTranslations.ts");
          const relToFeatures = path.relative(
            nitroDir,
            path.join(appDir, "src", "i18n", "features"),
          );

          // Valid mobile + Nitro registries including overrides pass.
          yield* fs.writeFileString(
            mobileRegistryPath,
            `const MOBILE_FEATURE_CATALOGS = [
  {
    feature: "alpha",
    load: {
      de: () => require("./features/alpha/de.json"),
      "pt-BR": () => require("./features/alpha/pt-BR.json"),
    },
    overrides: {
      de: () => require("./features/alpha/overrides/de.json"),
      "pt-BR": () => require("./features/alpha/overrides/pt-BR.json"),
    },
  },
  {
    feature: "beta",
    load: {
      de: () => require("./features/beta/de.json"),
      "pt-BR": () => require("./features/beta/pt-BR.json"),
    },
  },
];`,
          );
          yield* verifyStaticFeatureRegistry({
            registryPath: mobileRegistryPath,
            constantName: "MOBILE_FEATURE_CATALOGS",
            inputs,
          });

          yield* fs.writeFileString(
            nitroRegistryPath,
            `const MOBILE_NITRO_FEATURE_CATALOGS = [
  {
    feature: "alpha",
    load: {
      de: () => import("${relToFeatures}/alpha/de.json", { with: { type: "json" } }),
      "pt-BR": () => import("${relToFeatures}/alpha/pt-BR.json", { with: { type: "json" } }),
    },
    overrides: {
      de: () => import("${relToFeatures}/alpha/overrides/de.json", { with: { type: "json" } }),
      "pt-BR": () => import("${relToFeatures}/alpha/overrides/pt-BR.json", { with: { type: "json" } }),
    },
  },
  {
    feature: "beta",
    load: {
      de: () => import("${relToFeatures}/beta/de.json", { with: { type: "json" } }),
      "pt-BR": () => import("${relToFeatures}/beta/pt-BR.json", { with: { type: "json" } }),
    },
  },
];`,
          );
          yield* verifyStaticFeatureRegistry({
            registryPath: nitroRegistryPath,
            constantName: "MOBILE_NITRO_FEATURE_CATALOGS",
            inputs,
          });

          // Regression 1: mobile registry missing overrides for alpha.
          yield* fs.writeFileString(
            mobileRegistryPath,
            `const MOBILE_FEATURE_CATALOGS = [
  {
    feature: "alpha",
    load: {
      de: () => require("./features/alpha/de.json"),
      "pt-BR": () => require("./features/alpha/pt-BR.json"),
    },
  },
  {
    feature: "beta",
    load: {
      de: () => require("./features/beta/de.json"),
      "pt-BR": () => require("./features/beta/pt-BR.json"),
    },
  },
];`,
          );
          const missingOverridesErr = yield* verifyStaticFeatureRegistry({
            registryPath: mobileRegistryPath,
            constantName: "MOBILE_FEATURE_CATALOGS",
            inputs,
          }).pipe(Effect.flip);
          expect(missingOverridesErr.message).toMatch(
            /missing overrides loaders for feature "alpha"/,
          );

          // Regression 2: Nitro registry missing a feature and pointing a locale at the wrong file.
          yield* fs.writeFileString(
            nitroRegistryPath,
            `const MOBILE_NITRO_FEATURE_CATALOGS = [
  {
    feature: "alpha",
    load: {
      de: () => import("${relToFeatures}/alpha/pt-BR.json", { with: { type: "json" } }),
      "pt-BR": () => import("${relToFeatures}/alpha/pt-BR.json", { with: { type: "json" } }),
    },
    overrides: {
      de: () => import("${relToFeatures}/alpha/overrides/de.json", { with: { type: "json" } }),
      "pt-BR": () => import("${relToFeatures}/alpha/overrides/pt-BR.json", { with: { type: "json" } }),
    },
  },
];`,
          );
          const missingFeatureErr = yield* verifyStaticFeatureRegistry({
            registryPath: nitroRegistryPath,
            constantName: "MOBILE_NITRO_FEATURE_CATALOGS",
            inputs,
          }).pipe(Effect.flip);
          expect(missingFeatureErr.message).toMatch(/missing feature\(s\): beta/);

          // Regression 3: Nitro registry has both features, but wrong target path for de.
          yield* fs.writeFileString(
            nitroRegistryPath,
            `const MOBILE_NITRO_FEATURE_CATALOGS = [
  {
    feature: "alpha",
    load: {
      de: () => import("${relToFeatures}/alpha/pt-BR.json", { with: { type: "json" } }),
      "pt-BR": () => import("${relToFeatures}/alpha/pt-BR.json", { with: { type: "json" } }),
    },
    overrides: {
      de: () => import("${relToFeatures}/alpha/overrides/de.json", { with: { type: "json" } }),
      "pt-BR": () => import("${relToFeatures}/alpha/overrides/pt-BR.json", { with: { type: "json" } }),
    },
  },
  {
    feature: "beta",
    load: {
      de: () => import("${relToFeatures}/beta/de.json", { with: { type: "json" } }),
      "pt-BR": () => import("${relToFeatures}/beta/pt-BR.json", { with: { type: "json" } }),
    },
  },
];`,
          );
          const wrongPathErr = yield* verifyStaticFeatureRegistry({
            registryPath: nitroRegistryPath,
            constantName: "MOBILE_NITRO_FEATURE_CATALOGS",
            inputs,
          }).pipe(Effect.flip);
          expect(wrongPathErr.message).toMatch(/load\[de\]\) points to/);
        }),
      ),
  );

  it.effect(
    "removes an individual feature module cleanly without affecting upstream or other modules",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const appDir = yield* createFixtureApp({
            baseByLocale: {
              en: { u1: "Upstream" },
              de: { u1: "Basis" },
              fr: { u1: "Base" },
            },
            features: {
              alpha: {
                entries: {
                  en: { a1: "Alpha" },
                  de: { a1: "Alpha-de" },
                  fr: { a1: "Alpha-fr" },
                },
              },
              beta: {
                entries: {
                  en: { b1: "Beta" },
                  de: { b1: "Beta-de" },
                  fr: { b1: "Beta-fr" },
                },
              },
            },
          });

          const before = (yield* composeAppCatalogsFromDisk(appDir)).composedByLocale;
          expect(before).toEqual({
            en: { u1: "Upstream", a1: "Alpha", b1: "Beta" },
            de: { u1: "Basis", a1: "Alpha-de", b1: "Beta-de" },
            fr: { u1: "Base", a1: "Alpha-fr", b1: "Beta-fr" },
          });

          yield* fs.remove(path.join(appDir, "src", "i18n", "features", "alpha"), {
            recursive: true,
            force: true,
          });

          const after = (yield* composeAppCatalogsFromDisk(appDir)).composedByLocale;
          expect(after).toEqual({
            en: { u1: "Upstream", b1: "Beta" },
            de: { u1: "Basis", b1: "Beta-de" },
            fr: { u1: "Base", b1: "Beta-fr" },
          });
        }),
      ),
  );

  it.effect(
    "stages composed catalogs and config for gt generate --check and supports explicit overrides",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const appDir = yield* createFixtureApp({
            baseByLocale: {
              en: { u1: "Upstream" },
              de: { u1: "Basis" },
              fr: { u1: "Base" },
            },
            features: {
              alpha: {
                entries: {
                  en: { a1: "Alpha" },
                  de: { a1: "Alpha-de" },
                  fr: { a1: "Alpha-fr" },
                },
                overrides: {
                  en: { u1: "Upstream" },
                  de: { u1: "Basis-Override" },
                  fr: { u1: "Base-Override" },
                },
              },
            },
          });

          const staged = yield* stageComposedCatalogsForGt(appDir);
          const stagedDe = yield* readJsonRecord(path.join(staged.catalogDir, "de.json"));
          expect(stagedDe).toEqual({ u1: "Basis-Override", a1: "Alpha-de" });

          // Upstream file on disk remains untouched.
          const diskDe = yield* readJsonRecord(
            path.join(appDir, "src", "i18n", "translations", "de.json"),
          );
          expect(diskDe).toEqual({ u1: "Basis" });
        }),
      ),
  );

  it.effect(
    "computes feature extraction delta without mutating upstream or sibling feature keys",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const appDir = yield* createFixtureApp({
            baseByLocale: {
              en: { u1: "Upstream" },
              de: { u1: "Basis" },
              fr: { u1: "Base" },
            },
            features: {
              alpha: {
                entries: {
                  en: { a1: "Alpha" },
                  de: { a1: "Alpha-de" },
                  fr: { a1: "Alpha-fr" },
                },
              },
              beta: {
                entries: {
                  en: { b1: "Beta" },
                  de: { b1: "Beta-de" },
                  fr: { b1: "Beta-fr" },
                },
              },
            },
          });

          const inputs = yield* loadAppTranslationInputs(appDir);
          const delta = computeFeatureCatalogDelta({
            feature: "alpha",
            defaultLocale: "en",
            locales: inputs.locales,
            baseByLocale: inputs.baseByLocale,
            existingModules: inputs.modules,
            extractedByLocale: {
              en: { u1: "Upstream", a1: "Alpha", a2: "Alpha 2", b1: "Beta" },
              de: { u1: "Basis", a1: "Alpha-de", a2: "Alpha 2", b1: "Beta-de" },
              fr: { u1: "Base", a1: "Alpha-fr", a2: "Alpha 2", b1: "Beta-fr" },
            },
          });
          expect(delta).toEqual({
            en: { a1: "Alpha", a2: "Alpha 2" },
            de: { a1: "Alpha-de", a2: "Alpha 2" },
            fr: { a1: "Alpha-fr", a2: "Alpha 2" },
          });
        }),
      ),
  );
});
