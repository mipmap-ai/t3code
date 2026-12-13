import { describe, expect, it } from "vite-plus/test";

import {
  expandTildePath,
  isLiveT3HomePath,
  isPathWithin,
  sanitizeAmbientT3HomeEnv,
} from "./ShadowHomeSanitizer.ts";

describe("ShadowHomeSanitizer", () => {
  it("expands tilde paths and normalizes lexical containment", () => {
    expect(expandTildePath("~", "/Users/alice")).toBe("/Users/alice");
    expect(expandTildePath("~/.t3/userdata", "/Users/alice/")).toBe("/Users/alice/.t3/userdata");
    expect(expandTildePath("/tmp/isolated", "/Users/alice")).toBe("/tmp/isolated");

    expect(isPathWithin("/Users/alice/.t3/userdata", "/Users/alice/.t3")).toBe(true);
    expect(isPathWithin("/Users/alice/.t3-other", "/Users/alice/.t3")).toBe(false);
    expect(isPathWithin("/Users/alice/.t3/../.mipmap-desktop", "/Users/alice/.t3")).toBe(false);
  });

  it("strips empty or live ~/.t3 ambient T3CODE_HOME while preserving isolated homes", () => {
    expect(isLiveT3HomePath("/Users/alice/.t3", "/Users/alice")).toBe(true);
    expect(isLiveT3HomePath("~/.t3/sub", "/Users/alice")).toBe(true);
    expect(isLiveT3HomePath("/Users/alice/.mipmap-desktop", "/Users/alice")).toBe(false);

    const liveEnv: Record<string, string | undefined> = { T3CODE_HOME: "~/.t3/userdata" };
    expect(sanitizeAmbientT3HomeEnv(liveEnv, "/Users/alice")).toBe(true);
    expect(liveEnv.T3CODE_HOME).toBeUndefined();

    const blankEnv: Record<string, string | undefined> = { T3CODE_HOME: "   " };
    expect(sanitizeAmbientT3HomeEnv(blankEnv, "/Users/alice")).toBe(true);
    expect(blankEnv.T3CODE_HOME).toBeUndefined();

    const isolatedEnv: Record<string, string | undefined> = { T3CODE_HOME: "/tmp/isolated-t3" };
    expect(sanitizeAmbientT3HomeEnv(isolatedEnv, "/Users/alice")).toBe(false);
    expect(isolatedEnv.T3CODE_HOME).toBe("/tmp/isolated-t3");

    const unsetEnv: Record<string, string | undefined> = {};
    expect(sanitizeAmbientT3HomeEnv(unsetEnv, "/Users/alice")).toBe(false);
  });
});
