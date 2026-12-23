import { initializeGT } from "gt-react";

import { loadOptionalChunk } from "../lib/chunkReloadGuard";
import type { TranslationCatalog } from "./composeCatalog";
import { loadComposedWebTranslations } from "./featureTranslations";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// English is the source text, so it never loads a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  if (locale === DEFAULT_LOCALE) return {};
  const module: { default: TranslationCatalog } = await loadOptionalChunk(
    () => import(`./translations/${locale}.json`),
  );
  return loadComposedWebTranslations(locale, module.default);
}

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations,
});
