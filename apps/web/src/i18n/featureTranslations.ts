import {
  composeLocaleCatalog,
  type FeatureCatalogModule,
  type TranslationCatalog,
} from "./composeCatalog";

type CatalogModuleLoader = () => Promise<{ readonly default: TranslationCatalog }>;

const FEATURE_ENTRY_LOADERS = import.meta.glob<{ readonly default: TranslationCatalog }>(
  "./features/*/*.json",
);

const FEATURE_OVERRIDE_LOADERS = import.meta.glob<{ readonly default: TranslationCatalog }>(
  "./features/*/overrides/*.json",
);

const FEATURE_ENTRY_PATH = /^\.\/features\/([^/]+)\/([^/]+)\.json$/;
const FEATURE_OVERRIDE_PATH = /^\.\/features\/([^/]+)\/overrides\/([^/]+)\.json$/;

function collectLocaleLoaders(
  loaders: Readonly<Record<string, CatalogModuleLoader>>,
  pattern: RegExp,
  locale: string,
): Map<string, CatalogModuleLoader> {
  const matched = new Map<string, CatalogModuleLoader>();
  for (const [path, loader] of Object.entries(loaders)) {
    const match = pattern.exec(path);
    if (!match) continue;
    const feature = match[1];
    const fileLocale = match[2];
    if (feature === undefined || fileLocale !== locale) continue;
    matched.set(feature, loader);
  }
  return matched;
}

/**
 * Loads all feature-owned translation modules for `locale` on demand and composes them onto the
 * upstream base catalog with collision and upstream-preservation checks.
 */
export async function loadComposedWebTranslations(
  locale: string,
  base: TranslationCatalog,
): Promise<Record<string, unknown>> {
  const entryLoaders = collectLocaleLoaders(FEATURE_ENTRY_LOADERS, FEATURE_ENTRY_PATH, locale);
  const overrideLoaders = collectLocaleLoaders(
    FEATURE_OVERRIDE_LOADERS,
    FEATURE_OVERRIDE_PATH,
    locale,
  );

  const features = [...new Set([...entryLoaders.keys(), ...overrideLoaders.keys()])].toSorted(
    (left, right) => (left < right ? -1 : left > right ? 1 : 0),
  );

  const modules: ReadonlyArray<FeatureCatalogModule> = await Promise.all(
    features.map(async (feature) => {
      const loadEntries = entryLoaders.get(feature);
      const loadOverrides = overrideLoaders.get(feature);
      const [entriesModule, overridesModule] = await Promise.all([
        loadEntries ? loadEntries() : Promise.resolve(undefined),
        loadOverrides ? loadOverrides() : Promise.resolve(undefined),
      ]);
      const entries = entriesModule?.default ?? {};
      return overridesModule === undefined
        ? { feature, entries }
        : { feature, entries, overrides: overridesModule.default };
    }),
  );

  return composeLocaleCatalog({ locale, base, modules, onCollision: "warn" });
}
