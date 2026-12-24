import { assert, describe, it } from "@effect/vitest";
import { summarizeResult } from "./UltraResultSummary.ts";

describe("Ultra result summaries", () => {
  it("lifts the outcome out of a formatted report", () => {
    assert.deepEqual(
      summarizeResult(
        "# Report\n\n📋 SUMMARY: Model Routing now knows [Opus 5.6](https://example.com). **Both passed `all` seven evals**, and the fix is merged.\n\n🔍 WHAT I FOUND:\n- Did it work? Yes.\n\n✅ WHERE IT STANDS:\n- Merged in v1.2.3.",
      ),
      {
        line: "Model Routing now knows Opus 5.6. Both passed all seven evals, and the fix is merged.",
      },
    );
    assert.deepEqual(summarizeResult("```sh\nrm -rf x?\n```\n| a | b |\nDone with file_name.ts."), {
      line: "Done with file_name.ts.",
    });
    assert.deepEqual(summarizeResult(""), {});
  });

  it.each([
    ["Tests pass.\n\nWant me to merge it?", "Want me to merge it?"],
    [
      "I opened the page.\n\nPlease sign in, then tell me **“I'm in.”**\n\nNothing has been changed yet.",
      "Please sign in, then tell me “I'm in.”",
    ],
    [
      "📋 SUMMARY: The mock is above. **Does this look right?**\n\nDETAILS:\n- One.\n- Two.\n- Three.",
      "Does this look right?",
    ],
    [
      "SUMMARY: Layouts are ready.\n\n➡️ NEXT:\n- **Your call:** pick layout 1 or 2.\n- Tests run.\n- Build runs.",
      "Your call: pick layout 1 or 2.",
    ],
    ["The disk is full and I need your OK to delete old builds.", undefined],
    ["Which one? Read on.\n\nIt was the first.\n\nI fixed it.\n\nAll merged.", "Which one?"],
    ["All merged. Let me know if you want anything else?", undefined],
    ["Stage 2 is running. Waiting for its completion notification.", undefined],
    [
      "I found two ways.\n\nWhich would you prefer?\n\n1. Rewrite it.\n2. Patch it.\n3. Leave it.",
      "Which would you prefer?",
    ],
    [
      "Fixed the bug.\n\nWant me to open a PR?\n\n(Tests: 12 passed.)\n\nBranch: fix/x",
      "Want me to open a PR?",
    ],
    [
      "It is staged. I can't continue until you approve the migration.",
      "I can't continue until you approve the migration.",
    ],
    ["All good.\n\nPlease note the cache is now warm.", undefined],
    ["Why was it failing? The cache key was stale.", undefined],
    ["All good.\n   ```ts\n   const a = b ? c : d;\n   ```", undefined],
    ["It now reads `enabled ? fast : slow` from config.", undefined],
    ["See [why?](https://example.com) for details.", undefined],
    ["Is it safe to merge? Yes, all checks pass.", undefined],
    ["How did I fix it? By removing the lock.", undefined],
    [
      "Say go and I'll start all three, or tell me which to drop.",
      "Say go and I'll start all three, or tell me which to drop.",
    ],
    ["Should I merge it? No rush.", "Should I merge it?"],
    ["I can confirm that the tests pass once the cache is warm.", undefined],
    ["The logs tell me what went wrong: a null token.", undefined],
    ["Waiting on CI for your branch to finish.", undefined],
    ["Replied.\n\n> Can you fix this?", undefined],
    ["All good.\n\n```ts\nconst a = b ? c : d;", undefined],
    [
      "Tests pass.\n\nWant me to open a PR?\n\nI ran lint.\n\nI ran types.\n\nI ran units.\n\nAll green.",
      "Want me to open a PR?",
    ],
    ["Fixed.\n\nWhy did it break? A stale cache.\n\nIt is deployed.\n\nTests pass.", undefined],
  ])("decides whether %j waits on the user", (text, ask) => {
    const expected = text.includes("need your OK") ? text : ask;
    assert.equal(summarizeResult(text).ask, expected);
  });

  it("reads only the ends of an oversized reply", () => {
    const reply = "Done.\n" + "[".repeat(3_000_000) + "\nWant me to merge it?";
    assert.deepEqual(summarizeResult(reply), { line: "Done.", ask: "Want me to merge it?" });
  });
});
