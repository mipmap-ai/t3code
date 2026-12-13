export type TranslationCatalog = Readonly<Record<string, unknown>>;

export interface FeatureCatalogModule {
  readonly feature: string;
  readonly entries: TranslationCatalog;
  readonly overrides?: TranslationCatalog;
}

export interface MultiLocaleFeatureModule {
  readonly feature: string;
  readonly locales: Readonly<Record<string, TranslationCatalog>>;
  readonly overrides?: Readonly<Record<string, TranslationCatalog>>;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sortedKeys(record: TranslationCatalog): ReadonlyArray<string> {
  return Object.keys(record).toSorted(compareStrings);
}

function assertKeyParity(params: {
  readonly scope: string;
  readonly defaultLocale: string;
  readonly locale: string;
  readonly expectedKeys: ReadonlyArray<string>;
  readonly actual: TranslationCatalog;
}): void {
  const expectedSet = new Set(params.expectedKeys);
  const actualKeys = sortedKeys(params.actual);
  const actualSet = new Set(actualKeys);

  const missing = params.expectedKeys.filter((key) => !actualSet.has(key));
  const extra = actualKeys.filter((key) => !expectedSet.has(key));
  if (missing.length === 0 && extra.length === 0) return;

  const parts: Array<string> = [];
  if (missing.length > 0) parts.push(`missing ${missing.length} key(s): ${missing.join(", ")}`);
  if (extra.length > 0) parts.push(`extra ${extra.length} key(s): ${extra.join(", ")}`);
  throw new Error(
    `Translation parity mismatch in ${params.scope} (${params.locale} vs ${params.defaultLocale}): ${parts.join("; ")}`,
  );
}

export type CollisionMode = "throw" | "warn";

/**
 * Deterministically composes one locale's upstream catalog with feature-owned modules and explicit
 * overrides. In strict mode ("throw", default for CI), rejects inter-feature collisions,
 * accidental upstream shadowing, and dangling or conflicting overrides. In runtime mode ("warn"),
 * preserves working translations, prefers upstream on upstream/override collisions, and warns.
 */
export function composeLocaleCatalog(params: {
  readonly locale: string;
  readonly base: TranslationCatalog;
  readonly modules: ReadonlyArray<FeatureCatalogModule>;
  readonly onCollision?: CollisionMode;
  readonly onWarning?: (message: string) => void;
}): Record<string, unknown> {
  const composed: Record<string, unknown> = { ...params.base };
  const addedOwners = new Map<string, string>();
  const overrideOwners = new Map<string, string>();
  const mode = params.onCollision ?? "throw";
  const warn =
    params.onWarning ??
    ((message: string) => {
      console.warn(message);
    });

  const handleConflict = (message: string): void => {
    if (mode === "warn") {
      warn(message);
      return;
    }
    throw new Error(message);
  };

  const orderedModules = [...params.modules].toSorted((left, right) =>
    compareStrings(left.feature, right.feature),
  );

  for (const mod of orderedModules) {
    for (const key of sortedKeys(mod.entries)) {
      if (Object.hasOwn(params.base, key)) {
        handleConflict(
          `Feature translation "${mod.feature}" (${params.locale}) redefines upstream key "${key}". ` +
            `Move deliberate upstream overrides into features/${mod.feature}/overrides/${params.locale}.json.`,
        );
        continue;
      }
      const existingOwner = addedOwners.get(key);
      if (existingOwner !== undefined) {
        handleConflict(
          `Translation key collision on "${key}" (${params.locale}) between features "${existingOwner}" and "${mod.feature}".`,
        );
        continue;
      }
      addedOwners.set(key, mod.feature);
      composed[key] = mod.entries[key];
    }

    if (mod.overrides !== undefined) {
      for (const key of sortedKeys(mod.overrides)) {
        if (!Object.hasOwn(params.base, key)) {
          handleConflict(
            `Deliberate override in feature "${mod.feature}" (${params.locale}) targets unknown upstream key "${key}".`,
          );
          continue;
        }
        if (Object.hasOwn(mod.entries, key)) {
          handleConflict(
            `Feature "${mod.feature}" (${params.locale}) defines key "${key}" in both entries and overrides.`,
          );
          continue;
        }
        const existingOverrideOwner = overrideOwners.get(key);
        if (existingOverrideOwner !== undefined) {
          handleConflict(
            `Deliberate override collision on upstream key "${key}" (${params.locale}) between features "${existingOverrideOwner}" and "${mod.feature}".`,
          );
          composed[key] = params.base[key];
          continue;
        }
        overrideOwners.set(key, mod.feature);
        composed[key] = mod.overrides[key];
      }
    }
  }

  return composed;
}

/**
 * Validates full locale coverage and key parity for upstream base catalogs and every feature module
 * (including any deliberate override tables).
 */
export function validateFeatureModulesParity(params: {
  readonly locales: ReadonlyArray<string>;
  readonly defaultLocale: string;
  readonly baseByLocale: Readonly<Record<string, TranslationCatalog>>;
  readonly modules: ReadonlyArray<MultiLocaleFeatureModule>;
}): void {
  const defaultBase = params.baseByLocale[params.defaultLocale];
  if (defaultBase === undefined) {
    throw new Error(`Missing upstream base catalog for default locale "${params.defaultLocale}".`);
  }
  const expectedBaseKeys = sortedKeys(defaultBase);

  for (const locale of params.locales) {
    const baseCatalog = params.baseByLocale[locale];
    if (baseCatalog === undefined) {
      throw new Error(`Missing upstream base catalog for locale "${locale}".`);
    }
    if (locale !== params.defaultLocale) {
      assertKeyParity({
        scope: "upstream base catalog",
        defaultLocale: params.defaultLocale,
        locale,
        expectedKeys: expectedBaseKeys,
        actual: baseCatalog,
      });
    }
  }

  const orderedModules = [...params.modules].toSorted((left, right) =>
    compareStrings(left.feature, right.feature),
  );

  const seenFeatures = new Set<string>();
  for (const mod of orderedModules) {
    if (seenFeatures.has(mod.feature)) {
      throw new Error(`Duplicate feature translation module "${mod.feature}".`);
    }
    seenFeatures.add(mod.feature);

    const defaultEntries = mod.locales[params.defaultLocale];
    if (defaultEntries === undefined) {
      throw new Error(
        `Feature translation module "${mod.feature}" is missing default locale "${params.defaultLocale}".`,
      );
    }
    const expectedFeatureKeys = sortedKeys(defaultEntries);

    for (const locale of params.locales) {
      const entries = mod.locales[locale];
      if (entries === undefined) {
        throw new Error(
          `Feature translation module "${mod.feature}" is missing locale "${locale}".`,
        );
      }
      if (locale !== params.defaultLocale) {
        assertKeyParity({
          scope: `feature "${mod.feature}"`,
          defaultLocale: params.defaultLocale,
          locale,
          expectedKeys: expectedFeatureKeys,
          actual: entries,
        });
      }
    }

    if (mod.overrides !== undefined) {
      const defaultOverrides = mod.overrides[params.defaultLocale];
      if (defaultOverrides === undefined) {
        throw new Error(
          `Feature translation overrides for "${mod.feature}" are missing default locale "${params.defaultLocale}".`,
        );
      }
      const expectedOverrideKeys = sortedKeys(defaultOverrides);

      for (const locale of params.locales) {
        const overrides = mod.overrides[locale];
        if (overrides === undefined) {
          throw new Error(
            `Feature translation overrides for "${mod.feature}" are missing locale "${locale}".`,
          );
        }
        if (locale !== params.defaultLocale) {
          assertKeyParity({
            scope: `feature "${mod.feature}" overrides`,
            defaultLocale: params.defaultLocale,
            locale,
            expectedKeys: expectedOverrideKeys,
            actual: overrides,
          });
        }
      }
    }
  }
}

/**
 * Validates parity across all locales and returns deterministically composed catalogs for every
 * supported locale.
 */
export function composeAllLocales(params: {
  readonly locales: ReadonlyArray<string>;
  readonly defaultLocale: string;
  readonly baseByLocale: Readonly<Record<string, TranslationCatalog>>;
  readonly modules: ReadonlyArray<MultiLocaleFeatureModule>;
}): Record<string, Record<string, unknown>> {
  validateFeatureModulesParity(params);

  const result: Record<string, Record<string, unknown>> = {};
  for (const locale of params.locales) {
    const base = params.baseByLocale[locale];
    if (base === undefined) {
      throw new Error(`Missing upstream base catalog for locale "${locale}".`);
    }
    const localeModules: Array<FeatureCatalogModule> = params.modules.map((mod) => {
      const entries = mod.locales[locale];
      if (entries === undefined) {
        throw new Error(
          `Feature translation module "${mod.feature}" is missing locale "${locale}".`,
        );
      }
      const overrides = mod.overrides?.[locale];
      return overrides === undefined
        ? { feature: mod.feature, entries }
        : { feature: mod.feature, entries, overrides };
    });
    result[locale] = composeLocaleCatalog({
      locale,
      base,
      modules: localeModules,
    });
  }

  return result;
}
