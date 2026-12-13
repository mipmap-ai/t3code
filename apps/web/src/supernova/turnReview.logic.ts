export type ReviewLineKind = "context" | "added" | "removed";

export interface ReviewLine {
  readonly kind: ReviewLineKind;
  /** The line's number on the side it belongs to: old for removed lines, new otherwise. */
  readonly number: number;
  readonly text: string;
}

export interface ReviewHunk {
  readonly lines: ReadonlyArray<ReviewLine>;
}

export interface ReviewPatch {
  readonly hunks: ReadonlyArray<ReviewHunk>;
  readonly additions: number;
  readonly deletions: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Reads the hunks of a single-file unified diff; headers and "\ No newline" markers are skipped. */
export function parseReviewPatch(patch: string): ReviewPatch {
  const hunks: ReviewLine[][] = [];
  let lines: ReviewLine[] | null = null;
  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;
  for (const raw of patch.split("\n")) {
    const header = HUNK_HEADER.exec(raw);
    if (header) {
      lines = [];
      hunks.push(lines);
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      continue;
    }
    if (lines === null || raw.startsWith("\\")) continue;
    const sign = raw[0];
    const text = raw.slice(1);
    if (sign === "+") {
      lines.push({ kind: "added", number: newLine, text });
      newLine += 1;
      additions += 1;
    } else if (sign === "-") {
      lines.push({ kind: "removed", number: oldLine, text });
      oldLine += 1;
      deletions += 1;
    } else if (sign === " " || raw === "") {
      // An empty raw line is a blank context line whose leading space was trimmed in transit.
      if (raw === "" && lines.length === 0) continue;
      lines.push({ kind: "context", number: newLine, text });
      oldLine += 1;
      newLine += 1;
    }
  }
  for (const hunk of hunks) {
    while (hunk.at(-1)?.kind === "context" && hunk.at(-1)?.text === "") hunk.pop();
  }
  return { hunks: hunks.map((hunkLines) => ({ lines: hunkLines })), additions, deletions };
}

/** The same hunks as they read after the change: removed lines dropped, the rest unmarked. */
export function resultingHunks(patch: ReviewPatch): ReadonlyArray<ReviewHunk> {
  return patch.hunks.map((hunk) => ({
    lines: hunk.lines
      .filter((line) => line.kind !== "removed")
      .map((line) => ({ ...line, kind: "context" as const })),
  }));
}

export function resultingText(patch: ReviewPatch): string {
  return resultingHunks(patch)
    .map((hunk) => hunk.lines.map((line) => line.text).join("\n"))
    .join("\n\n");
}

export type TestCaseStatus = "passed" | "failed" | "skipped";

export interface TestCase {
  readonly name: string;
  readonly status: TestCaseStatus;
}

export interface TestSummary {
  readonly suite: string | null;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly cases: ReadonlyArray<TestCase>;
}

const CASE_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly name: number;
  readonly status: (match: RegExpExecArray) => TestCaseStatus;
}> = [
  // XCTest: Test Case '-[Suite testName]' passed (0.01 seconds).
  {
    pattern: /^Test Case '(?:-\[\S+ )?([^'\]]+)\]?' (passed|failed|skipped)/,
    name: 1,
    status: (m) => (m[2] === "passed" ? "passed" : m[2] === "failed" ? "failed" : "skipped"),
  },
  // Swift Testing: ✔ Test name() passed after 0.01 seconds.
  {
    pattern: /^[✔✘] Test (.+?) (passed|failed)\b/,
    name: 1,
    status: (m) => (m[2] === "passed" ? "passed" : "failed"),
  },
  // cargo: test module::name ... ok
  {
    pattern: /^test (\S+) \.\.\. (ok|FAILED|ignored)$/,
    name: 1,
    status: (m) => (m[2] === "ok" ? "passed" : m[2] === "FAILED" ? "failed" : "skipped"),
  },
  // go: --- PASS: TestName (0.00s)
  {
    pattern: /^\s*--- (PASS|FAIL|SKIP): (\S+)/,
    name: 2,
    status: (m) => (m[1] === "PASS" ? "passed" : m[1] === "FAIL" ? "failed" : "skipped"),
  },
  // pytest -v: tests/test_x.py::test_name PASSED
  {
    pattern: /^(\S+::\S+) (PASSED|FAILED|SKIPPED)/,
    name: 1,
    status: (m) => (m[2] === "PASSED" ? "passed" : m[2] === "FAILED" ? "failed" : "skipped"),
  },
  // Vitest/Jest verbose: ✓ name (3 ms) / × name
  {
    pattern: /^\s*([✓√✗×✕])\s+(.+?)(?:\s+\(\d+(?:\.\d+)?\s*m?s\))?$/,
    name: 2,
    status: (m) => (m[1] === "✓" || m[1] === "√" ? "passed" : "failed"),
  },
];

interface Totals {
  passed: number;
  failed: number;
  skipped: number;
}

function totalsFrom(output: string): Totals | null {
  const xctest = /Executed (\d+) tests?, with (\d+) failures?/.exec(output);
  if (xctest) {
    const total = Number(xctest[1]);
    const failed = Number(xctest[2]);
    return { passed: total - failed, failed, skipped: 0 };
  }
  const cargo = /test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/.exec(output);
  if (cargo)
    return { passed: Number(cargo[1]), failed: Number(cargo[2]), skipped: Number(cargo[3]) };
  const vitest = /^\s*Tests\s+(.+)$/m.exec(output);
  const jest = /^Tests:\s+(.+)$/m.exec(output);
  const pytest = /^=+ (.*\b(?:passed|failed)\b.*) in [\d.]+s/m.exec(output);
  const line = vitest?.[1] ?? jest?.[1] ?? pytest?.[1];
  if (line) {
    const count = (word: string) => Number(new RegExp(`(\\d+) ${word}`).exec(line)?.[1] ?? 0);
    const totals = { passed: count("passed"), failed: count("failed"), skipped: count("skipped") };
    if (totals.passed + totals.failed + totals.skipped > 0) return totals;
  }
  return null;
}

function suiteFrom(output: string, command: string): string | null {
  const xctest = /Test Suite '([^']+)' started/.exec(output);
  if (xctest && !/^(All tests|Selected tests|.*\.xctest)$/.test(xctest[1] ?? "")) {
    return xctest[1] ?? null;
  }
  const filter = /--filter[= ](\S+)/.exec(command);
  if (filter) return filter[1] ?? null;
  const file = /(\S+\.(?:test|spec)\.[cm]?[jt]sx?|\S*test_\w+\.py|\S+Tests?\.swift)\b/.exec(
    command,
  );
  return file?.[1] ?? null;
}

/**
 * Reads a test run's summary from a command's output. Null when the output shows no test
 * totals or cases, so ordinary commands never read as test runs.
 */
export function parseTestSummary(output: string, command: string): TestSummary | null {
  const cases: TestCase[] = [];
  for (const line of output.split("\n")) {
    for (const { pattern, name, status } of CASE_PATTERNS) {
      const match = pattern.exec(line);
      if (match) {
        cases.push({ name: (match[name] ?? "").trim(), status: status(match) });
        break;
      }
    }
  }
  const totals = totalsFrom(output);
  if (totals === null && cases.length === 0) return null;
  const counted = totals ?? {
    passed: cases.filter((test) => test.status === "passed").length,
    failed: cases.filter((test) => test.status === "failed").length,
    skipped: cases.filter((test) => test.status === "skipped").length,
  };
  return { suite: suiteFrom(output, command), ...counted, cases };
}
