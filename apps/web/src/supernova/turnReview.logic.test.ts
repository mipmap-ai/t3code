import { describe, expect, it } from "vite-plus/test";

import {
  parseReviewPatch,
  parseTestSummary,
  resultingHunks,
  resultingText,
} from "./turnReview.logic";

const PATCH = [
  "--- a/Sources/RadarPlayer.swift",
  "+++ b/Sources/RadarPlayer.swift",
  "@@ -41,3 +41,5 @@",
  " func advance(to index: Int) async {",
  "-  currentFrame = await cache[index]",
  "+  guard let next = await cache[index]",
  "+    else { return }",
  "+  currentFrame = next",
  " }",
  "\\ No newline at end of file",
  "",
].join("\n");

describe("parseReviewPatch", () => {
  it("numbers removed lines on the old side and the rest on the new side", () => {
    expect(parseReviewPatch(PATCH)).toEqual({
      additions: 3,
      deletions: 1,
      hunks: [
        {
          lines: [
            { kind: "context", number: 41, text: "func advance(to index: Int) async {" },
            { kind: "removed", number: 42, text: "  currentFrame = await cache[index]" },
            { kind: "added", number: 42, text: "  guard let next = await cache[index]" },
            { kind: "added", number: 43, text: "    else { return }" },
            { kind: "added", number: 44, text: "  currentFrame = next" },
            { kind: "context", number: 45, text: "}" },
          ],
        },
      ],
    });
  });

  it("reads the resulting code without the removed lines", () => {
    const patch = parseReviewPatch(PATCH);
    expect(resultingHunks(patch)).toEqual([
      {
        lines: [
          { kind: "context", number: 41, text: "func advance(to index: Int) async {" },
          { kind: "context", number: 42, text: "  guard let next = await cache[index]" },
          { kind: "context", number: 43, text: "    else { return }" },
          { kind: "context", number: 44, text: "  currentFrame = next" },
          { kind: "context", number: 45, text: "}" },
        ],
      },
    ]);
    expect(resultingText(patch)).toEqual(
      "func advance(to index: Int) async {\n  guard let next = await cache[index]\n    else { return }\n  currentFrame = next\n}",
    );
  });

  it("finds nothing in text that is not a diff", () => {
    expect(parseReviewPatch("permission denied")).toEqual({
      hunks: [],
      additions: 0,
      deletions: 0,
    });
  });
});

describe("parseTestSummary", () => {
  it("reads XCTest totals, suite and cases", () => {
    const output = [
      "Test Suite 'RadarPlayerTests' started.",
      "Test Case '-[RadarPlayerTests testPlaybackLoops]' passed (0.012 seconds).",
      "Test Case 'testSlowTileKeepsLastFrame' failed (0.031 seconds).",
      "Executed 2 tests, with 1 failure (0 unexpected) in 0.051 seconds",
    ].join("\n");
    expect(parseTestSummary(output, "swift test")).toEqual({
      suite: "RadarPlayerTests",
      passed: 1,
      failed: 1,
      skipped: 0,
      cases: [
        { name: "testPlaybackLoops", status: "passed" },
        { name: "testSlowTileKeepsLastFrame", status: "failed" },
      ],
    });
  });

  it("reads Vitest totals and takes the suite from the command", () => {
    const output = [
      " ✓ keeps the frame (3 ms)",
      " × drops stale tiles",
      " Test Files  1 failed (1)",
      "      Tests  1 failed | 11 passed (12)",
    ].join("\n");
    expect(parseTestSummary(output, "vp test run src/player.test.ts")).toEqual({
      suite: "src/player.test.ts",
      passed: 11,
      failed: 1,
      skipped: 0,
      cases: [
        { name: "keeps the frame", status: "passed" },
        { name: "drops stale tiles", status: "failed" },
      ],
    });
  });

  it("reads cargo, go and pytest runs", () => {
    expect(
      parseTestSummary(
        "test cache::expires ... ok\ntest cache::refills ... FAILED\ntest result: FAILED. 1 passed; 1 failed; 0 ignored",
        "cargo test",
      ),
    ).toEqual({
      suite: null,
      passed: 1,
      failed: 1,
      skipped: 0,
      cases: [
        { name: "cache::expires", status: "passed" },
        { name: "cache::refills", status: "failed" },
      ],
    });
    expect(
      parseTestSummary("--- PASS: TestCache (0.00s)\nok  example/cache 0.01s", "go test ./..."),
    ).toEqual({
      suite: null,
      passed: 1,
      failed: 0,
      skipped: 0,
      cases: [{ name: "TestCache", status: "passed" }],
    });
    expect(
      parseTestSummary(
        "tests/test_notes.py::test_sort PASSED\n===== 1 passed, 2 skipped in 0.12s =====",
        "pytest -v",
      ),
    ).toEqual({
      suite: null,
      passed: 1,
      failed: 0,
      skipped: 2,
      cases: [{ name: "tests/test_notes.py::test_sort", status: "passed" }],
    });
  });

  it("does not read ordinary command output as a test run", () => {
    expect(parseTestSummary("On branch main\nnothing to commit", "git status")).toEqual(null);
  });
});
