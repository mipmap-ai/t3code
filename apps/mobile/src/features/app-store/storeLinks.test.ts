import { describe, expect, it } from "vite-plus/test";
import { mobileStoreLinks } from "./storeLinks";

describe("mobile store destinations", () => {
  it("opens Ultra's own Play testing listing without a public rating link", () => {
    expect(mobileStoreLinks("android", "ai.mipmap.ultra", false)).toEqual({
      update: "https://play.google.com/store/apps/details?id=ai.mipmap.ultra",
      review: null,
    });
  });

  it("leaves iOS updates to TestFlight, including builds with a custom bundle id", () => {
    const internal = { update: null, review: null };
    expect(mobileStoreLinks("ios", "ai.mipmap.ultra", false)).toEqual(internal);
    expect(mobileStoreLinks("ios", "example.private", true)).toEqual(internal);
  });

  it("keeps T3 Code's own update and rating links on both platforms", () => {
    const apple = "https://apps.apple.com/app/id6787819824";
    const play = "https://play.google.com/store/apps/details?id=com.t3tools.t3code";
    expect(mobileStoreLinks("ios", "com.t3tools.t3code", false)).toEqual({
      update: apple,
      review: `${apple}?action=write-review`,
    });
    expect(mobileStoreLinks("android", "com.t3tools.t3code", false)).toEqual({
      update: play,
      review: `${play}&showAllReviews=true`,
    });
  });
});
