import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () =>
    Object.fromEntries(
      [
        ["APP_VARIANT", process.env.APP_VARIANT],
        ["T3CODE_ALLOW_UNCONFIGURED_MOBILE", process.env.T3CODE_ALLOW_UNCONFIGURED_MOBILE],
        ["T3CODE_RELAY_URL", process.env.T3CODE_RELAY_URL],
        ["EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY],
        ["EXPO_PUBLIC_CLERK_JWT_TEMPLATE", process.env.EXPO_PUBLIC_CLERK_JWT_TEMPLATE],
        ["T3CODE_IOS_PERSONAL_TEAM", process.env.T3CODE_IOS_PERSONAL_TEAM],
        ["T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", process.env.T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID],
        ["ULTRA_ANDROID_PLAY", process.env.ULTRA_ANDROID_PLAY],
        ["ULTRA_ANDROID_GOOGLE_SERVICES_FILE", process.env.ULTRA_ANDROID_GOOGLE_SERVICES_FILE],
        ["ULTRA_ANDROID_VERSION_CODE", process.env.ULTRA_ANDROID_VERSION_CODE],
        ["T3CODE_ANDROID_GOOGLE_SERVICES_FILE", process.env.T3CODE_ANDROID_GOOGLE_SERVICES_FILE],
        [
          "EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID",
          process.env.EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID,
        ],
        ["EXPO_PUBLIC_OTLP_TRACES_TOKEN", process.env.EXPO_PUBLIC_OTLP_TRACES_TOKEN],
        ["ULTRA_IOS_TESTFLIGHT", process.env.ULTRA_IOS_TESTFLIGHT],
        ["ULTRA_IOS_BUNDLE_ID", process.env.ULTRA_IOS_BUNDLE_ID],
        ["ULTRA_IOS_TEAM_ID", process.env.ULTRA_IOS_TEAM_ID],
        ["APPLE_TEAM_ID", process.env.APPLE_TEAM_ID],
        ["ULTRA_IOS_VERSION", process.env.ULTRA_IOS_VERSION],
        ["ULTRA_IOS_BUILD_NUMBER", process.env.ULTRA_IOS_BUILD_NUMBER],
        ["ULTRA_IOS_ASSOCIATED_DOMAINS", process.env.ULTRA_IOS_ASSOCIATED_DOMAINS],
        ["ULTRA_IOS_APPLE_SIGN_IN", process.env.ULTRA_IOS_APPLE_SIGN_IN],
      ].filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  return (await import("./app.config.ts")).default;
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([
  [undefined, "com.t3tools.t3code"],
  ["production", "com.t3tools.t3code"],
])("keeps the iOS and Android identifiers for APP_VARIANT=%j", async (value, identifier) => {
  const config = await loadConfig(value);
  expect(config.ios?.bundleIdentifier).toBe(identifier);
  expect(config.android?.package).toBe(identifier);
  // Copied thread links open this app only while app.t3.codes lists it.
  const host = new URL(DEFAULT_HOSTED_APP_URL).host;
  expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
  expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
    `${config.ios?.appleTeamId}.${identifier}`,
  );
  expect(config.android?.intentFilters?.[0]?.data).toEqual([
    { scheme: "https", host, pathPrefix: "/threads/" },
  ]);
  expect(assetLinks.map((link) => link.target.package_name)).toContain(identifier);
});

it("fails closed on unconfigured production builds outside Vitest unless T3 Connect public config or override is provided", async () => {
  vi.resetModules();
  const prevVitest = process.env.VITEST;
  delete process.env.VITEST;
  try {
    vi.stubEnv("APP_VARIANT", "production");
    vi.stubEnv("T3CODE_ALLOW_UNCONFIGURED_MOBILE", "");
    vi.stubEnv("T3CODE_RELAY_URL", "");
    vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", "");
    vi.stubEnv("EXPO_PUBLIC_CLERK_JWT_TEMPLATE", "");
    await expect(import("./app.config.ts")).rejects.toThrow(
      "Production mobile builds require T3 Connect public configuration",
    );

    vi.resetModules();
    vi.stubEnv("T3CODE_RELAY_URL", "https://relay.t3.codes");
    vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", "pk_live_Y2xlcmsudDMuY29kZXMk");
    vi.stubEnv("EXPO_PUBLIC_CLERK_JWT_TEMPLATE", "t3-relay");
    const configured = (await import("./app.config.ts")).default;
    expect(configured.extra?.relay).toEqual({ url: "https://relay.t3.codes" });
    expect(configured.extra?.clerk).toEqual({
      publishableKey: "pk_live_Y2xlcmsudDMuY29kZXMk",
      jwtTemplate: "t3-relay",
    });
  } finally {
    if (prevVitest !== undefined) {
      process.env.VITEST = prevVitest;
    }
  }
});

it("builds an isolated opt-in Ultra iOS TestFlight config without upstream OTA, EAS project, or team details", async () => {
  vi.resetModules();
  vi.stubEnv("ULTRA_IOS_TESTFLIGHT", "1");
  vi.stubEnv("ULTRA_IOS_VERSION", "2.6.0");
  vi.stubEnv("ULTRA_IOS_BUILD_NUMBER", "42");
  const config = (await import("./app.config.ts")).default;

  expect(config.name).toBe("Ultra");
  expect(config.slug).toBe("ultra");
  expect(config.scheme).toBe("ultra");
  expect(config.owner).toBeUndefined();
  expect(config.version).toBe("2.6.0");
  expect(config.runtimeVersion).toEqual({ policy: "appVersion" });
  expect(config.updates).toEqual({
    enabled: false,
    checkAutomatically: "NEVER",
    fallbackToCacheTimeout: 0,
  });

  expect(config.ios?.bundleIdentifier).toBe("ai.mipmap.ultra");
  expect(config.ios?.buildNumber).toBe("42");
  expect(config.ios?.appleTeamId).toBeUndefined();
  expect(config.ios?.associatedDomains).toBeUndefined();
  expect(config.ios?.icon).toBe("../../assets/mipmap/mipmap-ios-1024.png");
  expect(config.ios?.entitlements).toEqual({
    "keychain-access-groups": ["$(AppIdentifierPrefix)ai.mipmap.ultra"],
  });

  const widgetsEntry = config.plugins?.find(
    (entry): entry is [string, Record<string, unknown>] =>
      Array.isArray(entry) && entry[0] === "expo-widgets",
  );
  expect(widgetsEntry?.[1]?.bundleIdentifier).toBe("ai.mipmap.ultra.widgets");
  expect(widgetsEntry?.[1]?.groupIdentifier).toBe("group.ai.mipmap.ultra");

  const sharingEntry = config.plugins?.find(
    (entry): entry is [string, { ios: Record<string, unknown> }] =>
      Array.isArray(entry) && entry[0] === "expo-sharing",
  );
  expect(sharingEntry?.[1]?.ios?.enabled).toBe(true);
  expect(sharingEntry?.[1]?.ios?.extensionBundleIdentifier).toBe("ai.mipmap.ultra.sharing");
  expect(sharingEntry?.[1]?.ios?.appGroupId).toBe("group.ai.mipmap.ultra");

  expect(config.extra?.eas).toEqual({
    observe: { endpointUrl: "https://observe.invalid" },
  });
  expect(config.extra?.ultraIosTestFlight).toEqual({
    enabled: true,
    ascAppId: "6846850178",
    listingName: "Ultra Code",
    displayName: "Ultra",
  });
});

it("accepts explicit runtime team ID, associated domains, and Apple Sign In opt-out for Ultra iOS TestFlight", async () => {
  vi.resetModules();
  vi.stubEnv("ULTRA_IOS_TESTFLIGHT", "1");
  vi.stubEnv("ULTRA_IOS_TEAM_ID", "AB12CD34EF");
  vi.stubEnv(
    "ULTRA_IOS_ASSOCIATED_DOMAINS",
    "applinks:app.mipmap.ai, webcredentials:clerk.mipmap.ai",
  );
  vi.stubEnv("ULTRA_IOS_APPLE_SIGN_IN", "0");
  const config = (await import("./app.config.ts")).default;

  expect(config.ios?.appleTeamId).toBe("AB12CD34EF");
  expect(config.ios?.associatedDomains).toEqual([
    "applinks:app.mipmap.ai",
    "webcredentials:clerk.mipmap.ai",
  ]);

  const clerkEntry = config.plugins?.find(
    (entry): entry is [string, Record<string, unknown>] =>
      Array.isArray(entry) && entry[0] === "@clerk/expo",
  );
  expect(clerkEntry?.[1]?.appleSignIn).toBe(false);
});

it("fails closed on invalid Ultra iOS TestFlight combinations and parameters", async () => {
  vi.resetModules();
  vi.stubEnv("ULTRA_IOS_TESTFLIGHT", "1");
  vi.stubEnv("APP_VARIANT", "development");
  await expect(import("./app.config.ts")).rejects.toThrow(
    "ULTRA_IOS_TESTFLIGHT=1 requires APP_VARIANT=production (or unset).",
  );

  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv("ULTRA_IOS_TESTFLIGHT", "1");
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", "1");
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID", "com.example.ultra");
  await expect(import("./app.config.ts")).rejects.toThrow(
    "ULTRA_IOS_TESTFLIGHT=1 cannot be combined with T3CODE_IOS_PERSONAL_TEAM=1.",
  );

  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv("ULTRA_IOS_TESTFLIGHT", "1");
  vi.stubEnv("ULTRA_IOS_TEAM_ID", "not-a-team");
  await expect(import("./app.config.ts")).rejects.toThrow(
    "ULTRA_IOS_TEAM_ID (or APPLE_TEAM_ID) must be a 10-character Apple Team ID",
  );

  vi.resetModules();
  vi.unstubAllEnvs();
  vi.stubEnv("ULTRA_IOS_TESTFLIGHT", "1");
  vi.stubEnv("ULTRA_IOS_BUILD_NUMBER", "abc");
  await expect(import("./app.config.ts")).rejects.toThrow(
    "ULTRA_IOS_BUILD_NUMBER must match CFBundleVersion format",
  );
});

it("builds Ultra Play with direct pairing, independent branding and Play-only updates", async () => {
  vi.stubEnv("ULTRA_ANDROID_PLAY", "1");
  vi.stubEnv("T3CODE_ANDROID_VERSION_CODE", "811");
  vi.stubEnv("T3CODE_ANDROID_GOOGLE_SERVICES_FILE", "stock-services.json");
  vi.stubEnv("T3CODE_ANDROID_UPDATE_MANIFEST_URL", "https://example.org/updates.json");
  vi.stubEnv("T3CODE_RELAY_URL", "https://relay.example.org");
  vi.stubEnv("EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY", "ignored");
  vi.stubEnv("EXPO_PUBLIC_CLERK_JWT_TEMPLATE", "ignored");
  vi.stubEnv("EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID", "ignored");
  vi.stubEnv("EXPO_PUBLIC_OTLP_TRACES_TOKEN", "ignored");
  const config = await loadConfig(undefined);
  expect(config.name).toBe("Ultra");
  expect(config.scheme).toBe("ultra");
  expect(config.slug).toBe("ultra");
  expect(config.version).toBe("1.0.0");
  expect(config.owner).toBeUndefined();
  expect(config.platforms).toEqual(["android"]);
  expect(config.android?.package).toBe("ai.mipmap.ultra");
  expect(config.android?.versionCode).toBe(1);
  expect(config.android?.intentFilters).toEqual([]);
  const shortcutIcon = {
    foregroundImage: "../../assets/mipmap/command-android-foreground.png",
    backgroundImage: "../../assets/mipmap/command-android-background.png",
    backgroundColor: "#0C1223",
    monochromeImage: "../../assets/mipmap/command-android-monochrome.png",
  };
  expect(config.android?.adaptiveIcon).toEqual(shortcutIcon);
  expect(config.plugins).toContainEqual([
    "expo-quick-actions",
    { androidIcons: { shortcut_icon: shortcutIcon } },
  ]);
  expect(config.plugins).toContainEqual([
    "expo-notifications",
    {
      icon: "../../assets/mipmap/command-android-notification.png",
      color: "#FFFFFF",
      mode: "production",
    },
  ]);
  expect(config.android?.googleServicesFile).toBeUndefined();
  expect(config.android?.blockedPermissions).toContain(
    "android.permission.REQUEST_INSTALL_PACKAGES",
  );
  expect(config.updates).toEqual({
    enabled: false,
    checkAutomatically: "NEVER",
    fallbackToCacheTimeout: 0,
  });
  expect(config.extra?.ultraAndroidPlay).toEqual({ enabled: true });
  expect(config.plugins).toContain("./plugins/withoutUltraAndroidObserve.cjs");
  expect(config.extra?.androidSelfUpdate).toEqual({ enabled: false });
  expect(config.extra?.relay).toEqual({ url: null });
  expect(config.extra?.clerk).toEqual({ publishableKey: null, jwtTemplate: null });
  expect(config.extra?.EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID).toBeUndefined();
  expect(config.extra?.observability).toEqual({
    tracesUrl: null,
    tracesDataset: null,
    tracesToken: null,
  });
  expect(config.extra?.eas).toEqual({ observe: { endpointUrl: "https://observe.invalid" } });
});

it.each(["development", "preview", "production"])(
  "keeps the existing Android artwork for %s outside Ultra Play",
  async (variant) => {
    const config = await loadConfig(variant);
    expect(config.android?.adaptiveIcon?.foregroundImage).toBe(
      "./assets/android-icon-foreground.png",
    );
    expect(config.android?.adaptiveIcon?.monochromeImage).toBe("./assets/android-icon-mark.png");
    expect(config.plugins).toContainEqual([
      "expo-notifications",
      expect.objectContaining({ icon: "./assets/android-notification-icon.png" }),
    ]);
  },
);

it("isolates Ultra push configuration from stock Android builds", async () => {
  vi.stubEnv("ULTRA_ANDROID_GOOGLE_SERVICES_FILE", "ultra-services.json");
  vi.stubEnv("T3CODE_ANDROID_GOOGLE_SERVICES_FILE", "stock-services.json");
  vi.stubEnv("ULTRA_ANDROID_PLAY", "1");
  expect((await loadConfig("production")).android?.googleServicesFile).toBe("ultra-services.json");
  vi.stubEnv("ULTRA_ANDROID_PLAY", undefined);
  expect((await loadConfig("production")).android?.googleServicesFile).toBe("stock-services.json");
});

it("accepts a Play version code without requiring a configured cloud account", async () => {
  vi.stubEnv("ULTRA_ANDROID_PLAY", "1");
  vi.stubEnv("ULTRA_ANDROID_VERSION_CODE", "42");
  vi.stubEnv("VITEST", undefined);
  vi.stubEnv("T3CODE_ALLOW_UNCONFIGURED_MOBILE", undefined);
  vi.stubEnv("T3CODE_RELAY_URL", undefined);
  const config = await loadConfig("production");
  expect(config.android?.versionCode).toBe(42);
});

it.each(["", "0", "-1", "1.5", "2100000001"])(
  "rejects invalid Play version code %j",
  async (code) => {
    vi.stubEnv("ULTRA_ANDROID_PLAY", "1");
    vi.stubEnv("ULTRA_ANDROID_VERSION_CODE", code);
    await expect(loadConfig("production")).rejects.toThrow("ULTRA_ANDROID_VERSION_CODE");
  },
);

it("rejects mixed Android Play and development, preview or iOS profiles", async () => {
  vi.stubEnv("ULTRA_ANDROID_PLAY", "1");
  await expect(loadConfig("development")).rejects.toThrow("ULTRA_ANDROID_PLAY");
  await expect(loadConfig("preview")).rejects.toThrow("ULTRA_ANDROID_PLAY");
  vi.stubEnv("ULTRA_IOS_TESTFLIGHT", "1");
  await expect(loadConfig("production")).rejects.toThrow("ULTRA_ANDROID_PLAY");
  vi.stubEnv("ULTRA_IOS_TESTFLIGHT", undefined);
  vi.stubEnv("T3CODE_IOS_PERSONAL_TEAM", "1");
  await expect(loadConfig("production")).rejects.toThrow("ULTRA_ANDROID_PLAY");
});
