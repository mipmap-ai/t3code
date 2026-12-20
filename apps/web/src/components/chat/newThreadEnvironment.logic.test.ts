import { describe, expect, it } from "vite-plus/test";

import {
  isExcludedFromAuto,
  resolveNewThreadStart,
  type NewThreadEnvironmentSettings,
} from "./newThreadEnvironment.logic";

const base: NewThreadEnvironmentSettings = {
  loadBalancingEnabled: false,
  loadBalancingWeights: {},
  newThreadEnvironmentRules: {},
};

describe("resolveNewThreadStart", () => {
  it("follows the old Load balancing switch until a default is chosen", () => {
    expect(resolveNewThreadStart({ ...base, loadBalancingEnabled: true })).toEqual({
      kind: "auto",
    });
    expect(resolveNewThreadStart(base)).toEqual({ kind: "project" });
  });

  it("keeps an Auto balance pick even when the default is the project's machine", () => {
    expect(resolveNewThreadStart({ ...base, newThreadLastEnvironment: "auto" })).toEqual({
      kind: "auto",
    });
    expect(
      resolveNewThreadStart({
        ...base,
        newThreadEnvironment: "project",
        newThreadLastEnvironment: "mini",
      }),
    ).toEqual({ kind: "project" });
  });

  it("starts on the last-picked machine, or Auto when the last pick was Auto or nothing", () => {
    const lastUsed = { ...base, newThreadEnvironment: "last-used" } as const;
    expect(resolveNewThreadStart({ ...lastUsed, newThreadLastEnvironment: "mini" })).toEqual({
      kind: "environment",
      environmentId: "mini",
    });
    expect(resolveNewThreadStart({ ...lastUsed, newThreadLastEnvironment: "auto" })).toEqual({
      kind: "auto",
    });
    expect(resolveNewThreadStart(lastUsed)).toEqual({ kind: "auto" });
  });

  it("lets the last-picked machine's own rule override the default", () => {
    const settings = {
      ...base,
      newThreadEnvironment: "auto",
      newThreadEnvironmentRules: { mini: "last-used", laptop: "exclude" },
    } as const;
    expect(resolveNewThreadStart({ ...settings, newThreadLastEnvironment: "mini" })).toEqual({
      kind: "environment",
      environmentId: "mini",
    });
    expect(resolveNewThreadStart({ ...settings, newThreadLastEnvironment: "studio" })).toEqual({
      kind: "auto",
    });
    // An excluded machine is never remembered, even when the default is Last used.
    expect(
      resolveNewThreadStart({
        ...settings,
        newThreadEnvironment: "last-used",
        newThreadLastEnvironment: "laptop",
      }),
    ).toEqual({ kind: "auto" });
  });

  it("reads a legacy Manual only weight as Never auto until the machine has its own rule", () => {
    const legacy = { ...base, loadBalancingWeights: { laptop: 0, mini: 25 } };
    expect(isExcludedFromAuto(legacy, "laptop")).toBe(true);
    expect(isExcludedFromAuto(legacy, "mini")).toBe(false);
    expect(
      isExcludedFromAuto({ ...legacy, newThreadEnvironmentRules: { laptop: "auto" } }, "laptop"),
    ).toBe(false);
  });
});
