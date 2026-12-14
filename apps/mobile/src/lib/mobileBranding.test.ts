import { describe, expect, it } from "vite-plus/test";
import { resolveMobileHeaderName } from "./mobileBranding";

describe("mobile header", () => {
  it("uses the Ultra Code name only for the shared iOS and Android application ID", () => {
    expect(resolveMobileHeaderName("ai.mipmap.ultra")).toBe("Ultra Code");
    expect(resolveMobileHeaderName("com.t3tools.t3code")).toBe("T3 Code");
    expect(resolveMobileHeaderName(undefined)).toBe("T3 Code");
  });
});
