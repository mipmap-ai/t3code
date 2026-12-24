import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { isReservedThemeId } from "@t3tools/shared/themeFile";
import {
  getThemeDefinition,
  invalidateCustomThemes,
  SUPERNOVA_THEME,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
} from "../themePalette";
import {
  getThemeSnapshot,
  readThemePreference,
  refreshTheme,
  setAppearanceMode,
  setTheme,
} from "./useTheme";

const THEME_STORAGE_KEY = "t3code:theme";

function stubEnvironment(options: {
  storage?: Record<string, string>;
  prefersDark: boolean;
  desktopBaseName?: string;
}) {
  const store = new Map<string, string>(Object.entries(options.storage ?? {}));
  const setDesktopTheme = vi.fn(async () => undefined);
  vi.stubGlobal("window", {
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: options.prefersDark,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
    ...(options.desktopBaseName !== undefined
      ? {
          desktopBridge: {
            setTheme: setDesktopTheme,
            getAppBranding: () => ({
              baseName: options.desktopBaseName,
              displayName: options.desktopBaseName,
              stageLabel: null,
            }),
          },
        }
      : {}),
  });
  invalidateCustomThemes();
  refreshTheme();
  return { store, setDesktopTheme };
}

afterEach(() => {
  vi.unstubAllGlobals();
  invalidateCustomThemes();
});

describe("useTheme Ultra desktop Supernova default", () => {
  it("bundles the Supernova · Parallax preset with Prism CSS while keeping supernova non-reserved", () => {
    expect(isReservedThemeId("supernova")).toBe(false);
    const definition = getThemeDefinition("supernova");
    expect(definition).toEqual(SUPERNOVA_THEME);
    expect(definition?.label).toBe("Supernova · Parallax");
    expect(definition?.css?.match(/--sn-ribbon: url\("data:image\/svg\+xml,/g)).toHaveLength(2);
    expect(definition?.css).toContain("--sn-low");
    expect(definition?.css).toContain("--sn-empty");
    expect(definition?.css).toContain("data:image/webp;base64,");
  });

  it("defaults fresh Ultra desktop profiles to Supernova and follows preferred dark/light", () => {
    stubEnvironment({ prefersDark: true, desktopBaseName: "Ultra" });
    expect(readThemePreference()).toBe("supernova");
    expect(getThemeSnapshot()).toMatchObject({
      theme: "supernova",
      appearanceMode: "system",
      followSystem: true,
      resolvedTheme: "dark",
    });

    stubEnvironment({ prefersDark: false, desktopBaseName: "Ultra" });
    expect(readThemePreference()).toBe("supernova");
    expect(getThemeSnapshot()).toMatchObject({
      theme: "supernova",
      appearanceMode: "system",
      followSystem: true,
      resolvedTheme: "light",
    });
  });

  it("respects explicit appearance mode on fresh Ultra desktop profiles", () => {
    stubEnvironment({ prefersDark: true, desktopBaseName: "Ultra" });
    expect(setAppearanceMode("light")).toBe(true);
    expect(getThemeSnapshot()).toMatchObject({
      theme: "supernova",
      appearanceMode: "light",
      followSystem: false,
      resolvedTheme: "light",
    });

    stubEnvironment({
      storage: { [THEME_APPEARANCE_MODE_STORAGE_KEY]: "dark" },
      prefersDark: false,
      desktopBaseName: "Ultra",
    });
    expect(getThemeSnapshot()).toMatchObject({
      theme: "supernova",
      appearanceMode: "dark",
      followSystem: false,
      resolvedTheme: "dark",
    });
  });

  it("keeps explicit existing choices and stock reset selections on Ultra desktop", () => {
    stubEnvironment({
      storage: { [THEME_STORAGE_KEY]: "ocean" },
      prefersDark: true,
      desktopBaseName: "Ultra",
    });
    expect(readThemePreference()).toBe("ocean");

    const { store } = stubEnvironment({ prefersDark: true, desktopBaseName: "Ultra" });
    expect(setTheme("system")).toBe(true);
    expect(store.get(THEME_STORAGE_KEY)).toBe("system");
    expect(readThemePreference()).toBe("system");
    expect(getThemeSnapshot()).toMatchObject({
      theme: "system",
      appearanceMode: "system",
      resolvedTheme: "dark",
    });

    for (const stock of ["light", "dark", "system"] as const) {
      stubEnvironment({
        storage: { [THEME_STORAGE_KEY]: stock },
        prefersDark: true,
        desktopBaseName: "Ultra",
      });
      expect(readThemePreference()).toBe(stock);
    }
  });

  it("keeps non-Ultra desktop and web fresh profiles on stock system theme", () => {
    stubEnvironment({ prefersDark: true, desktopBaseName: "T3 Code" });
    expect(readThemePreference()).toBe("system");

    stubEnvironment({ prefersDark: true });
    expect(readThemePreference()).toBe("system");
  });
});
