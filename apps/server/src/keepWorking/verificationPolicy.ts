import * as NodeUtil from "node:util";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";

import { verifierCommand } from "../relay/VerifiedOutcome.ts";

export function requestedChange(instruction: string) {
  const request = instruction.replace(
    /(?:^|[.!\n])\s*(?:please\s+)?(?:do not|don['’]t)\s+(?:touch|change|edit|modify)\s+(?:anything else|any other files?)(?=[.!](?:\s|$)|\s*(?:$|\n))/giu,
    ".",
  );
  if (/\?|\b(?:not|never|without|unless|instead|avoid|if|don['’]t|no)\b/iu.test(request)) return;
  if (
    /\b(?:skip|omit|defer|leave|let me|i['’]ll|i will)\b[^.!?\n]{0,48}\b(?:tests?|testing|checks?|verification)\b/iu.test(
      request,
    )
  )
    return;
  const match =
    /(?:^|[.!\n])\s*(?:please\s+)?(?:change|edit|fix|update|repair|create|modify)\s+(only\s+)?([`"']?)([\w./-]+\.\w+)\2(\s+only)?(?=[.!](?:\s|$)|\s*(?:$|\n))/iu.exec(
      instruction,
    );
  if (!match) return;
  const path = match[3]!.replace(/^\.\//u, "");
  // Do not require a code test for prose, assets or unsupported languages.
  if (path.startsWith("/") || path.includes("..") || !/\.(?:[cm]?[jt]sx?|py|go|rs)$/u.test(path))
    return;
  for (const [name] of instruction.matchAll(/(?<![\w/-])[\w/-]+(?:\.[\w-]+)+/gu)) {
    if (name !== path) return;
  }
  return { path, only: request !== instruction || !!(match[1] || match[4]) };
}

// A single literal cd may narrow the suite. Keep the full command as the
// receipt key so runs in different packages cannot clear each other's failures.
export function relevantCheck(input: string, path: string, workspaceRoot?: string | null) {
  if (input.length > 1024 || /[^\w./ '"@:-]/u.test(input.replace(/ +&& +/u, " "))) return;
  const command = verifierCommand(input).replace(/ +/gu, " ");
  const cd = /^cd (['"]?)((?:\.?\/)?\w[\w./-]*?)\/?\1 && (.+)$/u.exec(command);
  let suite = command;
  if (cd) {
    const cwd = cd[2]!.replace(/^\.\//u, "");
    const directory = cwd.startsWith("/") ? workspaceRelativeFilePath(cwd, workspaceRoot) : cwd;
    if (!directory || cwd.includes("..")) return;
    if (directory !== ".") {
      if (!path.startsWith(directory + "/")) return;
      path = path.slice(directory.length + 1);
    }
    suite = cd[3]!;
  }
  const directories = path.split("/").slice(0, -1);
  if (path.endsWith(".go")) {
    const pkg = [".", ...directories].join("/");
    const go = suite.replace(/^go test -v\b/u, "go test");
    if (go === "go test ./..." || go === "go test " + pkg || (pkg === "." && go === "go test"))
      return command;
    return;
  }
  const stem = path
    .split("/")
    .at(-1)!
    .replace(/\.\w+$/u, "");
  if (path.endsWith(".rs")) {
    if (suite === "cargo test" || (/^\w+$/u.test(stem) && suite === "cargo test " + stem))
      return command;
    return;
  }
  const filter = /^pnpm --filter (?:@[\w-]+\/)?(\w[\w.-]*) (.+)$/u.exec(suite);
  if (filter) {
    const scope = directories.indexOf(filter[1]!);
    if (scope < 0) return;
    directories.splice(0, scope + 1);
    suite = "pnpm " + filter[2]!;
  }
  const runner = path.endsWith(".py")
    ? /^(?:python3? -m |uv run )?pytest(?: -q)?(?: ([\w./-]+))?$/u
    : /^(?:(?:npm|pnpm|yarn|bun) (?:test|run test(?::(?:unit|integration|e2e))?)(?: (?:-- )?--run)?|vp test(?: run)?|(?:(?:npx|pnpm|bunx) )?(?:vitest(?: run)?|jest)|node --test)(?: (?:-- )?([\w./-]+))?$/u;
  const match = runner.exec(suite);
  if (!match) return;
  const file = match[1];
  if (!file) return command;
  if (file.startsWith("-") || file.startsWith("/") || file.includes("..")) return;
  const parts = file.replace(/^\.\//u, "").split("/");
  const name = parts.pop()!;
  // Accept colocated tests or a mirrored src/tests layout within the same package.
  const source = directories.join("/");
  const tests = parts.join("/");
  if (tests !== source && tests !== source.replace(/(^|\/)src(?=\/|$)/u, "$1tests")) {
    if (source || (tests !== "src" && tests !== "tests")) return;
  }
  if (path.endsWith(".py")) {
    if (name === `test_${stem}.py` || name === `${stem}_test.py`) return command;
  } else if (name.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/u, "") === stem && name !== stem) {
    return command;
  }
}

export function noTestsFound(output: string) {
  // Cargo also prints empty doc-test groups and Go lists packages with
  // no tests alongside real successes. Require evidence that all were empty.
  if (
    /^(?:running 0 tests|test result: ok\. 0 passed;)/mu.test(output) &&
    !/^test result: ok\. [1-9]\d* passed;/mu.test(output)
  )
    return true;
  if (
    /^(?:\?|ok)[ \t]+\S+.*\[no test(?: files|s to run)\]/mu.test(output) &&
    !/^ok[ \t]+\S+[ \t]+(?:\d+\.\d+s|\(cached\))[ \t]*$/mu.test(output)
  )
    return true;
  // A project command may run several suites or print a sample in a
  // captured log. A skip-only summary cannot cancel another real pass.
  if (
    (/^The following filters did not match any test files:[ \t]*$/mu.test(output) ||
      /^([#ℹ]) pass 0\r?\n\1 fail 0[ \t]*$/mu.test(output) ||
      /^[ \t]*Tests[ \t]+\d+ (?:skipped|todo)(?: \| \d+ (?:skipped|todo))* \(\d+\)[ \t]*$/mu.test(
        output,
      ) ||
      /^Tests:[ \t]+(?:\d+ (?:skipped|todo|pending), )+\d+ total[ \t]*$/mu.test(output) ||
      pytestSummary(output) === "empty" ||
      bunSummary(output) === "empty") &&
    !passingSummary(output)
  )
    return true;
  return /^[ \t]*(?:=+ )?(?:no tests? (?:files? )?found|no tests? (?:ran|collected))\b/imu.test(
    output,
  );
}

const bunCounts =
  /^[ \t]*(\d+) pass\r?\n(?:[ \t]*\d+ (?:skip|todo|filtered out)\r?\n)*[ \t]*(\d+) fail\r?\n(?:[ \t]*(\d+) errors?\r?\n)?(?:snapshots: [^\r\n]+\r?\n)?(?:[ \t]*(?:\d+ snapshots?, )?\d+ expect\(\) calls?\r?\n)?Ran \d+ tests? across \d+ files?\./gmu;

// Quiet Bun can omit the outer filename and all individual pass lines.
// Require a complete counter block starting here, never a later run's pass.
function bunPassAt(lines: readonly string[], index: number) {
  if (/^\(pass\) /u.test(lines[index]!)) return true;
  if (!/^[ \t]*[1-9]\d* pass$/u.test(lines[index]!)) return false;
  // Pass, skip, todo, filtered out, fail, error, snapshots, expect, Ran.
  const block = lines.slice(index, index + 9).join("\n");
  const report = block.matchAll(bunCounts).next().value;
  return report?.index === 0 && Number(report[2]) === 0 && !Number(report[3]);
}

// A test may log a complete report from another run. Only remove a nested
// report when a capture or an unfinished Bun run encloses it, and the next
// line shows the outer test passing. Never erase two consecutive runs.
function capturedReports(output: string, command?: string) {
  // A trimmed tool result loses the first Jest console header's indentation.
  output = output.replace(/^console\./u, "  console.");
  if (!/^(?:std(?:out|err) \| |bun test v|  console\.)/mu.test(output)) return output;
  const lines = output.split(/\r?\n/u);
  // A package script can interleave independent runners, even with exit 0.
  // Only a direct Bun command validated by relevantCheck establishes nesting.
  const directBun = /(?:^| && )bun test(?: |$)/u.test(command ?? "");
  const bunEnd = /^Ran \d+ tests? across \d+ files?\./u;
  let previous = "";
  let bun = false;
  let start = -1;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    if (start >= 0 && (bun ? bunEnd.test(previous) : /^[ \t]*Duration[ \t]/u.test(previous))) {
      // --bail adds one more line to the child's footer.
      if (bun && /^Bailed out after [1-9]\d* failures?$/u.test(line)) continue;
      const resumed = bun ? bunPassAt(lines, i) : /^[ \t]*✓ /u.test(line);
      if (resumed) lines.fill("", start, i);
      // This boundary applies only to the first report. A later pass may be unrelated.
      start = -1;
      if (!resumed) bun = false;
    }
    if (/^bun test v/u.test(line)) {
      start = directBun && bun && /(?:^bun test v|:\s*$)/u.test(previous) ? i : -1;
      bun = true;
    } else if (/^[ \t]*RUN[ \t]+v/u.test(line)) {
      start = /^std(?:out|err) \| /u.test(previous) ? i : -1;
      bun = false;
    } else if (bunEnd.test(line) && start === -1) {
      bun = false;
    }
    previous = line;
  }
  return lines.join("\n").replace(/^  console\.\w+\n(?:    .*\n)+(?=\n +at )/gmu, "");
}

// Node spec can buffer several test logs before printing the check marks.
// Only remove short samples within an uninterrupted passing progress block.
function withoutNodeSamples(output: string) {
  if (!output.includes("ℹ tests ") || !output.includes(" failed")) return output;
  const lines = output.split(/\r?\n/u);
  const progress = /^[ \t]*[✔﹣] .+ \([\d.]+ms\)(?: # .+)?$/u;
  for (const [i, line] of lines.entries()) {
    const count = /^ℹ tests ([1-9]\d*)$/u.exec(line)?.[1];
    if (!count || !i || !progress.test(lines[i - 1]!)) continue;
    const pass = lines[i + 1]?.startsWith("ℹ suites ") ? i + 2 : i + 1;
    const passed = Number(/^ℹ pass (\d+)$/u.exec(lines[pass] ?? "")?.[1]);
    if (!passed || lines[pass + 1] !== "ℹ fail 0") continue;
    const cancelled = lines[pass + 2];
    if (cancelled?.startsWith("ℹ cancelled ") && cancelled !== "ℹ cancelled 0") continue;
    const skipped = Number(/^ℹ skipped (\d+)$/u.exec(lines[pass + 3] ?? "")?.[1] ?? 0);
    const todo = Number(/^ℹ todo (\d+)$/u.exec(lines[pass + 4] ?? "")?.[1] ?? 0);
    if (passed + skipped + todo !== Number(count)) continue;
    const samples: number[] = [];
    let marks = 0;
    let j = i - 1;
    for (; j >= 0 && lines[j]; j--) {
      const row = lines[j]!;
      if (progress.test(row)) marks++;
      else if (/^[1-9]\d* failed(?:(?:, \d+ passed)? in \d+(?:\.\d+)?s|(?: [a-z]+)+)$/u.test(row))
        samples.push(j);
      else if (!/^[ \t]*▶ /u.test(row)) break;
    }
    if (lines[j] || marks < Number(count) || samples.length > Number(count)) continue;
    for (const index of samples) lines[index] = "";
  }
  return lines.join("\n");
}

// Short samples can also appear without a complete nested report. Require
// a real passing summary outside the sample before discarding it.
function withoutChildSummary(output: string, command?: string) {
  const report = withoutNodeSamples(capturedReports(output, command))
    .replace(
      /^std(?:out|err) \| .+\r?\n(?:\r?\n)?[ \t]*Test Files[ \t]+[1-9]\d* failed[^\r\n]*\r?\n(?:\r?\n)?[ \t]*Tests[ \t]+[1-9]\d* failed[^\r\n]*\r?\n(?=\r?\n)/gmu,
      "",
    )
    .replace(/^std(?:out|err) \| .+\r?\n(?:[^\r\n]+\r?\n)+(?=\r?\n)/gmu, "")
    .replace(
      /(^|\r?\n\r?\n)\d+ failed in [\d.]+s\r?\n(?=\.+\r?\n[1-9]\d* passed in [\d.]+s)/gu,
      "$1",
    );
  return report !== output && passingSummary(report) ? report : output;
}

function pytestSummary(output: string) {
  const summaries =
    /^(?:=+ )?(?:\d+ (?:failed|errors?|passed|skipped|deselected|xfailed|xpassed|warnings?|reruns?)(?:, |(?= in )))+ in \d+(?:\.\d+)?s(?: \(\d+:\d{2}:\d{2}\))?(?: =+)?$/gmu;
  let result: "passed" | "empty" | undefined;
  for (const [line] of output.matchAll(summaries)) {
    if (/\b[1-9]\d* (?:failed|errors?)\b/u.test(line)) return "failed";
    if (/\b[1-9]\d* passed\b/u.test(line)) result = "passed";
    else if (!result && /\b\d+ (?:deselected|skipped)\b/u.test(line)) result = "empty";
  }
  return result;
}

function bunSummary(output: string) {
  // With --bail Bun omits the usual counters and prints this terminal block.
  if (
    /^\(fail\) .+\r?\nRan \d+ tests? across \d+ files?\. [^\r\n]+\r?\nBailed out after [1-9]\d* failures?$/mu.test(
      output,
    )
  )
    return "failed";
  let result: "passed" | "empty" | undefined;
  for (const [, passed, failed, errors] of output.matchAll(bunCounts)) {
    if (Number(failed) > 0 || Number(errors) > 0) return "failed";
    if (Number(passed) > 0) result = "passed";
    else result ??= "empty";
  }
  return result;
}

// A successful shell wrapper can hide a failed suite. Only a runner's
// structured final counts can contradict exit 0. Individual failures,
// assertions and stderr can be expected output from passing tests.
export function failedTestSummary(output: string, command?: string) {
  output = withoutChildSummary(output, command);
  return (
    /^[ \t]*(?:Test Files|Tests)[ \t]+[1-9]\d* failed(?: \| \d+ (?:passed|skipped|todo))* \(\d+\)[ \t]*$/mu.test(
      output,
    ) ||
    /^(?:Test Suites|Tests):[ \t]+[1-9]\d* failed(?:, \d+ (?:passed|skipped|pending|todo))*, \d+ total[ \t]*$/mu.test(
      output,
    ) ||
    /^([#ℹ]) pass \d+\r?\n\1 fail (?:[1-9]\d*|0\r?\n\1 cancelled [1-9]\d*)[ \t]*$/mu.test(output) ||
    /^[ \t]*Errors[ \t]+[1-9]\d* errors?[ \t]*$/mu.test(output) ||
    pytestSummary(output) === "failed" ||
    bunSummary(output) === "failed" ||
    /^test result: FAILED\. \d+ passed; [1-9]\d* failed;/mu.test(output) ||
    /^FAIL[ \t]+[\w./-]+[ \t]+(?:\d+\.\d+s|\[build failed\])[ \t]*$/mu.test(output)
  );
}

export function testOutputFailed(output: string) {
  if (
    noTestsFound(output) ||
    /\bexit(?:ed)? (?:with )?(?:exit )?code:?\s*[1-9]\d*\b/iu.test(output) ||
    /^[ \t]*(?:FAIL(?:ED|URE)?\b|test result: FAILED\b|AssertionError\b|not ok\b|[#ℹ] (?:fail|cancelled) [1-9]\d*)/imu.test(
      output,
    ) ||
    /^[ \t]*(?:=+ |(?:Tests?|Test Files|Test Suites|Errors?):?[ \t]+)?(?:\d+ (?:passed|skipped|warnings?)(?:, | \| ))*[1-9]\d* (?:failed|errors?|failures?)\b/imu.test(
      output,
    )
  )
    return true;
  // A test can log an expected error. A later runner error invalidates an earlier pass.
  let start = 0;
  for (const error of output.matchAll(/^(stderr \| .+\r?\n)?[ \t]*error\b/gimu)) {
    if (!error[1]) start = error.index + error[0].length;
  }
  return start > 0 && !passingSummary(output.slice(start));
}

function passingSummary(text: string) {
  const vitest =
    /^[ \t]*Tests[ \t]+([1-9]\d*) passed(?: \| (\d+) skipped)?(?: \| (\d+) todo)? \((\d+)\)[ \t]*$/mu.exec(
      text,
    );
  if (vitest)
    return (
      Number(vitest[1]) + Number(vitest[2] ?? 0) + Number(vitest[3] ?? 0) === Number(vitest[4])
    );
  const jest =
    /^Tests:[ \t]+(?:(\d+) skipped, )?(?:(\d+) todo, )?([1-9]\d*) passed, (\d+) total[ \t]*$/mu.exec(
      text,
    );
  if (jest)
    return Number(jest[1] ?? 0) + Number(jest[2] ?? 0) + Number(jest[3]) === Number(jest[4]);
  return (
    /^([#ℹ]) pass [1-9]\d*\r?\n\1 fail 0[ \t]*$/mu.test(text) ||
    pytestSummary(text) === "passed" ||
    bunSummary(text) === "passed" ||
    /^test result: ok\. [1-9]\d* passed; 0 failed;/mu.test(text) ||
    /^ok[ \t]+[\w./-]+[ \t]+(?:\d+\.\d+s|\(cached\))$/mu.test(text)
  );
}

// Claude's native Bash result reports tool status and stdout/stderr but no
// exit code. Only consider runner summaries after the collector checks status.
export function confirmedClaudeTest(output: string, command?: string): boolean {
  const text = withoutChildSummary(NodeUtil.stripVTControlCharacters(output), command);
  return passingSummary(text) && !testOutputFailed(text) && !failedTestSummary(text, command);
}

export const verifyChange =
  "Confirm the requested file changed within the authorized scope, then verify the result. Report any missing evidence.";
export const verifyTest =
  "Only if authorized, run a relevant test from the workspace root as a plain, unpiped command and verify its result. Report any blocker if that is unavailable.";
