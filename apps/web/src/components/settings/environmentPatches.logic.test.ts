import { describe, expect, it } from "vite-plus/test";

import { splitPatchDescription } from "./environmentPatches.logic";

describe("splitPatchDescription", () => {
  it("uses explicit features when present and keeps the full summary as headline", () => {
    expect(
      splitPatchDescription({
        summary: "Blind A/B comparison inbox inside T3 Code.",
        features: ["MCP tool request_picks", "Cross-environment /picks inbox"],
      }),
    ).toEqual({
      headline: "Blind A/B comparison inbox inside T3 Code.",
      included: ["MCP tool request_picks", "Cross-environment /picks inbox"],
    });
  });

  it("splits multi-sentence summaries into the first-sentence headline and remaining included bullets", () => {
    expect(
      splitPatchDescription({
        summary:
          "Agents ask the owner for human judgments in T3 Code itself. A new MCP tool, request_picks, takes 1-200 questions. Done wakes the asking thread with every answer unblinded.",
      }),
    ).toEqual({
      headline: "Agents ask the owner for human judgments in T3 Code itself.",
      included: [
        "A new MCP tool, request_picks, takes 1-200 questions.",
        "Done wakes the asking thread with every answer unblinded.",
      ],
    });
  });

  it("returns only the headline when a summary is a single sentence or empty", () => {
    expect([
      splitPatchDescription({ summary: "Launches built apps in an isolated home." }),
      splitPatchDescription({ summary: "   " }),
    ]).toEqual([
      { headline: "Launches built apps in an isolated home.", included: [] },
      { headline: "", included: [] },
    ]);
  });
});
