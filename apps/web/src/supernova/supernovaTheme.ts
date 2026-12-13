import {
  MOBILE_BUILT_IN_THEMES,
  type ThemeColors,
  type ThemeDefinition,
} from "@t3tools/shared/themePalettes";
import supernovaPreset from "./supernova.json";

export const SUPERNOVA_THEME_ID = "supernova" as const;

const SHARED_SUPERNOVA = MOBILE_BUILT_IN_THEMES.find((theme) => theme.id === SUPERNOVA_THEME_ID);

if (!SHARED_SUPERNOVA) {
  throw new Error("Missing shared Supernova theme definition.");
}

const SUPERNOVA_DARK_COLORS: ThemeColors = {
  ...SHARED_SUPERNOVA.colors,
  canvas: supernovaPreset.canvas,
  accent: supernovaPreset.accent,
  ...supernovaPreset.colors,
};

const SUPERNOVA_LIGHT_COLORS: ThemeColors = {
  ...(SHARED_SUPERNOVA.variants?.light ?? SHARED_SUPERNOVA.colors),
  ...supernovaPreset.variants.light,
};

export const SUPERNOVA_THEME: ThemeDefinition = {
  id: SUPERNOVA_THEME_ID,
  label: supernovaPreset.name,
  appearance: supernovaPreset.appearance === "light" ? "light" : "dark",
  colors: SUPERNOVA_DARK_COLORS,
  variants: {
    light: SUPERNOVA_LIGHT_COLORS,
  },
  css: supernovaPreset.css,
};

export function isUltraDesktop(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.desktopBridge?.getAppBranding?.()?.baseName === "Ultra";
  } catch {
    return false;
  }
}
