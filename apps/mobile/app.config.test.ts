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
