type TranslationCatalog = Readonly<Record<string, unknown>>;
type JsonModuleLoader = () => Promise<{ readonly default: TranslationCatalog }>;

interface MobileNitroFeatureCatalogEntry {
  readonly feature: string;
  readonly load: Readonly<Record<string, JsonModuleLoader>>;
  readonly overrides?: Readonly<Record<string, JsonModuleLoader>>;
}

const MOBILE_NITRO_FEATURE_CATALOGS: ReadonlyArray<MobileNitroFeatureCatalogEntry> = [
  {
    feature: "environment-icons",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/environment-icons/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/environment-icons/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/environment-icons/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/environment-icons/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/environment-icons/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/environment-icons/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/environment-icons/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/environment-icons/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/environment-icons/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/environment-icons/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "keep-working",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/keep-working/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/keep-working/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/keep-working/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/keep-working/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/keep-working/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/keep-working/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/keep-working/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/keep-working/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/keep-working/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/keep-working/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "thread-status-map",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/thread-status-map/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/thread-status-map/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/thread-status-map/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/thread-status-map/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/thread-status-map/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/thread-status-map/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/thread-status-map/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/thread-status-map/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/thread-status-map/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/thread-status-map/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "mipmap-branding",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/mipmap-branding/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/mipmap-branding/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/mipmap-branding/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/mipmap-branding/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/mipmap-branding/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/mipmap-branding/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/mipmap-branding/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/mipmap-branding/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/mipmap-branding/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/mipmap-branding/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "ultra-bots",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/ultra-bots/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/ultra-bots/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/ultra-bots/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/ultra-bots/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/ultra-bots/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/ultra-bots/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/ultra-bots/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/ultra-bots/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/ultra-bots/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/ultra-bots/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "ultra-push",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/ultra-push/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/ultra-push/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/ultra-push/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/ultra-push/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/ultra-push/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/ultra-push/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/ultra-push/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/ultra-push/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/ultra-push/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/ultra-push/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "notification-center",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/notification-center/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/notification-center/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/notification-center/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/notification-center/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/notification-center/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/notification-center/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/notification-center/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/notification-center/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/notification-center/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/notification-center/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "settle-when-done",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/settle-when-done/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/settle-when-done/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/settle-when-done/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/settle-when-done/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/settle-when-done/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/settle-when-done/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/settle-when-done/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/settle-when-done/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/settle-when-done/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/settle-when-done/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "thread-favorites",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/thread-favorites/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/thread-favorites/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/thread-favorites/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/thread-favorites/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/thread-favorites/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/thread-favorites/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/thread-favorites/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/thread-favorites/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/thread-favorites/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/thread-favorites/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "supernova-mobile",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/supernova-mobile/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/supernova-mobile/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/supernova-mobile/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/supernova-mobile/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/supernova-mobile/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/supernova-mobile/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/supernova-mobile/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/supernova-mobile/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/supernova-mobile/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/supernova-mobile/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "thread-tags",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/thread-tags/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/thread-tags/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/thread-tags/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/thread-tags/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/thread-tags/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/thread-tags/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/thread-tags/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/thread-tags/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/thread-tags/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/thread-tags/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "workspace-shortcuts",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/workspace-shortcuts/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/workspace-shortcuts/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/workspace-shortcuts/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/workspace-shortcuts/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/workspace-shortcuts/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/workspace-shortcuts/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/workspace-shortcuts/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/workspace-shortcuts/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/workspace-shortcuts/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/workspace-shortcuts/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "waiting-on-you",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/waiting-on-you/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/waiting-on-you/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/waiting-on-you/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/waiting-on-you/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/waiting-on-you/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/waiting-on-you/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/waiting-on-you/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/waiting-on-you/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/waiting-on-you/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/waiting-on-you/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "picks",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/picks/de.json", { with: { type: "json" } }),
      es: () =>
        import("../../../mobile/src/i18n/features/picks/es.json", { with: { type: "json" } }),
      fr: () =>
        import("../../../mobile/src/i18n/features/picks/fr.json", { with: { type: "json" } }),
      ja: () =>
        import("../../../mobile/src/i18n/features/picks/ja.json", { with: { type: "json" } }),
      ko: () =>
        import("../../../mobile/src/i18n/features/picks/ko.json", { with: { type: "json" } }),
      pl: () =>
        import("../../../mobile/src/i18n/features/picks/pl.json", { with: { type: "json" } }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/picks/pt-BR.json", { with: { type: "json" } }),
      ru: () =>
        import("../../../mobile/src/i18n/features/picks/ru.json", { with: { type: "json" } }),
      sv: () =>
        import("../../../mobile/src/i18n/features/picks/sv.json", { with: { type: "json" } }),
      zh: () =>
        import("../../../mobile/src/i18n/features/picks/zh.json", { with: { type: "json" } }),
    },
  },
  {
    feature: "sticky-section-headers",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/sticky-section-headers/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/sticky-section-headers/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/sticky-section-headers/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/sticky-section-headers/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/sticky-section-headers/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/sticky-section-headers/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/sticky-section-headers/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/sticky-section-headers/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/sticky-section-headers/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/sticky-section-headers/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "connection-recovery",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/connection-recovery/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/connection-recovery/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/connection-recovery/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/connection-recovery/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/connection-recovery/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/connection-recovery/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/connection-recovery/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/connection-recovery/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/connection-recovery/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/connection-recovery/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "ultra-server-dashboard",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/ultra-server-dashboard/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/ultra-server-dashboard/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/ultra-server-dashboard/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/ultra-server-dashboard/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/ultra-server-dashboard/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/ultra-server-dashboard/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/ultra-server-dashboard/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/ultra-server-dashboard/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/ultra-server-dashboard/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/ultra-server-dashboard/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "autopilot",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/autopilot/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/autopilot/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/autopilot/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/autopilot/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/autopilot/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/autopilot/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/autopilot/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/autopilot/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/autopilot/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/autopilot/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "auto-environment",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/auto-environment/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/auto-environment/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/auto-environment/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/auto-environment/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/auto-environment/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/auto-environment/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/auto-environment/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/auto-environment/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/auto-environment/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/auto-environment/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "sidebar-media",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/sidebar-media/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/sidebar-media/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/sidebar-media/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/sidebar-media/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/sidebar-media/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/sidebar-media/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/sidebar-media/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/sidebar-media/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/sidebar-media/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/sidebar-media/zh.json", {
          with: { type: "json" },
        }),
    },
  },
  {
    feature: "auto-provider",
    load: {
      de: () =>
        import("../../../mobile/src/i18n/features/auto-provider/de.json", {
          with: { type: "json" },
        }),
      es: () =>
        import("../../../mobile/src/i18n/features/auto-provider/es.json", {
          with: { type: "json" },
        }),
      fr: () =>
        import("../../../mobile/src/i18n/features/auto-provider/fr.json", {
          with: { type: "json" },
        }),
      ja: () =>
        import("../../../mobile/src/i18n/features/auto-provider/ja.json", {
          with: { type: "json" },
        }),
      ko: () =>
        import("../../../mobile/src/i18n/features/auto-provider/ko.json", {
          with: { type: "json" },
        }),
      pl: () =>
        import("../../../mobile/src/i18n/features/auto-provider/pl.json", {
          with: { type: "json" },
        }),
      "pt-BR": () =>
        import("../../../mobile/src/i18n/features/auto-provider/pt-BR.json", {
          with: { type: "json" },
        }),
      ru: () =>
        import("../../../mobile/src/i18n/features/auto-provider/ru.json", {
          with: { type: "json" },
        }),
      sv: () =>
        import("../../../mobile/src/i18n/features/auto-provider/sv.json", {
          with: { type: "json" },
        }),
      zh: () =>
        import("../../../mobile/src/i18n/features/auto-provider/zh.json", {
          with: { type: "json" },
        }),
    },
  },
];

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export async function loadComposedMobileNitroTranslations(
  locale: string,
  base: TranslationCatalog,
  options?: { readonly onWarning?: (message: string) => void },
): Promise<Record<string, unknown>> {
  const composed: Record<string, unknown> = { ...base };
  const addedOwners = new Map<string, string>();
  const overrideOwners = new Map<string, string>();
  const warn =
    options?.onWarning ??
    ((message: string) => {
      console.warn(message);
    });

  const ordered = [...MOBILE_NITRO_FEATURE_CATALOGS].sort((left, right) =>
    compareStrings(left.feature, right.feature),
  );

  const loaded = await Promise.all(
    ordered.map(async (mod) => {
      const loadEntries = mod.load[locale];
      const loadOverrides = mod.overrides?.[locale];
      const [entriesModule, overridesModule] = await Promise.all([
        loadEntries ? loadEntries() : Promise.resolve(undefined),
        loadOverrides ? loadOverrides() : Promise.resolve(undefined),
      ]);
      return {
        feature: mod.feature,
        entries: entriesModule?.default ?? {},
        overrides: overridesModule?.default,
      };
    }),
  );

  for (const mod of loaded) {
    for (const key of Object.keys(mod.entries).sort(compareStrings)) {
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
      composed[key] = mod.entries[key];
    }

    if (mod.overrides !== undefined) {
      for (const key of Object.keys(mod.overrides).sort(compareStrings)) {
        if (!Object.hasOwn(base, key)) {
          warn(
            `Deliberate override in feature "${mod.feature}" (${locale}) targets unknown upstream key "${key}". Ignoring override.`,
          );
          continue;
        }
        if (Object.hasOwn(mod.entries, key)) {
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
        composed[key] = mod.overrides[key];
      }
    }
  }

  return composed;
}
