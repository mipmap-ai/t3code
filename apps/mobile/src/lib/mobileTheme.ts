// The theme derivation is shared with apps/mobile-nitro.
export * from "@t3tools/shared/mobileTheme";

import {
  DEFAULT_MOBILE_THEME_ID,
  MOBILE_THEME_IDS,
  type MobileThemeId,
  type MobileThemeIds,
} from "@t3tools/shared/mobileTheme";

import { ULTRA_APPLICATION_ID } from "./mobileBranding";

export const ULTRA_DEFAULT_THEME_ID = "supernova" satisfies MobileThemeId;

const ULTRA_IOS_URL_SCHEME = "ultra";
const ULTRA_IOS_SLUG = "ultra";

export interface MobileThemeProfileContext {
  readonly platform?: string | null | undefined;
  readonly expoConfig?:
    | {
        readonly scheme?: string | readonly string[] | null | undefined;
        readonly slug?: string | null | undefined;
        readonly android?: { readonly package?: string | null | undefined } | null | undefined;
        readonly ios?:
          | {
              readonly bundleIdentifier?: string | null | undefined;
            }
          | null
          | undefined;
        readonly extra?: Readonly<Record<string, unknown>> | null | undefined;
      }
    | null
    | undefined;
}

function hasUltraUrlScheme(scheme: string | readonly string[] | null | undefined): boolean {
  if (typeof scheme === "string") return scheme === ULTRA_IOS_URL_SCHEME;
  return Array.isArray(scheme) && scheme.includes(ULTRA_IOS_URL_SCHEME);
}

function isUltraIosTestFlightEnabled(
  extra: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  const ultraIosTestFlight = extra?.ultraIosTestFlight;
  return (
    typeof ultraIosTestFlight === "object" &&
    ultraIosTestFlight !== null &&
    "enabled" in ultraIosTestFlight &&
    ultraIosTestFlight.enabled === true
  );
}

export function isUltraIosThemeProfile(context: MobileThemeProfileContext): boolean {
  if (context.platform !== "ios") return false;
  const expoConfig = context.expoConfig;
  if (!expoConfig) return false;
  return (
    isUltraIosTestFlightEnabled(expoConfig.extra) ||
    hasUltraUrlScheme(expoConfig.scheme) ||
    expoConfig.slug === ULTRA_IOS_SLUG ||
    expoConfig.ios?.bundleIdentifier === ULTRA_APPLICATION_ID
  );
}

export function resolveDefaultMobileThemeId(context: MobileThemeProfileContext): MobileThemeId {
  const isUltraAndroid =
    context.platform === "android" && context.expoConfig?.android?.package === ULTRA_APPLICATION_ID;
  return isUltraAndroid || isUltraIosThemeProfile(context)
    ? ULTRA_DEFAULT_THEME_ID
    : DEFAULT_MOBILE_THEME_ID;
}

function normalizeMobileThemeIdWithDefault(
  value: unknown,
  defaultThemeId: MobileThemeId,
): MobileThemeId {
  return typeof value === "string" && (MOBILE_THEME_IDS as readonly string[]).includes(value)
    ? (value as MobileThemeId)
    : defaultThemeId;
}

export function resolveProfileMobileThemeIds(
  preferences: {
    readonly themeId?: unknown;
    readonly lightThemeId?: unknown;
    readonly darkThemeId?: unknown;
  },
  defaultThemeId: MobileThemeId = DEFAULT_MOBILE_THEME_ID,
): MobileThemeIds {
  const legacyThemeId = normalizeMobileThemeIdWithDefault(preferences.themeId, defaultThemeId);
  return {
    light:
      preferences.lightThemeId === undefined
        ? legacyThemeId
        : normalizeMobileThemeIdWithDefault(preferences.lightThemeId, defaultThemeId),
    dark:
      preferences.darkThemeId === undefined
        ? legacyThemeId
        : normalizeMobileThemeIdWithDefault(preferences.darkThemeId, defaultThemeId),
  };
}
