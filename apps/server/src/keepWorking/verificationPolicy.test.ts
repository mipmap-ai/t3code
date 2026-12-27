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

it.each([
  "Test Files 1 skipped (1)\nTests 1 skipped (1)",
  "Tests 1 todo (1)",
  "Tests 1 skipped | 1 todo (2)",
  "Tests: 2 skipped, 2 total",
  "Tests: 1 skipped, 2 todo, 3 total",
  " 0 pass\n 1 skip\n 0 fail\nRan 1 test across 1 file. [8.00ms]",
  " 0 pass\n 1 todo\n 0 fail\nRan 1 test across 1 file. [1.00ms]",
])("does not credit a skip-only or todo-only runner summary: %s", (summary) => {
  assert.isTrue(noTestsFound(summary));
  assert.isFalse(confirmedClaudeTest(summary));
  assert.isFalse(noTestsFound(summary + "\nTests 1 passed (1)"));
});

it("recognizes logged examples and mixed successful runner output", () => {
  const pass = " Test Files 1 passed (1)\n      Tests 1 passed (1)";
  for (const output of [
    "stdout | parser > sample\n1 skipped in 0.02s\n\n ✓ parser (1 test) 2ms\n\n" + pass,
    "stderr | parser > sample\n# pass 0\n# fail 0\n\n" + pass,
    pass + "\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 1",
    "1 failed in 0.03s\n▶ logger\n  ✔ sample (0.4ms)\n  ✔ regular (1.2ms)\n✔ logger (2ms)\nℹ tests 2\nℹ pass 2\nℹ fail 0",
    " 1 pass\n 1 skip\n 0 fail\n 1 expect() calls\nRan 2 tests across 1 file. [8.00ms]",
  ]) {
    assert.isFalse(noTestsFound(output), output);
    assert.isFalse(failedTestSummary(output), output);
    assert.isTrue(confirmedClaudeTest(output), output);
  }
});

it("rejects Vitest errors and Bun failures even alongside passed tests", () => {
  for (const output of [
    " Tests 1 passed (1)\n    Errors  1 error",
    " 1 pass\n 1 skip\n 1 todo\n 1 fail\n 2 expect() calls\nRan 4 tests across 1 file. [3.00ms]",
  ]) {
    assert.isTrue(failedTestSummary(output), output);
    assert.isFalse(confirmedClaudeTest(output), output);
  }
});

it("recognizes Bun filter misses and module load errors, even when a wrapper hides the exit", () => {
  assert.isTrue(
    noTestsFound("bun test v1.4.5\nThe following filters did not match any test files:\n x"),
  );
  assert.isTrue(failedTestSummary(" 0 pass\n 1 fail\n 1 error\nRan 1 test across 1 file. [4ms]"));
  for (const output of [
    " Tests 1 passed | 2 skipped | 1 todo (4)",
    "Tests: 1 skipped, 2 todo, 1 passed, 4 total",
  ])
    assert.isTrue(confirmedClaudeTest(output), output);
  assert.isFalse(confirmedClaudeTest("Tests 1 passed | 1 todo (3)"));
});

it("only ignores nested reports inside the runner's own capture boundaries", () => {
  const vitestFailure =
    " RUN  v5.1\n\n FAIL child.test.ts\n Test Files 1 failed (1)\n Tests 1 failed (1)\n Duration 30ms";
  const vitestPass =
    " ✓ outer.test.ts (1 test) 2ms\n\n Test Files 1 passed (1)\n Tests 1 passed (1)";
  const bunFailure =
    "bun test v1.4.5\n\nchild.test.ts:\n 0 pass\n 1 fail\nRan 1 test across 1 file. [3ms]";
  const bunPass = "(pass) outer [1ms]\n\n 1 pass\n 0 fail\nRan 1 test across 1 file. [5ms]";
  const jestLog =
    "  console.log\n    FAIL fixture.test.ts\n    Tests: 1 failed, 1 total\n\n      at Object.log (outer.test.ts:3:11)";
  for (const output of [
    "stdout | outer.test.ts > renders\n\n" + vitestFailure + "\n\n\n" + vitestPass,
    "bun test v1.4.5\n\nouter.test.ts:\n" + bunFailure + "\n\n" + bunPass,
    jestLog + "\n\nPASS outer.test.ts\nTests: 1 passed, 1 total",
    jestLog.trimStart() + "\n\nPASS outer.test.ts\nTests: 1 passed, 1 total",
  ]) {
    const command = output.startsWith("bun test ") ? "bun test" : undefined;
    assert.isFalse(failedTestSummary(output, command));
    assert.isTrue(confirmedClaudeTest(output, command), output);
  }
  for (const output of [
    vitestFailure + "\n\n" + vitestPass,
    vitestFailure + "\n\n RUN v5.1\n\n" + vitestPass,
    bunFailure + "\n\n" + bunPass,
    bunFailure + "\n\nbun test v1.4.5\n\n" + bunPass,
    "FAIL child.test.ts\nTests: 1 failed, 1 total\nPASS outer.test.ts\nTests: 1 passed, 1 total",
  ]) {
    assert.isTrue(failedTestSummary(output), output);
    assert.isFalse(confirmedClaudeTest(output));
  }
});

it.each([
  " 1 pass\n 1 fail\nsnapshots: +1 added, 1 failed\n 2 expect() calls",
  " 1 pass\n 1 fail\n 1 snapshots, 2 expect() calls",
  " 0 pass\n 1 filtered out\n 1 fail\nsnapshots: 1 failed\n 1 expect() calls",
])("keeps Bun snapshot failures across subsequent runs: %s", (counts) => {
  const failed = counts + "\nRan 2 tests across 1 file. [5ms]";
  const passed = " 1 pass\n 0 fail\nRan 1 test across 1 file. [3ms]";
  for (const text of [failed, failed + "\n" + passed, passed + "\n" + failed]) {
    assert.isTrue(failedTestSummary(text));
    assert.isFalse(confirmedClaudeTest(text));
  }
});

it("credits Bun snapshots and filtered runs with a positive executed count", () => {
  for (const summary of [
    " 1 pass\n 0 fail\nsnapshots: +1 added\n 1 expect() calls",
    " 1 pass\n 1 filtered out\n 0 fail\n 1 snapshots, 1 expect() calls",
  ]) {
    assert.isTrue(confirmedClaudeTest(summary + "\nRan 1 test across 1 file. [3ms]"));
  }
});

it("recognizes Node spec samples from two files or adjacent test logs", () => {
  const sample = "1 failed in 0.03s";
  const first = "✔ basic (0.301375ms)";
  const second = "✔ sample (0.452875ms)";
  const counts = "ℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\nℹ cancelled 0";
  for (const lines of [
    [first, sample, second, counts],
    [sample, sample, first, second, counts],
    [sample, first, sample, second, counts],
  ]) {
    const output = lines.join("\n");
    assert.isFalse(failedTestSummary(output), output);
    assert.isTrue(confirmedClaudeTest(output), output);
  }
  const passed = [first, second, counts].join("\n");
  const failed = "✖ fails (0.2ms)\nℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 1";
  for (const lines of [
    ["FAILED test_calc.py::test_subtract - assert (5 - 3) == 1", sample, passed],
    [sample, sample, sample, passed],
    [failed, passed],
    [passed, failed],
  ]) {
    const output = lines.join("\n");
    assert.isTrue(failedTestSummary(output), output);
    assert.isFalse(confirmedClaudeTest(output), output);
  }
});

it.each([
  ["﹣ k (0.045ms) # SKIP", 1, 0],
  ["﹣ k (0.036ms) # why", 1, 0],
  ["✔ k (0.046ms) # TODO", 0, 1],
] as const)("credits Node spec progress with a logged example and %s", (mark, skipped, todo) => {
  const output = [
    "1 failed in 0.03s",
    "✔ s (0.493ms)",
    mark,
    "ℹ tests 2",
    "ℹ suites 0",
    "ℹ pass 1",
    "ℹ fail 0",
    "ℹ cancelled 0",
    "ℹ skipped " + skipped,
    "ℹ todo " + todo,
  ].join("\n");
  assert.isFalse(failedTestSummary(output));
  assert.isTrue(confirmedClaudeTest(output));
  for (const bad of [
    output.replace("pass 1", "pass 0"),
    output.replace("pass 1", "pass 2"),
    output.replace("fail 0", "fail 1"),
    output.replace("cancelled 0", "cancelled 1"),
  ]) {
    assert.isTrue(failedTestSummary(bad), bad);
    assert.isFalse(confirmedClaudeTest(bad), bad);
  }
});

it.each(["1 failed, 2 passed in 0.10s", "3 failed logins blocked"])(
  "distinguishes Node spec log %s from a separate failing run",
  (sample) => {
    const output = sample + "\n✔ s (0.479ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0";
    assert.isFalse(failedTestSummary(output));
    assert.isTrue(confirmedClaudeTest(output));
    for (const failed of [
      "FAILED test_calc.py::test_subtract\n1 failed, 2 passed in 0.10s",
      "✖ f (0.275ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1",
    ]) {
      for (const mixed of [failed + "\n" + output, output + "\n" + failed]) {
        assert.isTrue(failedTestSummary(mixed), mixed);
        assert.isFalse(confirmedClaudeTest(mixed), mixed);
      }
    }
  },
);

it("blocks Bun bailouts at the runner boundary even alongside a later pass", () => {
  const bail = "Bailed out after 1 failure";
  const failed = "(fail) b\nRan 2 tests across 1 file. [6.00ms]\n" + bail;
  const passed = "(pass) marker\n\n 1 pass\n 0 fail\nRan 1 test across 1 file. [4.00ms]";
  const nested = [
    "bun test v1.3.10",
    "outer.test.ts:",
    "bun test v1.3.10",
    "child.test.ts:",
    failed,
    passed,
  ].join("\n");
  assert.isFalse(failedTestSummary(nested, "bun test"));
  assert.isTrue(confirmedClaudeTest(nested, "bun test"));
  for (const text of [
    failed,
    failed + "\n" + passed,
    passed + "\n" + failed,
    failed + "\n" + nested,
    nested + "\n" + failed,
  ]) {
    assert.isTrue(failedTestSummary(text), text);
    assert.isFalse(confirmedClaudeTest(text), text);
  }
  assert.isFalse(failedTestSummary(bail + "\n" + passed));
  assert.isTrue(confirmedClaudeTest(bail + "\n" + passed));
});

it.each(["", "outer.test.ts:\n"])("handles Bun's quiet output with outer label %s", (label) => {
  const header = "bun test v1.3.10 (30e609e0)\n";
  const summary = "Ran 1 test across 1 file. [6.00ms]";
  const pass = " 1 pass\n 0 fail\n 1 expect() calls\n" + summary;
  const fail = " 0 pass\n 1 fail\n" + summary;
  for (const end of [fail, "(fail) b\n" + summary + "\nBailed out after 1 failure"]) {
    const child = header + "child.test.ts:\n" + end + "\n\n";
    const nested = header + label + child + pass;
    for (const command of ["bun test", "cd lib && bun test outer.test.ts"]) {
      assert.isTrue(confirmedClaudeTest(nested, command));
      assert.isFalse(failedTestSummary(nested, command));
    }
    // Two independent Bun processes in a package script can produce the
    // same output, even when one or both print progress.
    for (const command of [undefined, "npm test", "bun run test", "cd lib && bun run test:unit"]) {
      assert.isFalse(confirmedClaudeTest(nested, command));
      assert.isTrue(failedTestSummary(nested, command));
    }
    for (const mixed of [
      child + pass,
      child + nested,
      nested + "\n" + child,
      header + label + child + fail,
      header + label + child + fail + "\n" + pass,
      header + label + child + " 1 pass\n 0 fail\n" + header + pass,
      header + label + child + header + pass,
    ]) {
      assert.isFalse(confirmedClaudeTest(mixed, "bun test"), mixed);
      assert.isTrue(failedTestSummary(mixed, "bun test"), mixed);
    }
  }
});
