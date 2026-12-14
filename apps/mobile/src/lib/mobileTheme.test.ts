import { describe, expect, it } from "vite-plus/test";
import {
  BUILT_IN_THEME_IDS,
  BUILT_IN_THEMES,
  MOBILE_BUILT_IN_THEMES,
  MOBILE_PALETTE_THEME_IDS,
  RESERVED_THEME_IDS,
  T3_CHAT_THEME,
  T3_CODE_LIGHT_THEME_COLORS,
  T3_CODE_DARK_THEME_COLORS,
  UNPUBLISHABLE_THEME_IDS,
  getThemeColorsForAppearance,
} from "@t3tools/shared/themePalettes";
import {
  readDefaultMobileThemeVariables,
  readGeneratedMobileThemeVariables,
} from "./mobileTheme.test-support";
import { getMobileThemeRuntimeVariables } from "./mobileThemeVariables";

import {
  createMobileThemeSelectionPatch,
  createMobileThemeVariables,
  DEFAULT_MOBILE_THEME_ID,
  flattenThemeColor,
  getMobileThemeVariables,
  isUltraIosThemeProfile,
  MOBILE_THEME_OPTIONS,
  resolveDefaultMobileThemeId,
  resolveMobileThemeIds,
  resolveProfileMobileThemeIds,
  themeColorWithAlpha,
  themeColorToNativeColor,
  ULTRA_DEFAULT_THEME_ID,
} from "./mobileTheme";

function relativeLuminance(hex: string): number {
  const channels = hex
    .slice(1)
    .match(/.{2}/g)!
    .map((channel) => Number.parseInt(channel, 16) / 255)
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(first: string, second: string): number {
  const firstLuminance = relativeLuminance(first);
  const secondLuminance = relativeLuminance(second);
  return (
    (Math.max(firstLuminance, secondLuminance) + 0.05) /
    (Math.min(firstLuminance, secondLuminance) + 0.05)
  );
}

describe("mobile themes", () => {
  it("declares every runtime theme variable in the static stylesheet", () => {
    const generatedVariables = createMobileThemeVariables(T3_CHAT_THEME.colors, "light");
    expect(Object.keys(readDefaultMobileThemeVariables("light")).sort()).toEqual(
      Object.keys(generatedVariables).sort(),
    );
    expect(Object.keys(readDefaultMobileThemeVariables("dark")).sort()).toEqual(
      Object.keys(generatedVariables).sort(),
    );
  });

  it.each(MOBILE_PALETTE_THEME_IDS)(
    "uses the web color roles for %s in both appearances",
    (themeId) => {
      for (const appearance of ["light", "dark"] as const) {
        const theme = MOBILE_BUILT_IN_THEMES.find((candidate) => candidate.id === themeId);
        const colors = theme
          ? getThemeColorsForAppearance(theme, appearance)!
          : appearance === "dark"
            ? T3_CODE_DARK_THEME_COLORS
            : T3_CODE_LIGHT_THEME_COLORS;
        const variables =
          themeId === DEFAULT_MOBILE_THEME_ID
            ? readDefaultMobileThemeVariables(appearance)
            : getMobileThemeVariables(themeId, appearance);
        expect(variables["--color-screen"]).toBe(themeColorToNativeColor(colors.canvas));
        expect(variables["--color-thread-canvas"]).toBe(variables["--color-screen"]);
        expect(variables["--color-drawer"]).toBe(themeColorToNativeColor(colors.sidebar));
        expect(variables["--color-thread-hover"]).toBe(
          themeColorToNativeColor(colors.sidebarRowHover),
        );
        expect(variables["--color-card"]).toBe(themeColorToNativeColor(colors.surface));
        expect(variables["--color-composer-surface"]).toBe(
          themeColorWithAlpha(
            variables["--color-grouped-card"],
            appearance === "dark" ? 0.9 : 0.94,
          ),
        );
        expect(variables["--color-thread-selected"]).toBe(
          themeColorToNativeColor(colors.sidebarRowActive),
        );
        expect(variables["--color-thread-selected-foreground"]).toBe(
          themeColorToNativeColor(colors.sidebarForeground),
        );
        expect(variables["--color-primary"]).toBe(themeColorToNativeColor(colors.messageAction));
        if (themeId !== DEFAULT_MOBILE_THEME_ID) {
          expect(variables["--color-user-bubble"]).toBe(
            themeColorToNativeColor(colors.messageSurface),
          );
        }
        expect(
          contrastRatio(variables["--color-foreground"], variables["--color-screen"]),
        ).toBeGreaterThanOrEqual(4.5);
        for (const [foreground, surface] of [
          ["--color-drawer-foreground", "--color-drawer"],
          ["--color-drawer-foreground-muted", "--color-drawer"],
          ["--color-drawer-foreground", "--color-thread-hover"],
          ["--color-drawer-foreground-muted", "--color-thread-hover"],
          ["--color-thread-selected-foreground-muted", "--color-thread-selected"],
          ["--color-primary-foreground", "--color-primary"],
          ["--color-primary-text", "--color-screen"],
          ["--color-primary-text", "--color-card"],
          ["--color-primary-text", "--color-card-alt"],
          ["--color-primary-text", "--color-sheet-solid"],
          ["--color-foreground", "--color-sheet-solid"],
          ["--color-foreground-muted", "--color-sheet-solid"],
          ["--color-primary-text", "--color-grouped-card"],
          ["--color-foreground", "--color-grouped-card"],
          ["--color-foreground-muted", "--color-grouped-card"],
          ["--color-placeholder", "--color-grouped-card"],
          ["--color-secondary-foreground", "--color-secondary"],
          ["--color-user-bubble-foreground", "--color-user-bubble"],
          ["--color-warning-foreground", "--color-warning"],
          ["--color-danger-foreground", "--color-danger"],
          ["--color-md-body", "--color-screen"],
          ["--color-md-strong", "--color-screen"],
          ["--color-md-link", "--color-screen"],
          ["--color-md-code-text", "--color-md-code-bg"],
        ] as const) {
          expect(
            contrastRatio(variables[foreground], variables[surface]),
            `${appearance}: ${foreground} on ${surface}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(
          contrastRatio(
            variables["--color-thread-selected-foreground"],
            variables["--color-thread-selected"],
          ),
        ).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it.each(MOBILE_PALETTE_THEME_IDS)("separates %s filled groups from their sheets", (themeId) => {
    for (const appearance of ["light", "dark"] as const) {
      const generated = readGeneratedMobileThemeVariables(
        themeId === DEFAULT_MOBILE_THEME_ID ? appearance : `${themeId}-${appearance}`,
      );
      expect(generated).toEqual(getMobileThemeVariables(themeId, appearance));
      for (const platform of ["ios", "android"]) {
        const variables = getMobileThemeRuntimeVariables(themeId, appearance, platform);
        const sheet = variables["--color-sheet-solid"];
        const group = variables["--color-grouped-card"];
        expect(
          contrastRatio(group, sheet),
          `${platform} ${appearance}: grouped surface on sheet`,
        ).toBeGreaterThanOrEqual(1.025);
        for (const role of [
          "--color-foreground",
          "--color-foreground-secondary",
          "--color-foreground-muted",
          "--color-placeholder",
          "--color-primary-text",
        ] as const) {
          expect(
            contrastRatio(variables[role], group),
            `${platform} ${appearance}: ${role} on grouped surface`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        if (platform === "android") {
          const header = flattenThemeColor(variables["--color-header"], sheet);
          for (const role of ["--color-header-foreground", "--color-foreground-muted"] as const) {
            expect(
              contrastRatio(variables[role], header),
              `${appearance}: ${role} on Android header`,
            ).toBeGreaterThanOrEqual(4.5);
          }
          if (appearance === "dark") {
            for (const surface of [variables["--color-screen"], header]) {
              expect(
                contrastRatio(group, surface),
                `dark grouped surface on Android ${surface}`,
              ).toBeGreaterThanOrEqual(1.2);
            }
          }
        }
        const selected = variables["--color-thread-selected"];
        expect(
          contrastRatio(selected, flattenThemeColor(variables["--color-drawer"], sheet)),
          `${platform} ${appearance}: selected row on drawer`,
        ).toBeGreaterThanOrEqual(1.2);
        for (const role of [
          "--color-thread-selected-foreground",
          "--color-thread-selected-foreground-muted",
        ] as const) {
          expect(
            contrastRatio(variables[role], selected),
            `${platform} ${appearance}: ${role} on selected row`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(
          contrastRatio(variables["--color-foreground-muted"], variables["--color-secondary"]),
          `${platform} ${appearance}: muted label on secondary surface`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps supernova publishable as a desktop/web environment theme", () => {
    expect(MOBILE_PALETTE_THEME_IDS).toContain("supernova");
    expect(BUILT_IN_THEME_IDS).not.toContain("supernova");
    expect(BUILT_IN_THEMES.some((theme) => theme.id === "supernova")).toBe(false);
    expect(RESERVED_THEME_IDS.has("supernova")).toBe(false);
    expect(UNPUBLISHABLE_THEME_IDS.has("supernova")).toBe(false);
  });

  it("migrates one theme choice to both appearances and preserves independent choices", () => {
    expect(resolveMobileThemeIds({ themeId: "grove" })).toEqual({
      light: "grove",
      dark: "grove",
    });
    expect(
      resolveMobileThemeIds({ themeId: "grove", lightThemeId: "iris", darkThemeId: "ocean" }),
    ).toEqual({ light: "iris", dark: "ocean" });
    expect(resolveMobileThemeIds({ themeId: "grove", lightThemeId: "missing" })).toEqual({
      light: DEFAULT_MOBILE_THEME_ID,
      dark: "grove",
    });
  });

  it("defaults fresh Ultra iOS profiles to the real supernova preset without affecting unrelated profiles", () => {
    expect(ULTRA_DEFAULT_THEME_ID).toBe("supernova");
    expect(MOBILE_PALETTE_THEME_IDS).toContain(ULTRA_DEFAULT_THEME_ID);
    expect(MOBILE_THEME_OPTIONS.some((option) => option.id === ULTRA_DEFAULT_THEME_ID)).toBe(true);

    const ultraTestFlightConfig = {
      slug: "ultra",
      scheme: "ultra",
      ios: { bundleIdentifier: "ai.mipmap.ultra" },
      extra: { ultraIosTestFlight: { enabled: true } },
    };
    expect(isUltraIosThemeProfile({ platform: "ios", expoConfig: ultraTestFlightConfig })).toBe(
      true,
    );
    expect(
      resolveDefaultMobileThemeId({ platform: "ios", expoConfig: ultraTestFlightConfig }),
    ).toBe("supernova");
    expect(
      resolveDefaultMobileThemeId({
        platform: "ios",
        expoConfig: { extra: { ultraIosTestFlight: { enabled: true } } },
      }),
    ).toBe("supernova");
    expect(
      resolveDefaultMobileThemeId({
        platform: "ios",
        expoConfig: { scheme: ["ultra", "ultra-dev"] },
      }),
    ).toBe("supernova");
    expect(
      resolveDefaultMobileThemeId({
        platform: "ios",
        expoConfig: { ios: { bundleIdentifier: "ai.mipmap.ultra" } },
      }),
    ).toBe("supernova");

    // An iOS-only opt-in must not affect Android.
    expect(
      resolveDefaultMobileThemeId({ platform: "android", expoConfig: ultraTestFlightConfig }),
    ).toBe(DEFAULT_MOBILE_THEME_ID);
    expect(
      resolveDefaultMobileThemeId({
        platform: "ios",
        expoConfig: {
          slug: "t3-code",
          scheme: "t3code",
          ios: { bundleIdentifier: "com.t3tools.t3code" },
          extra: { appVariant: "production" },
        },
      }),
    ).toBe(DEFAULT_MOBILE_THEME_ID);
    expect(resolveDefaultMobileThemeId({ platform: "ios", expoConfig: undefined })).toBe(
      DEFAULT_MOBILE_THEME_ID,
    );
  });

  it("defaults Ultra Play to Supernova without replacing saved Android themes", () => {
    const defaultId = resolveDefaultMobileThemeId({
      platform: "android",
      expoConfig: { android: { package: "ai.mipmap.ultra" } },
    });
    expect(resolveProfileMobileThemeIds({}, defaultId)).toEqual({
      light: "supernova",
      dark: "supernova",
    });
    expect(resolveProfileMobileThemeIds({ darkThemeId: "ocean" }, defaultId)).toEqual({
      light: "supernova",
      dark: "ocean",
    });
    expect(resolveProfileMobileThemeIds({ themeId: "t3-code" }, defaultId)).toEqual({
      light: "t3-code",
      dark: "t3-code",
    });
    expect(
      resolveDefaultMobileThemeId({
        platform: "android",
        expoConfig: { android: { package: "com.t3tools.t3code" } },
      }),
    ).toBe(DEFAULT_MOBILE_THEME_ID);
  });

  it("applies Ultra iOS supernova default only to unset theme slots and preserves saved choices", () => {
    expect(resolveProfileMobileThemeIds({}, ULTRA_DEFAULT_THEME_ID)).toEqual({
      light: "supernova",
      dark: "supernova",
    });
    expect(
      resolveProfileMobileThemeIds({ themeId: DEFAULT_MOBILE_THEME_ID }, ULTRA_DEFAULT_THEME_ID),
    ).toEqual({
      light: DEFAULT_MOBILE_THEME_ID,
      dark: DEFAULT_MOBILE_THEME_ID,
    });
    expect(
      resolveProfileMobileThemeIds(
        {
          themeId: DEFAULT_MOBILE_THEME_ID,
          lightThemeId: DEFAULT_MOBILE_THEME_ID,
          darkThemeId: DEFAULT_MOBILE_THEME_ID,
        },
        ULTRA_DEFAULT_THEME_ID,
      ),
    ).toEqual({
      light: DEFAULT_MOBILE_THEME_ID,
      dark: DEFAULT_MOBILE_THEME_ID,
    });
    expect(resolveProfileMobileThemeIds({ themeId: "grove" }, ULTRA_DEFAULT_THEME_ID)).toEqual({
      light: "grove",
      dark: "grove",
    });
    expect(
      resolveProfileMobileThemeIds(
        { lightThemeId: "iris", darkThemeId: "ocean" },
        ULTRA_DEFAULT_THEME_ID,
      ),
    ).toEqual({
      light: "iris",
      dark: "ocean",
    });
    expect(resolveProfileMobileThemeIds({ lightThemeId: "ocean" }, ULTRA_DEFAULT_THEME_ID)).toEqual(
      {
        light: "ocean",
        dark: "supernova",
      },
    );
    expect(
      resolveProfileMobileThemeIds(
        { themeId: "grove", lightThemeId: "missing" },
        ULTRA_DEFAULT_THEME_ID,
      ),
    ).toEqual({
      light: "supernova",
      dark: "grove",
    });

    // Picking a single appearance on a fresh Ultra iOS profile keeps Supernova on the other.
    const freshUltraIds = resolveProfileMobileThemeIds({}, ULTRA_DEFAULT_THEME_ID);
    expect(createMobileThemeSelectionPatch(freshUltraIds, "dark", "light", "ocean")).toEqual({
      lightThemeId: "ocean",
      darkThemeId: "supernova",
      themeId: "supernova",
    });
    expect(createMobileThemeSelectionPatch(freshUltraIds, "light", "light", "ocean")).toEqual({
      lightThemeId: "ocean",
      darkThemeId: "supernova",
      themeId: "ocean",
    });

    // Standard iOS/Android profiles keep the standard default palette.
    expect(resolveProfileMobileThemeIds({}, DEFAULT_MOBILE_THEME_ID)).toEqual({
      light: DEFAULT_MOBILE_THEME_ID,
      dark: DEFAULT_MOBILE_THEME_ID,
    });
    expect(getMobileThemeRuntimeVariables(ULTRA_DEFAULT_THEME_ID, "light", "ios")).not.toEqual(
      getMobileThemeRuntimeVariables(DEFAULT_MOBILE_THEME_ID, "light", "ios"),
    );
    expect(getMobileThemeRuntimeVariables(ULTRA_DEFAULT_THEME_ID, "dark", "ios")).not.toEqual(
      getMobileThemeRuntimeVariables(DEFAULT_MOBILE_THEME_ID, "dark", "ios"),
    );
  });
});
