import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  composeAllLocales,
  type MultiLocaleFeatureModule,
  type TranslationCatalog,
} from "../../apps/web/src/i18n/composeCatalog.ts";

export class I18nFeatureError extends Schema.TaggedError<I18nFeatureError>()("I18nFeatureError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodePrettyJson = Schema.encodeEffect(fromJsonStringPretty(Schema.Unknown));

const isI18nFeatureError = Schema.is(I18nFeatureError);

export function toI18nFeatureError(cause: unknown): I18nFeatureError {
  if (isI18nFeatureError(cause)) return cause;
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new I18nFeatureError({ detail, cause });
}

export interface GtConfig {
  readonly defaultLocale: string;
  readonly locales: ReadonlyArray<string>;
  readonly src: ReadonlyArray<string>;
  readonly files: {
    readonly gt: {
      readonly output: string;
    };
  };
}

export interface AppTranslationInputs {
  readonly appDir: string;
  readonly gtConfig: GtConfig;
  readonly locales: ReadonlyArray<string>;
  readonly baseByLocale: Record<string, TranslationCatalog>;
  readonly modules: ReadonlyArray<MultiLocaleFeatureModule>;
  readonly hasFeatures: boolean;
}

export interface StagedGtRun {
  readonly tempDir: string;
  readonly configPath: string;
  readonly catalogDir: string;
  readonly inputs: AppTranslationInputs;
  readonly composedByLocale: Record<string, Record<string, unknown>>;
}

export interface ParsedStaticFeatureEntry {
  readonly feature: string;
  readonly load: Readonly<Record<string, string>>;
  readonly overrides?: Readonly<Record<string, string>>;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringArray(value: unknown): value is ReadonlyArray<string> {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export const readJsonRecord = Effect.fn("i18n.readJsonRecord")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(filePath);
  const parsed = yield* decodeUnknownJson(raw).pipe(
    Effect.mapError(
      (cause) =>
        new I18nFeatureError({
          detail: `Invalid JSON in ${filePath}: ${cause.message}`,
          cause,
        }),
    ),
  );
  if (!isRecord(parsed)) {
    return yield* new I18nFeatureError({ detail: `Expected JSON object in ${filePath}.` });
  }
  return parsed;
});

export function formatSortedCatalogJson(catalog: TranslationCatalog): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(catalog).toSorted(compareStrings)) {
    sorted[key] = catalog[key];
  }
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

export const readGtConfig = Effect.fn("i18n.readGtConfig")(function* (appDir: string) {
  const path = yield* Path.Path;
  const configPath = path.join(appDir, "gt.config.json");
  const parsed = yield* readJsonRecord(configPath);
  if (
    typeof parsed.defaultLocale !== "string" ||
    !isStringArray(parsed.locales) ||
    !isStringArray(parsed.src) ||
    !isRecord(parsed.files) ||
    !isRecord(parsed.files.gt) ||
    typeof parsed.files.gt.output !== "string"
  ) {
    return yield* new I18nFeatureError({ detail: `Invalid gt.config.json in ${appDir}.` });
  }
  const config: GtConfig = {
    defaultLocale: parsed.defaultLocale,
    locales: parsed.locales,
    src: parsed.src,
    files: {
      gt: {
        output: parsed.files.gt.output,
      },
    },
  };
  return config;
});

export function getAppLocales(gtConfig: GtConfig): ReadonlyArray<string> {
  return [gtConfig.defaultLocale, ...gtConfig.locales];
}

export const getFeaturesDir = Effect.fn("i18n.getFeaturesDir")(function* (appDir: string) {
  const path = yield* Path.Path;
  return path.join(appDir, "src", "i18n", "features");
});

export const hasFeatureTranslations = Effect.fn("i18n.hasFeatureTranslations")(function* (
  appDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const featuresDir = yield* getFeaturesDir(appDir);
  if (!(yield* fs.exists(featuresDir))) return false;
  const entries = yield* fs.readDirectory(featuresDir);
  for (const name of entries) {
    const info = yield* fs.stat(path.join(featuresDir, name));
    if (info.type === "Directory") return true;
  }
  return false;
});

const readLocaleDir = Effect.fn("i18n.readLocaleDir")(function* (
  dirPath: string,
  expectedLocales: ReadonlyArray<string>,
  scope: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const expectedSet = new Set(expectedLocales);
  const entries = yield* fs.readDirectory(dirPath);
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    const info = yield* fs.stat(path.join(dirPath, name));
    if (info.type !== "File") continue;
    const locale = name.slice(0, -".json".length);
    if (!expectedSet.has(locale)) {
      return yield* new I18nFeatureError({
        detail: `Unexpected locale file "${name}" in ${scope} (${dirPath}). Supported locales: ${expectedLocales.join(", ")}.`,
      });
    }
  }

  const byLocale: Record<string, TranslationCatalog> = {};
  for (const locale of expectedLocales) {
    const filePath = path.join(dirPath, `${locale}.json`);
    if (!(yield* fs.exists(filePath))) {
      return yield* new I18nFeatureError({
        detail: `Missing locale file "${locale}.json" in ${scope} (${dirPath}).`,
      });
    }
    byLocale[locale] = yield* readJsonRecord(filePath);
  }
  return byLocale;
});

export const loadAppTranslationInputs = Effect.fn("i18n.loadAppTranslationInputs")(function* (
  appDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gtConfig = yield* readGtConfig(appDir);
  const locales = getAppLocales(gtConfig);
  const outputTemplate = gtConfig.files.gt.output;

  const baseByLocale: Record<string, TranslationCatalog> = {};
  for (const locale of locales) {
    const basePath = path.resolve(appDir, outputTemplate.replaceAll("[locale]", locale));
    if (!(yield* fs.exists(basePath))) {
      return yield* new I18nFeatureError({ detail: `Missing upstream catalog file: ${basePath}` });
    }
    baseByLocale[locale] = yield* readJsonRecord(basePath);
  }

  const featuresDir = yield* getFeaturesDir(appDir);
  const modules: Array<MultiLocaleFeatureModule> = [];

  if (yield* fs.exists(featuresDir)) {
    const entries = yield* fs.readDirectory(featuresDir);
    const featureNames: Array<string> = [];
    for (const name of entries) {
      const info = yield* fs.stat(path.join(featuresDir, name));
      if (info.type === "Directory") {
        featureNames.push(name);
      }
    }
    featureNames.sort(compareStrings);

    for (const feature of featureNames) {
      const featureDir = path.join(featuresDir, feature);
      const localeCatalogs = yield* readLocaleDir(featureDir, locales, `feature "${feature}"`);
      const retiredPath = path.join(featureDir, "retired", "upstream.json");
      if (yield* fs.exists(retiredPath)) {
        const retired = yield* readJsonRecord(retiredPath);
        for (const [key, original] of Object.entries(retired)) {
          if (
            typeof original !== "string" ||
            baseByLocale[gtConfig.defaultLocale]?.[key] !== original
          ) {
            return yield* new I18nFeatureError({
              detail: `Stale retired key ${key} in ${feature}.`,
            });
          }
          for (const locale of locales) {
            const base = baseByLocale[locale];
            if (!base || !Object.hasOwn(base, key)) {
              return yield* new I18nFeatureError({
                detail: `Missing retired key ${key} in ${locale}.`,
              });
            }
            const next = { ...base };
            delete next[key];
            baseByLocale[locale] = next;
          }
        }
      }
      const overridesDir = path.join(featureDir, "overrides");
      if (yield* fs.exists(overridesDir)) {
        const overrides = yield* readLocaleDir(
          overridesDir,
          locales,
          `feature "${feature}" overrides`,
        );
        modules.push({ feature, locales: localeCatalogs, overrides });
      } else {
        modules.push({ feature, locales: localeCatalogs });
      }
    }
  }

  const result: AppTranslationInputs = {
    appDir,
    gtConfig,
    locales,
    baseByLocale,
    modules,
    hasFeatures: modules.length > 0,
  };
  return result;
});

export const composeAppCatalogsFromDisk = Effect.fn("i18n.composeAppCatalogsFromDisk")(function* (
  appDir: string,
) {
  const inputs = yield* loadAppTranslationInputs(appDir);
  const composedByLocale = yield* Effect.try({
    try: () =>
      composeAllLocales({
        locales: inputs.locales,
        defaultLocale: inputs.gtConfig.defaultLocale,
        baseByLocale: inputs.baseByLocale,
        modules: inputs.modules,
      }),
    catch: toI18nFeatureError,
  });
  return { inputs, composedByLocale };
});

/**
 * Validates and composes all feature-owned translations with the upstream base catalogs into a
 * scoped temporary directory, accompanied by a staged gt.config.json that points `files.gt.output`
 * at the composed catalogs. Upstream catalog files on disk are never modified.
 */
export const stageComposedCatalogsForGt = Effect.fn("i18n.stageComposedCatalogsForGt")(function* (
  appDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { inputs, composedByLocale } = yield* composeAppCatalogsFromDisk(appDir);
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-i18n-" });
  const catalogDir = path.join(tempDir, "catalogs");
  yield* fs.makeDirectory(catalogDir, { recursive: true });

  for (const locale of inputs.locales) {
    const catalog = composedByLocale[locale];
    if (catalog === undefined) {
      return yield* new I18nFeatureError({
        detail: `Missing composed catalog for locale "${locale}".`,
      });
    }
    yield* fs.writeFileString(
      path.join(catalogDir, `${locale}.json`),
      formatSortedCatalogJson(catalog),
    );
  }

  const stagedConfig: GtConfig = {
    ...inputs.gtConfig,
    files: {
      ...inputs.gtConfig.files,
      gt: {
        ...inputs.gtConfig.files.gt,
        output: path.join(catalogDir, "[locale].json"),
      },
    },
  };
  const configPath = path.join(tempDir, "gt.config.json");
  const encodedConfig = yield* encodePrettyJson(stagedConfig).pipe(
    Effect.mapError(toI18nFeatureError),
  );
  yield* fs.writeFileString(configPath, `${encodedConfig}\n`);

  const staged: StagedGtRun = {
    tempDir,
    configPath,
    catalogDir,
    inputs,
    composedByLocale,
  };
  return staged;
});

type Token =
  | { readonly kind: "ident"; readonly value: string }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "punct"; readonly value: string };

function tokenizeTypeScript(source: string): ReadonlyArray<Token> {
  const tokens: Array<Token> = [];
  let index = 0;

  while (index < source.length) {
    const ch = source[index];
    if (ch === undefined) break;

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      index += 1;
      continue;
    }

    if (ch === "/" && source[index + 1] === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") {
        index += 1;
      }
      continue;
    }

    if (ch === "/" && source[index + 1] === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        index += 1;
      }
      index += 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      index += 1;
      let value = "";
      while (index < source.length && source[index] !== quote) {
        if (source[index] === "\\" && index + 1 < source.length) {
          value += source[index + 1];
          index += 2;
        } else {
          value += source[index];
          index += 1;
        }
      }
      index += 1;
      tokens.push({ kind: "string", value });
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end] ?? "")) {
        end += 1;
      }
      tokens.push({ kind: "ident", value: source.slice(index, end) });
      index = end;
      continue;
    }

    tokens.push({ kind: "punct", value: ch });
    index += 1;
  }

  return tokens;
}

/**
 * Parses a static feature catalog registry array (e.g. `MOBILE_FEATURE_CATALOGS` or
 * `MOBILE_NITRO_FEATURE_CATALOGS`) to extract each feature's declared `load` and optional
 * `overrides` locale specifiers from `require("...")` or `import("...", ...)` calls.
 */
export function parseStaticFeatureRegistry(
  source: string,
  constantName: string,
): ReadonlyArray<ParsedStaticFeatureEntry> {
  const tokens = tokenizeTypeScript(source);
  let pos = 0;

  const peek = (): Token | undefined => tokens[pos];
  const next = (): Token | undefined => {
    const token = tokens[pos];
    pos += 1;
    return token;
  };
  const expectPunct = (value: string, context: string): void => {
    const token = next();
    if (!token || token.kind !== "punct" || token.value !== value) {
      throw new I18nFeatureError({ detail: `Expected "${value}" while parsing ${context}.` });
    }
  };

  while (pos < tokens.length) {
    const token = next();
    if (token?.kind === "ident" && token.value === constantName) {
      break;
    }
  }
  if (pos >= tokens.length) {
    throw new I18nFeatureError({ detail: `Could not find static registry "${constantName}".` });
  }

  while (pos < tokens.length) {
    const token = next();
    if (token?.kind === "punct" && token.value === "=") {
      break;
    }
  }
  expectPunct("[", constantName);

  const skipValue = (): ReadonlyArray<Token> => {
    const collected: Array<Token> = [];
    let depth = 0;
    while (pos < tokens.length) {
      const token = peek();
      if (!token) break;
      if (token.kind === "punct") {
        if (depth === 0 && (token.value === "," || token.value === "}")) {
          break;
        }
        if (token.value === "{" || token.value === "(" || token.value === "[") {
          depth += 1;
        } else if (token.value === "}" || token.value === ")" || token.value === "]") {
          depth -= 1;
        }
      }
      collected.push(token);
      pos += 1;
    }
    return collected;
  };

  const parseLoaderMap = (context: string): Record<string, string> => {
    expectPunct("{", context);
    const map: Record<string, string> = {};
    while (pos < tokens.length) {
      const token = peek();
      if (token?.kind === "punct" && token.value === "}") {
        next();
        return map;
      }
      const keyToken = next();
      if (!keyToken || (keyToken.kind !== "ident" && keyToken.kind !== "string")) {
        throw new I18nFeatureError({ detail: `Expected locale key in ${context}.` });
      }
      const locale = keyToken.value;
      expectPunct(":", `${context}[${locale}]`);
      const exprTokens = skipValue();

      let specifier: string | undefined;
      for (let i = 0; i + 2 < exprTokens.length; i += 1) {
        const call = exprTokens[i];
        const openParen = exprTokens[i + 1];
        const arg = exprTokens[i + 2];
        if (
          call?.kind === "ident" &&
          (call.value === "require" || call.value === "import") &&
          openParen?.kind === "punct" &&
          openParen.value === "(" &&
          arg?.kind === "string"
        ) {
          specifier = arg.value;
          break;
        }
      }
      if (specifier === undefined) {
        throw new I18nFeatureError({
          detail: `Expected static require() or import() string specifier for locale "${locale}" in ${context}.`,
        });
      }
      if (Object.hasOwn(map, locale)) {
        throw new I18nFeatureError({ detail: `Duplicate locale "${locale}" in ${context}.` });
      }
      map[locale] = specifier;
      if (peek()?.kind === "punct" && peek()?.value === ",") {
        next();
      }
    }
    throw new I18nFeatureError({ detail: `Unterminated loader map in ${context}.` });
  };

  const entries: Array<ParsedStaticFeatureEntry> = [];
  while (pos < tokens.length) {
    const token = peek();
    if (token?.kind === "punct" && token.value === "]") {
      next();
      return entries;
    }
    expectPunct("{", `${constantName} entry`);
    let feature: string | undefined;
    let load: Record<string, string> | undefined;
    let overrides: Record<string, string> | undefined;

    while (pos < tokens.length) {
      const propToken = peek();
      if (propToken?.kind === "punct" && propToken.value === "}") {
        next();
        break;
      }
      const keyToken = next();
      if (!keyToken || (keyToken.kind !== "ident" && keyToken.kind !== "string")) {
        throw new I18nFeatureError({ detail: `Expected property name in ${constantName} entry.` });
      }
      expectPunct(":", `${constantName}.${keyToken.value}`);
      if (keyToken.value === "feature") {
        const valueToken = next();
        if (valueToken?.kind !== "string") {
          throw new I18nFeatureError({
            detail: `Expected string literal for feature name in ${constantName}.`,
          });
        }
        feature = valueToken.value;
      } else if (keyToken.value === "load") {
        load = parseLoaderMap(`${constantName}[${feature ?? "unknown"}].load`);
      } else if (keyToken.value === "overrides") {
        overrides = parseLoaderMap(`${constantName}[${feature ?? "unknown"}].overrides`);
      } else {
        skipValue();
      }
      if (peek()?.kind === "punct" && peek()?.value === ",") {
        next();
      }
    }

    if (feature === undefined || load === undefined) {
      throw new I18nFeatureError({
        detail: `Incomplete entry in ${constantName}: requires "feature" and "load".`,
      });
    }
    entries.push(overrides === undefined ? { feature, load } : { feature, load, overrides });
    if (peek()?.kind === "punct" && peek()?.value === ",") {
      next();
    }
  }

  throw new I18nFeatureError({ detail: `Unterminated static registry array "${constantName}".` });
}

function assertLocaleMapMatchesDisk(params: {
  readonly registryPath: string;
  readonly feature: string;
  readonly kind: "load" | "overrides";
  readonly expectedLocales: ReadonlyArray<string>;
  readonly actualMap: Readonly<Record<string, string>>;
  readonly registryDir: string;
  readonly expectedDir: string;
  readonly path: Path.Path;
}): void {
  const actualLocales = Object.keys(params.actualMap).toSorted(compareStrings);
  const expectedSet = new Set(params.expectedLocales);
  const actualSet = new Set(actualLocales);
  const missing = params.expectedLocales.filter((locale) => !actualSet.has(locale));
  const extra = actualLocales.filter((locale) => !expectedSet.has(locale));

  if (missing.length > 0 || extra.length > 0) {
    const parts: Array<string> = [];
    if (missing.length > 0) parts.push(`missing locale(s): ${missing.join(", ")}`);
    if (extra.length > 0) parts.push(`unexpected locale(s): ${extra.join(", ")}`);
    throw new I18nFeatureError({
      detail: `Static registry ${params.registryPath} feature "${params.feature}" (${params.kind}) does not match configured locales: ${parts.join("; ")}.`,
    });
  }

  for (const locale of params.expectedLocales) {
    const specifier = params.actualMap[locale];
    if (specifier === undefined) continue;
    const resolvedActual = params.path.resolve(params.registryDir, specifier);
    const resolvedExpected = params.path.join(params.expectedDir, `${locale}.json`);
    if (resolvedActual !== resolvedExpected) {
      throw new I18nFeatureError({
        detail: `Static registry ${params.registryPath} feature "${params.feature}" (${params.kind}[${locale}]) points to "${specifier}" (${resolvedActual}), expected "${resolvedExpected}".`,
      });
    }
  }
}

/**
 * Verifies that a static feature catalog registry (mobile or mobile-nitro) matches every feature
 * catalog and override table on disk for all non-default locales.
 */
export const verifyStaticFeatureRegistry = Effect.fn("i18n.verifyStaticFeatureRegistry")(
  function* (params: {
    readonly registryPath: string;
    readonly constantName: string;
    readonly inputs: AppTranslationInputs;
  }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const source = yield* fs.readFileString(params.registryPath);
    const entries = yield* Effect.try({
      try: () => parseStaticFeatureRegistry(source, params.constantName),
      catch: toI18nFeatureError,
    });

    const registryByFeature = new Map<string, ParsedStaticFeatureEntry>();
    for (const entry of entries) {
      if (registryByFeature.has(entry.feature)) {
        return yield* new I18nFeatureError({
          detail: `Duplicate feature "${entry.feature}" in static registry ${params.registryPath}.`,
        });
      }
      registryByFeature.set(entry.feature, entry);
    }

    const expectedFeatures = params.inputs.modules
      .map((mod) => mod.feature)
      .toSorted(compareStrings);
    const actualFeatures = [...registryByFeature.keys()].toSorted(compareStrings);
    const expectedFeatureSet = new Set(expectedFeatures);
    const actualFeatureSet = new Set(actualFeatures);

    const missingFeatures = expectedFeatures.filter((feature) => !actualFeatureSet.has(feature));
    const extraFeatures = actualFeatures.filter((feature) => !expectedFeatureSet.has(feature));
    if (missingFeatures.length > 0 || extraFeatures.length > 0) {
      const parts: Array<string> = [];
      if (missingFeatures.length > 0) {
        parts.push(`missing feature(s): ${missingFeatures.join(", ")}`);
      }
      if (extraFeatures.length > 0) {
        parts.push(`unexpected feature(s): ${extraFeatures.join(", ")}`);
      }
      return yield* new I18nFeatureError({
        detail: `Static registry ${params.registryPath} does not match feature catalogs on disk: ${parts.join("; ")}.`,
      });
    }

    const expectedLocales = [...params.inputs.gtConfig.locales].toSorted(compareStrings);
    const registryDir = path.dirname(params.registryPath);
    const featuresDir = yield* getFeaturesDir(params.inputs.appDir);

    yield* Effect.try({
      try: () => {
        for (const mod of params.inputs.modules) {
          const entry = registryByFeature.get(mod.feature);
          if (entry === undefined) continue;
          const featureDir = path.join(featuresDir, mod.feature);

          assertLocaleMapMatchesDisk({
            registryPath: params.registryPath,
            feature: mod.feature,
            kind: "load",
            expectedLocales,
            actualMap: entry.load,
            registryDir,
            expectedDir: featureDir,
            path,
          });

          if (mod.overrides !== undefined) {
            if (entry.overrides === undefined) {
              throw new I18nFeatureError({
                detail: `Static registry ${params.registryPath} is missing overrides loaders for feature "${mod.feature}".`,
              });
            }
            assertLocaleMapMatchesDisk({
              registryPath: params.registryPath,
              feature: mod.feature,
              kind: "overrides",
              expectedLocales,
              actualMap: entry.overrides,
              registryDir,
              expectedDir: path.join(featureDir, "overrides"),
              path,
            });
          } else if (entry.overrides !== undefined) {
            throw new I18nFeatureError({
              detail: `Static registry ${params.registryPath} declares overrides for feature "${mod.feature}", but no overrides directory exists on disk.`,
            });
          }
        }
      },
      catch: toI18nFeatureError,
    });
  },
);

/**
 * Given the composed catalogs produced by `gt generate` in a staging directory, computes the
 * updated per-locale catalog for a single target feature without mutating upstream or sibling
 * feature keys.
 */
export function computeFeatureCatalogDelta(params: {
  readonly feature: string;
  readonly defaultLocale: string;
  readonly locales: ReadonlyArray<string>;
  readonly baseByLocale: Readonly<Record<string, TranslationCatalog>>;
  readonly existingModules: ReadonlyArray<MultiLocaleFeatureModule>;
  readonly extractedByLocale: Readonly<Record<string, TranslationCatalog>>;
}): Record<string, Record<string, unknown>> {
  const baseDefault = params.baseByLocale[params.defaultLocale];
  const extractedDefault = params.extractedByLocale[params.defaultLocale];
  if (baseDefault === undefined || extractedDefault === undefined) {
    throw new I18nFeatureError({
      detail: `Missing default locale "${params.defaultLocale}" catalog for extraction.`,
    });
  }

  const otherFeatureKeys = new Set<string>();
  for (const mod of params.existingModules) {
    if (mod.feature === params.feature) continue;
    const modDefault = mod.locales[params.defaultLocale];
    if (modDefault === undefined) continue;
    for (const key of Object.keys(modDefault)) {
      otherFeatureKeys.add(key);
    }
  }

  const ownedKeys = Object.keys(extractedDefault)
    .filter((key) => !Object.hasOwn(baseDefault, key) && !otherFeatureKeys.has(key))
    .toSorted(compareStrings);

  const nextByLocale: Record<string, Record<string, unknown>> = {};
  for (const locale of params.locales) {
    const extractedLocale = params.extractedByLocale[locale];
    if (extractedLocale === undefined) {
      throw new I18nFeatureError({
        detail: `Missing extracted catalog for locale "${locale}".`,
      });
    }
    const entries: Record<string, unknown> = {};
    for (const key of ownedKeys) {
      if (!Object.hasOwn(extractedLocale, key)) {
        throw new I18nFeatureError({
          detail: `Extracted catalog for locale "${locale}" is missing key "${key}" present in "${params.defaultLocale}".`,
        });
      }
      entries[key] = extractedLocale[key];
    }
    nextByLocale[locale] = entries;
  }

  return nextByLocale;
}
