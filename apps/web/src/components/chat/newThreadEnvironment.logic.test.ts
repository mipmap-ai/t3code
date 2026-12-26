import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  environmentsExcludedHere,
  isExcludedFromAuto,
  resolveNewThreadStart,
  type NewThreadEnvironmentSettings,
} from "./newThreadEnvironment.logic";

const base: NewThreadEnvironmentSettings = {
  loadBalancingEnabled: false,
  loadBalancingWeights: {},
  newThreadEnvironmentRules: {},
};

const machine = (neverAuto: boolean | null) => ({
  settings: { ...DEFAULT_SERVER_SETTINGS, neverAuto },
});

const startFor = (
  settings: NewThreadEnvironmentSettings,
  machines: Readonly<Record<string, ReturnType<typeof machine>>> = {},
) => resolveNewThreadStart(settings, (environmentId) => machines[environmentId]);

describe("resolveNewThreadStart", () => {
  it("follows the old Load balancing switch until a default is chosen", () => {
    expect(startFor({ ...base, loadBalancingEnabled: true })).toEqual({
      kind: "auto",
    });
    expect(startFor(base)).toEqual({ kind: "project" });
  });

  it("keeps an Auto balance pick even when the default is the project's machine", () => {
    expect(startFor({ ...base, newThreadLastEnvironment: "auto" })).toEqual({
      kind: "auto",
    });
    expect(
      startFor({
        ...base,
        newThreadEnvironment: "project",
        newThreadLastEnvironment: "mini",
      }),
    ).toEqual({ kind: "project" });
  });

  it("starts on the last-picked machine, or Auto when the last pick was Auto or nothing", () => {
    const lastUsed = { ...base, newThreadEnvironment: "last-used" } as const;
    expect(startFor({ ...lastUsed, newThreadLastEnvironment: "mini" })).toEqual({
      kind: "environment",
      environmentId: "mini",
    });
    expect(startFor({ ...lastUsed, newThreadLastEnvironment: "auto" })).toEqual({
      kind: "auto",
    });
    expect(startFor(lastUsed)).toEqual({ kind: "auto" });
  });

  it("lets the last-picked machine's own rule override the default", () => {
    const settings = {
      ...base,
      newThreadEnvironment: "auto",
      newThreadEnvironmentRules: { mini: "last-used", laptop: "exclude" },
    } as const;
    expect(startFor({ ...settings, newThreadLastEnvironment: "mini" })).toEqual({
      kind: "environment",
      environmentId: "mini",
    });
    expect(startFor({ ...settings, newThreadLastEnvironment: "studio" })).toEqual({
      kind: "auto",
    });
    // An excluded machine is never remembered, even when the default is Last used.
    expect(
      startFor({
        ...settings,
        newThreadEnvironment: "last-used",
        newThreadLastEnvironment: "laptop",
      }),
    ).toEqual({ kind: "auto" });
  });

  it("follows the machine's own Never auto before this client's rule for it", () => {
    const settings = {
      ...base,
      loadBalancingWeights: { studio: 0 },
      newThreadEnvironment: "auto",
      newThreadEnvironmentRules: { mini: "last-used", laptop: "exclude" },
      newThreadLastEnvironment: "mini",
    } as const;
    expect(startFor(settings, { mini: machine(true) })).toEqual({ kind: "auto" });
    expect(startFor(settings, { mini: machine(null) })).toEqual({
      kind: "environment",
      environmentId: "mini",
    });
    for (const excludedHere of ["laptop", "studio"]) {
      expect(isExcludedFromAuto(settings, excludedHere, machine(null))).toBe(true);
      expect(isExcludedFromAuto(settings, excludedHere, machine(false))).toBe(false);
    }
  });

  it("reads a legacy Manual only weight as Never auto until the machine has its own rule", () => {
    const legacy = { ...base, loadBalancingWeights: { laptop: 0, mini: 25 } };
    expect(environmentsExcludedHere(legacy)).toEqual(["laptop"]);
    expect(isExcludedFromAuto(legacy, "laptop", null)).toBe(true);
    expect(isExcludedFromAuto(legacy, "mini", null)).toBe(false);
    const ruled = {
      ...legacy,
      newThreadEnvironmentRules: { laptop: "auto", studio: "exclude" },
    } as const;
    expect(environmentsExcludedHere(ruled)).toEqual(["studio"]);
    expect(isExcludedFromAuto(ruled, "laptop", null)).toBe(false);
  });
});
