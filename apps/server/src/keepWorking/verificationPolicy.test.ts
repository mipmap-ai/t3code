import { assert, it } from "@effect/vitest";

import {
  confirmedClaudeTest,
  failedTestSummary,
  noTestsFound,
  relevantCheck,
  requestedChange,
} from "./verificationPolicy.ts";

it("keeps a single-file restriction without overriding a prohibition or guessing the target", () => {
  for (const text of [
    "Change only parser.ts. Do not touch anything else.",
    "Edit parser.ts. Don't change any other files.",
  ]) {
    assert.deepEqual(requestedChange(text), { path: "parser.ts", only: true });
  }
  for (const text of [
    "Do not change only parser.ts. Do not touch anything else.",
    "Change only parser.ts. Do not touch anything else. Never edit it.",
    "Change only parser.ts. Do not touch anything else?",
    "Change only parser.ts. Do not touch anything else. Edit index.ts.",
    "Change only parser.ts. Do not touch anything else unless needed.",
    "Change only parser.ts. Skip tests.",
    "Fix parser.ts. Please skip running the unit tests.",
    "Edit parser.ts. Leave the tests to me.",
    "Fix parser.ts. I'll run the tests myself.",
  ]) {
    assert.isUndefined(requestedChange(text), text);
  }
});

it("accepts scoped suites and preserves the full command for matching reruns", () => {
  for (const [command, path] of [
    ["cd app && npm test", "app/parser.ts"],
    ["pnpm --filter x test", "packages/x/parser.ts"],
    ["pnpm --filter @scope/x test", "packages/x/src/parser.ts"],
    ["npm run test:unit", "parser.ts"],
    ["pnpm vitest run src/parser.test.ts", "src/parser.ts"],
    ["bunx vitest run", "parser.ts"],
    ["uv run pytest -q tests/test_parser.py", "src/parser.py"],
    ["cargo test parser", "src/parser.rs"],
    ["go test -v ./...", "pkg/parser.go"],
    ["go test ./pkg", "pkg/parser.go"],
    ["cd server && go test ./pkg", "server/pkg/parser.go"],
  ] as const) {
    assert.equal(relevantCheck(command, path), command);
  }
  assert.equal(
    relevantCheck("/bin/zsh -lc 'cd app && npm test'", "app/parser.ts"),
    "cd app && npm test",
  );
  for (const command of ["cd /repo && npm test", "cd '/repo/app' && npm test"]) {
    assert.equal(relevantCheck(command, "app/parser.ts", "/repo"), command);
  }
});

it("rejects unrelated scopes, discovery, extra shell operations and arbitrary scripts", () => {
  for (const command of [
    "cd other && npm test",
    "cd app && npm test && true",
    "cd app && npm test || true",
    "cd app; npm test",
    "cd $(pwd) && npm test",
    "true&&/bin/sh -c 'npm test'",
    "pnpm --filter other test",
    "pnpm --filter app test -- --listTests",
    "npm run test:list",
    "npm run test:unit -- --help",
    "npm run test:unit -- other.test.ts",
    "pnpm vitest run other/parser.test.ts",
    "bunx vitest run parser.test.ts",
    "pnpm vitest run | tail",
    "cd /repo2/app && npm test",
    "cd .//repo && npm test",
    "cd /repo/app/../other && npm test",
    "cd /repo/other && npm test",
  ]) {
    assert.isUndefined(relevantCheck(command, "app/parser.ts", "/repo"), command);
  }
  assert.isUndefined(relevantCheck("cd /repo && npm test", "parser.ts"));
  assert.isUndefined(relevantCheck("uv run pytest other/test_parser.py", "app/parser.py"));
  assert.isUndefined(relevantCheck("cargo test other", "src/parser.rs"));
  assert.isUndefined(relevantCheck("cargo test --list", "src/parser.rs"));
  assert.isUndefined(relevantCheck("go test ./other", "pkg/parser.go"));
  assert.isUndefined(relevantCheck("go test ./pkg -list .", "pkg/parser.go"));
});

it("requires a positive runner summary for a completed native Claude test", () => {
  for (const output of [
    " Test Files  1 passed (1)\n      Tests  6 passed (6)\n   Duration  3.24s",
    "Tests:       2 passed, 2 total",
    "Tests  5 passed | 1 skipped (6)",
    "Tests: 1 skipped, 5 passed, 6 total",
    "5 passed, 2 warnings in 0.12s",
    "=== 5 passed, 1 skipped, 1 warning in 0.12s ===",
    "✓ handles 1 failed request\nTests 1 passed (1)",
    "stderr | parser.test.ts > rejects bad input\nError: expected\nTests 1 passed (1)",
    "Tests 1 passed (1)\nstderr | parser.test.ts > rejects bad input\nError: expected",
    "TAP version 13\n# pass 2\n# fail 0\n# cancelled 0",
    "ℹ pass 2\nℹ fail 0",
    "=== 1 passed in 0.03s ===",
    "=== 2 passed in 65.02s (0:01:05) ===",
    "=== 1 passed, 2 deselected in 0.03s ===",
    "1 passed, 2 rerun in 0.05s",
    "test result: ok. 1 passed; 0 failed; 0 ignored",
    "ok  \tmodule/pkg\t0.04s",
  ]) {
    assert.isTrue(confirmedClaudeTest(output), output);
  }
  for (const output of [
    "All tests passed",
    "Tests 0 passed (0)",
    "Tests 1 passed (2)",
    "Tests  5 passed | 1 skipped (7)",
    "Tests: 1 skipped, 5 passed, 7 total",
    "Tests: 1 skipped, 0 passed, 1 total",
    "Tests 1 passed (1)\nTest Files 1 failed | 1 passed (2)",
    "Tests: 1 skipped, 5 passed, 6 total\nTest Suites: 1 failed, 1 passed, 2 total",
    "5 passed, 2 warnings in 0.12s\n=== 1 failed, 1 passed in 0.03s ===",
    "Tests  5 passed | 1 skipped (6)\nErrors 1 error",
    "Tests 1 passed (1)\nError: process crashed",
    "Tests 1 passed (1)\nFailed to run suite",
    "# pass 1",
    "# pass 1\n# fail 1",
    "# pass 1\n# fail 0\n# cancelled 1",
    "Tests 1 passed (1)\nProcess exited with code 1",
    "Tests 1 passed (1)\nNo test files found",
    "Tests 1 passed (1)\n\u001B[31mFAIL\u001B[0m src/parser.test.ts",
    "Tests 1 passed (1)\n1 failed",
    "ok  \tmodule/pkg\t0.04s [no tests to run]",
  ]) {
    assert.isFalse(confirmedClaudeTest(output), output);
  }
});

it("distinguishes a multiline Vitest log sample from failed suites outside it", () => {
  const sample =
    "stderr | child.test.js > child run\nTest Files 1 failed (1)\n\nTests 1 failed (1)\n\n";
  const passed =
    " ✓ child.test.js > child run 1ms\n\n Test Files  1 passed (1)\n      Tests  1 passed (1)";
  const mixed = " Test Files  1 failed | 8 passed (9)\n      Tests  5 failed | 234 passed (239)";
  for (const output of [sample + passed, (sample + passed).replaceAll("\n", "\r\n")]) {
    assert.isFalse(failedTestSummary(output), output);
    assert.isTrue(confirmedClaudeTest(output), output);
  }
  for (const output of [
    sample,
    sample + mixed,
    mixed + "\n" + sample + passed,
    sample + passed + "\n" + mixed,
    "stdout | child run\nordinary log\n\nTests 1 failed (1)\n\n" + passed,
  ]) {
    assert.isTrue(failedTestSummary(output), output);
    assert.isFalse(confirmedClaudeTest(output), output);
  }
});

it.each([
  "=== 1 failed, 1 passed in 65.02s (0:01:05) ===",
  "=== 1 failed, 2 deselected in 0.03s ===",
  "1 failed, 2 rerun in 0.05s",
  "=== 1 passed, 1 error, 1 rerun in 0.07s ===",
])("recognizes the pytest failure summary %s even with a successful exit", (summary) => {
  assert.isTrue(failedTestSummary(summary));
  assert.isFalse(confirmedClaudeTest(summary));
});

it.each(["#", "ℹ"])("rejects empty or cancelled Node runs using %s counters", (mark) => {
  const skipped =
    "# tests 1\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 1".replaceAll("#", mark);
  const cancelled = "# pass 1\n# fail 0\n# cancelled 1".replaceAll("#", mark);
  const passed = "# pass 1\n# fail 0\n# cancelled 0".replaceAll("#", mark);
  assert.isTrue(noTestsFound(skipped));
  assert.isFalse(noTestsFound(skipped + "\n" + passed));
  assert.isTrue(failedTestSummary(cancelled));
  assert.isTrue(failedTestSummary(cancelled + "\n" + passed));
  assert.isFalse(confirmedClaudeTest(cancelled));
});

it("requires an executed test for decorated empty and skipped-only pytest summaries", () => {
  assert.isTrue(noTestsFound("=========== no tests ran in 0.02s =========="));
  assert.isTrue(noTestsFound("===== 7 skipped in 0.02s ====="));
  assert.isTrue(noTestsFound("2 skipped, 3 deselected in 0.04s"));
  assert.isFalse(noTestsFound("2 passed, 3 skipped in 0.02s"));
});

it("distinguishes logged examples followed by runner progress from real failing summaries", () => {
  const printed = "1 failed in 0.03s";
  const python = "1 passed in 0.02s";
  const node = "ℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0";
  for (const output of [
    [printed, ".", python],
    [printed, "✔ a parser example (0.42ms)", node],
    ["1 failed request", "✔ checks reports (0.42ms)", node],
  ]) {
    assert.isFalse(failedTestSummary(output.join("\n")));
    assert.isTrue(confirmedClaudeTest(output.join("\n")));
  }
  for (const output of [
    [printed, python],
    [printed, node],
    [python, printed],
    [".", printed, ".", python],
  ]) {
    assert.isTrue(failedTestSummary(output.join("\n")));
    assert.isFalse(confirmedClaudeTest(output.join("\n")));
  }
});
