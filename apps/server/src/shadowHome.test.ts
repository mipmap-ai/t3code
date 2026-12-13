import { assert, describe, it } from "@effect/vitest";

import {
  SHADOW_DEFAULT_HOME_DIR_NAME,
  isLiveT3HomePath,
  sanitizeServerAmbientHome,
} from "./shadowHome.ts";

describe("shadowHome server isolation", () => {
  it("defaults unset or live ~/.t3 T3CODE_HOME to ~/.mipmap-desktop while preserving isolated paths", () => {
    assert.equal(SHADOW_DEFAULT_HOME_DIR_NAME, ".mipmap-desktop");
    assert.isTrue(isLiveT3HomePath("/Users/alice/.t3", "/Users/alice"));
    assert.isTrue(isLiveT3HomePath("/Users/alice/.t3/userdata", "/Users/alice"));
    assert.isTrue(isLiveT3HomePath("~/.t3", "/Users/alice"));
    assert.isFalse(isLiveT3HomePath("/Users/alice/.mipmap-desktop", "/Users/alice"));

    const unsetEnv: Record<string, string | undefined> = {};
    assert.equal(
      sanitizeServerAmbientHome(unsetEnv, "/Users/alice"),
      "/Users/alice/.mipmap-desktop",
    );
    assert.equal(unsetEnv.T3CODE_HOME, "/Users/alice/.mipmap-desktop");

    const liveEnv: Record<string, string | undefined> = { T3CODE_HOME: "/Users/alice/.t3" };
    assert.equal(
      sanitizeServerAmbientHome(liveEnv, "/Users/alice"),
      "/Users/alice/.mipmap-desktop",
    );
    assert.equal(liveEnv.T3CODE_HOME, "/Users/alice/.mipmap-desktop");

    const isolatedEnv: Record<string, string | undefined> = {
      T3CODE_HOME: "/tmp/isolated-shadow-test-home",
    };
    assert.equal(
      sanitizeServerAmbientHome(isolatedEnv, "/Users/alice"),
      "/tmp/isolated-shadow-test-home",
    );
    assert.equal(isolatedEnv.T3CODE_HOME, "/tmp/isolated-shadow-test-home");
  });
});
