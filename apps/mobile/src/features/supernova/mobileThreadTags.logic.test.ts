import { describe, expect, it } from "vite-plus/test";

import {
  collectMobileThreadTags,
  normalizeMobileTagInput,
  resolveMobileTagColor,
  threadHasTag,
} from "./mobileThreadTags.logic";

describe("mobileThreadTags.logic", () => {
  it("merges tags case-insensitively across threads and resolves server colors", () => {
    const tags = collectMobileThreadTags(
      [{ tags: ["Release", "release", "Mobile"] }, { tags: ["RELEASE", "Desktop"] }, { tags: [] }],
      [{ release: "mint", desktop: "orange" }],
    );

    expect(tags).toEqual([
      { key: "desktop", label: "Desktop", color: "orange", count: 1 },
      { key: "mobile", label: "Mobile", color: resolveMobileTagColor("Mobile", []), count: 1 },
      { key: "release", label: "Release", color: "mint", count: 2 },
    ]);
  });

  it("validates new tag names and checks membership ignoring case", () => {
    expect(normalizeMobileTagInput("  Release  ")).toBe("Release");
    expect(normalizeMobileTagInput("   ")).toBeNull();
    expect(normalizeMobileTagInput("line1\nline2")).toBeNull();
    expect(normalizeMobileTagInput("a".repeat(41))).toBeNull();
    expect(threadHasTag(["Release", "Mobile"], "release")).toBe(true);
    expect(threadHasTag(["Release"], "desktop")).toBe(false);
  });
});
