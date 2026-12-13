import { initializeGT } from "gt-react";

import type { TranslationCatalog } from "./composeCatalog";
import { loadComposedWebTranslations } from "./featureTranslations";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  const module: { default: TranslationCatalog } = await import(`./translations/${locale}.json`);
  return loadComposedWebTranslations(locale, module.default);
}

/** Sets up GT's singletons. `<I18nProvider>` names the locale and GT loads its catalog. */
export function initializeI18n(): void {
  initializeGT({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    loadTranslations,
  });
}
