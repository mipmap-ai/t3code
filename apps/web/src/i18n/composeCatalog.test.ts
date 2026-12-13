import { describe, expect, it } from "vite-plus/test";

import {
  composeAllLocales,
  composeLocaleCatalog,
  type FeatureCatalogModule,
  type MultiLocaleFeatureModule,
  validateFeatureModulesParity,
} from "./composeCatalog";

describe("composeLocaleCatalog", () => {
  it("composes upstream base and feature modules deterministically regardless of input order", () => {
    const base = { upstream_a: "Base A", upstream_b: ["Base ", ["name"]] };
    const alpha: FeatureCatalogModule = {
      feature: "alpha",
      entries: { feat_a: "Alpha A" },
    };
    const zeta: FeatureCatalogModule = {
      feature: "zeta",
      entries: { feat_z: "Zeta Z" },
    };

    const forward = composeLocaleCatalog({ locale: "de", base, modules: [alpha, zeta] });
    const reversed = composeLocaleCatalog({ locale: "de", base, modules: [zeta, alpha] });

    expect(forward).toEqual({
      upstream_a: "Base A",
      upstream_b: ["Base ", ["name"]],
      feat_a: "Alpha A",
      feat_z: "Zeta Z",
    });
    expect(reversed).toEqual(forward);
    expect(Object.keys(reversed)).toEqual(Object.keys(forward));
  });

  it("rejects inter-feature key collisions", () => {
    expect(() =>
      composeLocaleCatalog({
        locale: "de",
        base: { upstream_a: "Base A" },
        modules: [
          { feature: "alpha", entries: { shared_key: "From alpha" } },
          { feature: "beta", entries: { shared_key: "From beta" } },
        ],
      }),
    ).toThrow(/collision on "shared_key" \(de\) between features "alpha" and "beta"/);
  });

  it("preserves upstream keys by rejecting undeclared upstream redefinitions", () => {
    expect(() =>
      composeLocaleCatalog({
        locale: "fr",
        base: { upstream_a: "Base A" },
        modules: [{ feature: "alpha", entries: { upstream_a: "Shadowed" } }],
      }),
    ).toThrow(/redefines upstream key "upstream_a"/);
  });

  it("applies explicit deliberate overrides and rejects dangling or colliding overrides", () => {
    const composed = composeLocaleCatalog({
      locale: "de",
      base: { upstream_a: "Alt A", upstream_b: "Alt B" },
      modules: [
        {
          feature: "alpha",
          entries: { feat_a: "Feature A" },
          overrides: { upstream_a: "Neu A" },
        },
      ],
    });
    expect(composed).toEqual({
      upstream_a: "Neu A",
      upstream_b: "Alt B",
      feat_a: "Feature A",
    });

    expect(() =>
      composeLocaleCatalog({
        locale: "de",
        base: { upstream_a: "Alt A" },
        modules: [
          {
            feature: "alpha",
            entries: {},
            overrides: { missing_upstream: "Dangling" },
          },
        ],
      }),
    ).toThrow(/targets unknown upstream key "missing_upstream"/);

    expect(() =>
      composeLocaleCatalog({
        locale: "de",
        base: { upstream_a: "Alt A" },
        modules: [
          { feature: "alpha", entries: {}, overrides: { upstream_a: "One" } },
          { feature: "beta", entries: {}, overrides: { upstream_a: "Two" } },
        ],
      }),
    ).toThrow(/override collision on upstream key "upstream_a"/);
  });

  it("in runtime warn mode preserves working translations, prefers upstream on collision, and warns", () => {
    const warnings: Array<string> = [];
    const composed = composeLocaleCatalog({
      locale: "de",
      base: { upstream_a: "Upstream A", upstream_b: "Upstream B", upstream_c: "Upstream C" },
      onCollision: "warn",
      onWarning: (message) => warnings.push(message),
      modules: [
        {
          feature: "alpha",
          entries: {
            upstream_a: "Shadowed A",
            shared_key: "Alpha Shared",
            alpha_only: "Alpha Only",
          },
          overrides: {
            upstream_b: "Alpha Override B",
            upstream_c: "Alpha Override C",
            dangling: "Dangling Override",
          },
        },
        {
          feature: "beta",
          entries: {
            shared_key: "Beta Shared",
            beta_only: "Beta Only",
          },
          overrides: {
            upstream_b: "Beta Override B",
          },
        },
      ],
    });

    expect(composed).toEqual({
      upstream_a: "Upstream A",
      upstream_b: "Upstream B",
      upstream_c: "Alpha Override C",
      shared_key: "Alpha Shared",
      alpha_only: "Alpha Only",
      beta_only: "Beta Only",
    });
    expect(warnings).toHaveLength(4);
    expect(warnings[0]).toMatch(/redefines upstream key "upstream_a"/);
    expect(warnings[1]).toMatch(/targets unknown upstream key "dangling"/);
    expect(warnings[2]).toMatch(
      /collision on "shared_key" \(de\) between features "alpha" and "beta"/,
    );
    expect(warnings[3]).toMatch(/override collision on upstream key "upstream_b"/);
  });
});

describe("composeAllLocales & validateFeatureModulesParity", () => {
  const locales = ["en", "de", "ja"] as const;
  const baseByLocale = {
    en: { u1: "Hello" },
    de: { u1: "Hallo" },
    ja: { u1: "こんにちは" },
  };

  it("composes all locales and cleanly supports removing an individual module", () => {
    const featureA: MultiLocaleFeatureModule = {
      feature: "feature-a",
      locales: { en: { a1: "A" }, de: { a1: "A-de" }, ja: { a1: "A-ja" } },
    };
    const featureB: MultiLocaleFeatureModule = {
      feature: "feature-b",
      locales: { en: { b1: "B" }, de: { b1: "B-de" }, ja: { b1: "B-ja" } },
    };

    const full = composeAllLocales({
      locales,
      defaultLocale: "en",
      baseByLocale,
      modules: [featureA, featureB],
    });
    expect(full).toEqual({
      en: { u1: "Hello", a1: "A", b1: "B" },
      de: { u1: "Hallo", a1: "A-de", b1: "B-de" },
      ja: { u1: "こんにちは", a1: "A-ja", b1: "B-ja" },
    });

    const withoutA = composeAllLocales({
      locales,
      defaultLocale: "en",
      baseByLocale,
      modules: [featureB],
    });
    expect(withoutA).toEqual({
      en: { u1: "Hello", b1: "B" },
      de: { u1: "Hallo", b1: "B-de" },
      ja: { u1: "こんにちは", b1: "B-ja" },
    });
  });

  it("detects missing locales and key parity drift across locales", () => {
    expect(() =>
      validateFeatureModulesParity({
        locales,
        defaultLocale: "en",
        baseByLocale,
        modules: [
          {
            feature: "broken",
            locales: {
              en: { k1: "One", k2: "Two" },
              de: { k1: "Eins" },
              ja: { k1: "一", k2: "二" },
            },
          },
        ],
      }),
    ).toThrow(/parity mismatch in feature "broken" \(de vs en\): missing 1 key\(s\): k2/);

    expect(() =>
      validateFeatureModulesParity({
        locales,
        defaultLocale: "en",
        baseByLocale,
        modules: [
          {
            feature: "missing-ja",
            locales: { en: { k1: "One" }, de: { k1: "Eins" } },
          },
        ],
      }),
    ).toThrow(/missing locale "ja"/);

    expect(() =>
      validateFeatureModulesParity({
        locales,
        defaultLocale: "en",
        baseByLocale,
        modules: [
          {
            feature: "bad-override",
            locales: { en: {}, de: {}, ja: {} },
            overrides: { en: { u1: "Hello" }, de: {}, ja: { u1: "こんにちは" } },
          },
        ],
      }),
    ).toThrow(/parity mismatch in feature "bad-override" overrides \(de vs en\)/);
  });
});
