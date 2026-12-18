import { describe, expect, it } from "vite-plus/test";

import { sanitizeThreadTitle } from "./textGenerationUtils.ts";

describe("sanitizeThreadTitle", () => {
  it.each([{ raw: '"Fix login redirect"', expected: "Fix login redirect" }])(
    "unwraps only a quote pair around the whole title: $raw",
    ({ raw, expected }) => {
      expect(sanitizeThreadTitle(raw)).toBe(expected);
    },
  );

  it("does not split a flag at the truncation point", () => {
    const prefix = "a".repeat(115);
    expect(sanitizeThreadTitle(`${prefix}🇺🇸 and more words`)).toBe(`${prefix}...`);
  });

  it("keeps standard 120-char single-line behavior by default and respects custom maxChars up to 240", () => {
    const twoSentenceProfile =
      "Diagnoses CI build failures, flaky test regressions, and deployment pipeline errors.\nAlso monitors home WLED porch lights and outdoor smart-home patio lighting for malfunctions.";
    expect(twoSentenceProfile.length).toBeGreaterThan(120);
    expect(twoSentenceProfile.length).toBeLessThanOrEqual(240);

    // Default thread title keeps only first line (<= 120 chars).
    expect(sanitizeThreadTitle(twoSentenceProfile)).toBe(
      "Diagnoses CI build failures, flaky test regressions, and deployment pipeline errors.",
    );
    expect(sanitizeThreadTitle("")).toBe("New thread");

    // Custom maxChars preserves both sentences intact up to 240 chars and keeps empty string empty.
    expect(sanitizeThreadTitle(twoSentenceProfile, 240)).toBe(
      "Diagnoses CI build failures, flaky test regressions, and deployment pipeline errors. Also monitors home WLED porch lights and outdoor smart-home patio lighting for malfunctions.",
    );
    expect(sanitizeThreadTitle("", 240)).toBe("");
  });
});
