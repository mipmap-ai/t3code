import { describe, expect, it } from "@effect/vitest";

import { DESKTOP_RENDERER_ORIGINS } from "./httpCors.ts";

describe("httpCors", () => {
  it("allows exact Mipmap and T3 desktop renderer origins without wildcards", () => {
    expect(DESKTOP_RENDERER_ORIGINS).toEqual([
      "t3code://app",
      "t3code-dev://app",
      "mipmap-desktop://app",
      "mipmap-desktop-dev://app",
    ]);
    expect(DESKTOP_RENDERER_ORIGINS.some((origin) => origin.includes("*"))).toBe(false);
  });
});
