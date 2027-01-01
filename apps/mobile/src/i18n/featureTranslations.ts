type TranslationCatalog = Readonly<Record<string, unknown>>;

interface MobileFeatureCatalogEntry {
  readonly feature: string;
  readonly load: Readonly<Record<string, () => TranslationCatalog>>;
  readonly overrides?: Readonly<Record<string, () => TranslationCatalog>>;
}

// Metro requires static require() paths. Each custom mobile feature registers its lazy locale
// loaders here so upstream translations/*.json stay unmodified.
const MOBILE_FEATURE_CATALOGS: ReadonlyArray<MobileFeatureCatalogEntry> = [
  {
    feature: "environment-icons",
    load: {
      de: () => require("./features/environment-icons/de.json"),
      es: () => require("./features/environment-icons/es.json"),
      fr: () => require("./features/environment-icons/fr.json"),
      ja: () => require("./features/environment-icons/ja.json"),
      ko: () => require("./features/environment-icons/ko.json"),
      pl: () => require("./features/environment-icons/pl.json"),
      "pt-BR": () => require("./features/environment-icons/pt-BR.json"),
      ru: () => require("./features/environment-icons/ru.json"),
      sv: () => require("./features/environment-icons/sv.json"),
      zh: () => require("./features/environment-icons/zh.json"),
    },
  },
  {
    feature: "keep-working",
    load: {
      de: () => require("./features/keep-working/de.json"),
      es: () => require("./features/keep-working/es.json"),
      fr: () => require("./features/keep-working/fr.json"),
      ja: () => require("./features/keep-working/ja.json"),
      ko: () => require("./features/keep-working/ko.json"),
      pl: () => require("./features/keep-working/pl.json"),
      "pt-BR": () => require("./features/keep-working/pt-BR.json"),
      ru: () => require("./features/keep-working/ru.json"),
      sv: () => require("./features/keep-working/sv.json"),
      zh: () => require("./features/keep-working/zh.json"),
    },
  },
  {
    feature: "thread-status-map",
    load: {
      de: () => require("./features/thread-status-map/de.json"),
      es: () => require("./features/thread-status-map/es.json"),
      fr: () => require("./features/thread-status-map/fr.json"),
      ja: () => require("./features/thread-status-map/ja.json"),
      ko: () => require("./features/thread-status-map/ko.json"),
      pl: () => require("./features/thread-status-map/pl.json"),
      "pt-BR": () => require("./features/thread-status-map/pt-BR.json"),
      ru: () => require("./features/thread-status-map/ru.json"),
      sv: () => require("./features/thread-status-map/sv.json"),
      zh: () => require("./features/thread-status-map/zh.json"),
    },
  },
  {
    feature: "mipmap-branding",
    load: {
      de: () => require("./features/mipmap-branding/de.json"),
      es: () => require("./features/mipmap-branding/es.json"),
      fr: () => require("./features/mipmap-branding/fr.json"),
      ja: () => require("./features/mipmap-branding/ja.json"),
      ko: () => require("./features/mipmap-branding/ko.json"),
      pl: () => require("./features/mipmap-branding/pl.json"),
      "pt-BR": () => require("./features/mipmap-branding/pt-BR.json"),
      ru: () => require("./features/mipmap-branding/ru.json"),
      sv: () => require("./features/mipmap-branding/sv.json"),
      zh: () => require("./features/mipmap-branding/zh.json"),
    },
  },
  {
    feature: "ultra-bots",
    load: {
      de: () => require("./features/ultra-bots/de.json"),
      es: () => require("./features/ultra-bots/es.json"),
      fr: () => require("./features/ultra-bots/fr.json"),
      ja: () => require("./features/ultra-bots/ja.json"),
      ko: () => require("./features/ultra-bots/ko.json"),
      pl: () => require("./features/ultra-bots/pl.json"),
      "pt-BR": () => require("./features/ultra-bots/pt-BR.json"),
      ru: () => require("./features/ultra-bots/ru.json"),
      sv: () => require("./features/ultra-bots/sv.json"),
      zh: () => require("./features/ultra-bots/zh.json"),
    },
  },
  {
    feature: "ultra-push",
    load: {
      de: () => require("./features/ultra-push/de.json"),
      es: () => require("./features/ultra-push/es.json"),
      fr: () => require("./features/ultra-push/fr.json"),
      ja: () => require("./features/ultra-push/ja.json"),
      ko: () => require("./features/ultra-push/ko.json"),
      pl: () => require("./features/ultra-push/pl.json"),
      "pt-BR": () => require("./features/ultra-push/pt-BR.json"),
      ru: () => require("./features/ultra-push/ru.json"),
      sv: () => require("./features/ultra-push/sv.json"),
      zh: () => require("./features/ultra-push/zh.json"),
    },
  },
  {
    feature: "notification-center",
    load: {
      de: () => require("./features/notification-center/de.json"),
      es: () => require("./features/notification-center/es.json"),
      fr: () => require("./features/notification-center/fr.json"),
      ja: () => require("./features/notification-center/ja.json"),
      ko: () => require("./features/notification-center/ko.json"),
      pl: () => require("./features/notification-center/pl.json"),
      "pt-BR": () => require("./features/notification-center/pt-BR.json"),
      ru: () => require("./features/notification-center/ru.json"),
      sv: () => require("./features/notification-center/sv.json"),
      zh: () => require("./features/notification-center/zh.json"),
    },
  },
  {
    feature: "settle-when-done",
    load: {
      de: () => require("./features/settle-when-done/de.json"),
      es: () => require("./features/settle-when-done/es.json"),
      fr: () => require("./features/settle-when-done/fr.json"),
      ja: () => require("./features/settle-when-done/ja.json"),
      ko: () => require("./features/settle-when-done/ko.json"),
      pl: () => require("./features/settle-when-done/pl.json"),
      "pt-BR": () => require("./features/settle-when-done/pt-BR.json"),
      ru: () => require("./features/settle-when-done/ru.json"),
      sv: () => require("./features/settle-when-done/sv.json"),
      zh: () => require("./features/settle-when-done/zh.json"),
    },
  },
  {
    feature: "thread-favorites",
    load: {
      de: () => require("./features/thread-favorites/de.json"),
      es: () => require("./features/thread-favorites/es.json"),
      fr: () => require("./features/thread-favorites/fr.json"),
      ja: () => require("./features/thread-favorites/ja.json"),
      ko: () => require("./features/thread-favorites/ko.json"),
      pl: () => require("./features/thread-favorites/pl.json"),
      "pt-BR": () => require("./features/thread-favorites/pt-BR.json"),
      ru: () => require("./features/thread-favorites/ru.json"),
      sv: () => require("./features/thread-favorites/sv.json"),
      zh: () => require("./features/thread-favorites/zh.json"),
    },
  },
  {
    feature: "supernova-mobile",
    load: {
      de: () => require("./features/supernova-mobile/de.json"),
      es: () => require("./features/supernova-mobile/es.json"),
      fr: () => require("./features/supernova-mobile/fr.json"),
      ja: () => require("./features/supernova-mobile/ja.json"),
      ko: () => require("./features/supernova-mobile/ko.json"),
      pl: () => require("./features/supernova-mobile/pl.json"),
      "pt-BR": () => require("./features/supernova-mobile/pt-BR.json"),
      ru: () => require("./features/supernova-mobile/ru.json"),
      sv: () => require("./features/supernova-mobile/sv.json"),
      zh: () => require("./features/supernova-mobile/zh.json"),
    },
  },
  {
    feature: "thread-tags",
    load: {
      de: () => require("./features/thread-tags/de.json"),
      es: () => require("./features/thread-tags/es.json"),
      fr: () => require("./features/thread-tags/fr.json"),
      ja: () => require("./features/thread-tags/ja.json"),
      ko: () => require("./features/thread-tags/ko.json"),
      pl: () => require("./features/thread-tags/pl.json"),
      "pt-BR": () => require("./features/thread-tags/pt-BR.json"),
      ru: () => require("./features/thread-tags/ru.json"),
      sv: () => require("./features/thread-tags/sv.json"),
      zh: () => require("./features/thread-tags/zh.json"),
    },
  },
  {
    feature: "workspace-shortcuts",
    load: {
      de: () => require("./features/workspace-shortcuts/de.json"),
      es: () => require("./features/workspace-shortcuts/es.json"),
      fr: () => require("./features/workspace-shortcuts/fr.json"),
      ja: () => require("./features/workspace-shortcuts/ja.json"),
      ko: () => require("./features/workspace-shortcuts/ko.json"),
      pl: () => require("./features/workspace-shortcuts/pl.json"),
      "pt-BR": () => require("./features/workspace-shortcuts/pt-BR.json"),
      ru: () => require("./features/workspace-shortcuts/ru.json"),
      sv: () => require("./features/workspace-shortcuts/sv.json"),
      zh: () => require("./features/workspace-shortcuts/zh.json"),
    },
  },
  {
    feature: "waiting-on-you",
    load: {
      de: () => require("./features/waiting-on-you/de.json"),
      es: () => require("./features/waiting-on-you/es.json"),
      fr: () => require("./features/waiting-on-you/fr.json"),
      ja: () => require("./features/waiting-on-you/ja.json"),
      ko: () => require("./features/waiting-on-you/ko.json"),
      pl: () => require("./features/waiting-on-you/pl.json"),
      "pt-BR": () => require("./features/waiting-on-you/pt-BR.json"),
      ru: () => require("./features/waiting-on-you/ru.json"),
      sv: () => require("./features/waiting-on-you/sv.json"),
      zh: () => require("./features/waiting-on-you/zh.json"),
    },
  },
  {
    feature: "picks",
    load: {
      de: () => require("./features/picks/de.json"),
      es: () => require("./features/picks/es.json"),
      fr: () => require("./features/picks/fr.json"),
      ja: () => require("./features/picks/ja.json"),
      ko: () => require("./features/picks/ko.json"),
      pl: () => require("./features/picks/pl.json"),
      "pt-BR": () => require("./features/picks/pt-BR.json"),
      ru: () => require("./features/picks/ru.json"),
      sv: () => require("./features/picks/sv.json"),
      zh: () => require("./features/picks/zh.json"),
    },
  },
  {
    feature: "sticky-section-headers",
    load: {
      de: () => require("./features/sticky-section-headers/de.json"),
      es: () => require("./features/sticky-section-headers/es.json"),
      fr: () => require("./features/sticky-section-headers/fr.json"),
      ja: () => require("./features/sticky-section-headers/ja.json"),
      ko: () => require("./features/sticky-section-headers/ko.json"),
      pl: () => require("./features/sticky-section-headers/pl.json"),
      "pt-BR": () => require("./features/sticky-section-headers/pt-BR.json"),
      ru: () => require("./features/sticky-section-headers/ru.json"),
      sv: () => require("./features/sticky-section-headers/sv.json"),
      zh: () => require("./features/sticky-section-headers/zh.json"),
    },
  },
  {
    feature: "connection-recovery",
    load: {
      de: () => require("./features/connection-recovery/de.json"),
      es: () => require("./features/connection-recovery/es.json"),
      fr: () => require("./features/connection-recovery/fr.json"),
      ja: () => require("./features/connection-recovery/ja.json"),
      ko: () => require("./features/connection-recovery/ko.json"),
      pl: () => require("./features/connection-recovery/pl.json"),
      "pt-BR": () => require("./features/connection-recovery/pt-BR.json"),
      ru: () => require("./features/connection-recovery/ru.json"),
      sv: () => require("./features/connection-recovery/sv.json"),
      zh: () => require("./features/connection-recovery/zh.json"),
    },
  },
  {
    feature: "ultra-server-dashboard",
    load: {
      de: () => require("./features/ultra-server-dashboard/de.json"),
      es: () => require("./features/ultra-server-dashboard/es.json"),
      fr: () => require("./features/ultra-server-dashboard/fr.json"),
      ja: () => require("./features/ultra-server-dashboard/ja.json"),
      ko: () => require("./features/ultra-server-dashboard/ko.json"),
      pl: () => require("./features/ultra-server-dashboard/pl.json"),
      "pt-BR": () => require("./features/ultra-server-dashboard/pt-BR.json"),
      ru: () => require("./features/ultra-server-dashboard/ru.json"),
      sv: () => require("./features/ultra-server-dashboard/sv.json"),
      zh: () => require("./features/ultra-server-dashboard/zh.json"),
    },
  },
  {
    feature: "autopilot",
    load: {
      de: () => require("./features/autopilot/de.json"),
      es: () => require("./features/autopilot/es.json"),
      fr: () => require("./features/autopilot/fr.json"),
      ja: () => require("./features/autopilot/ja.json"),
      ko: () => require("./features/autopilot/ko.json"),
      pl: () => require("./features/autopilot/pl.json"),
      "pt-BR": () => require("./features/autopilot/pt-BR.json"),
      ru: () => require("./features/autopilot/ru.json"),
      sv: () => require("./features/autopilot/sv.json"),
      zh: () => require("./features/autopilot/zh.json"),
    },
  },
  {
    feature: "auto-environment",
    load: {
      de: () => require("./features/auto-environment/de.json"),
      es: () => require("./features/auto-environment/es.json"),
      fr: () => require("./features/auto-environment/fr.json"),
      ja: () => require("./features/auto-environment/ja.json"),
      ko: () => require("./features/auto-environment/ko.json"),
      pl: () => require("./features/auto-environment/pl.json"),
      "pt-BR": () => require("./features/auto-environment/pt-BR.json"),
      ru: () => require("./features/auto-environment/ru.json"),
      sv: () => require("./features/auto-environment/sv.json"),
      zh: () => require("./features/auto-environment/zh.json"),
    },
  },
  {
    feature: "sidebar-media",
    load: {
      de: () => require("./features/sidebar-media/de.json"),
      es: () => require("./features/sidebar-media/es.json"),
      fr: () => require("./features/sidebar-media/fr.json"),
      ja: () => require("./features/sidebar-media/ja.json"),
      ko: () => require("./features/sidebar-media/ko.json"),
      pl: () => require("./features/sidebar-media/pl.json"),
      "pt-BR": () => require("./features/sidebar-media/pt-BR.json"),
      ru: () => require("./features/sidebar-media/ru.json"),
      sv: () => require("./features/sidebar-media/sv.json"),
      zh: () => require("./features/sidebar-media/zh.json"),
    },
  },
  {
    feature: "auto-provider",
    load: {
      de: () => require("./features/auto-provider/de.json"),
      es: () => require("./features/auto-provider/es.json"),
      fr: () => require("./features/auto-provider/fr.json"),
      ja: () => require("./features/auto-provider/ja.json"),
      ko: () => require("./features/auto-provider/ko.json"),
      pl: () => require("./features/auto-provider/pl.json"),
      "pt-BR": () => require("./features/auto-provider/pt-BR.json"),
      ru: () => require("./features/auto-provider/ru.json"),
      sv: () => require("./features/auto-provider/sv.json"),
      zh: () => require("./features/auto-provider/zh.json"),
    },
  },
];

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function composeMobileTranslations(
  locale: string,
  base: TranslationCatalog,
  options?: { readonly onWarning?: (message: string) => void },
): Record<string, unknown> {
  const composed: Record<string, unknown> = { ...base };
  const addedOwners = new Map<string, string>();
  const overrideOwners = new Map<string, string>();
  const warn =
    options?.onWarning ??
    ((message: string) => {
      console.warn(message);
    });

  const ordered = [...MOBILE_FEATURE_CATALOGS].sort((left, right) =>
    compareStrings(left.feature, right.feature),
  );

  for (const mod of ordered) {
    const loadEntries = mod.load[locale];
    const entries = loadEntries ? loadEntries() : {};
    for (const key of Object.keys(entries).sort(compareStrings)) {
      if (Object.hasOwn(base, key)) {
        warn(
          `Feature translation "${mod.feature}" (${locale}) redefines upstream key "${key}". ` +
            `Keeping upstream translation; move deliberate overrides into features/${mod.feature}/overrides/${locale}.json.`,
        );
        continue;
      }
      const existingOwner = addedOwners.get(key);
      if (existingOwner !== undefined) {
        warn(
          `Translation key collision on "${key}" (${locale}) between features "${existingOwner}" and "${mod.feature}". ` +
            `Keeping "${existingOwner}" translation.`,
        );
        continue;
      }
      addedOwners.set(key, mod.feature);
      composed[key] = entries[key];
    }

    const loadOverrides = mod.overrides?.[locale];
    if (loadOverrides !== undefined) {
      const overrides = loadOverrides();
      for (const key of Object.keys(overrides).sort(compareStrings)) {
        if (!Object.hasOwn(base, key)) {
          warn(
            `Deliberate override in feature "${mod.feature}" (${locale}) targets unknown upstream key "${key}". Ignoring override.`,
          );
          continue;
        }
        if (Object.hasOwn(entries, key)) {
          warn(
            `Feature "${mod.feature}" (${locale}) defines key "${key}" in both entries and overrides. Keeping upstream translation.`,
          );
          continue;
        }
        const existingOverrideOwner = overrideOwners.get(key);
        if (existingOverrideOwner !== undefined) {
          warn(
            `Deliberate override collision on upstream key "${key}" (${locale}) between features "${existingOverrideOwner}" and "${mod.feature}". ` +
              `Keeping upstream translation.`,
          );
          composed[key] = base[key];
          continue;
        }
        overrideOwners.set(key, mod.feature);
        composed[key] = overrides[key];
      }
    }
  }

  return composed;
}
