import * as NodeUtil from "node:util";

import { verifierCommand } from "../relay/VerifiedOutcome.ts";

export function requestedChange(instruction: string) {
  const request = instruction.replace(
    /(?:^|[.!\n])\s*(?:please\s+)?(?:do not|don['’]t)\s+(?:touch|change|edit|modify)\s+(?:anything else|any other files?)(?=[.!](?:\s|$)|\s*(?:$|\n))/giu,
    ".",
  );
  if (/\?|\b(?:not|never|without|unless|instead|avoid|if|don['’]t|no)\b/iu.test(request)) return;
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
export function relevantCheck(input: string, path: string) {
  if (input.length > 1024 || /[^\w./ '"@:-]/u.test(input.replace(/ +&& +/u, " "))) return;
  const command = verifierCommand(input).replace(/ +/gu, " ");
  const cd = /^cd (?:\.\/)?(\w[\w./-]*?)\/? && (.+)$/u.exec(command);
  let suite = command;
  if (cd) {
    const directory = cd[1]!;
    if (directory.includes("..") || !path.startsWith(directory + "/")) return;
    path = path.slice(directory.length + 1);
    suite = cd[2]!;
  }
  const directories = path.split("/").slice(0, -1);
  if (path.endsWith(".go")) {
    const pkg = [".", ...directories].join("/");
    if (
      suite === "go test ./..." ||
      suite === "go test " + pkg ||
      (pkg === "." && suite === "go test")
    )
      return command;
    return;
  }
  if (path.endsWith(".rs")) return suite === "cargo test" ? command : undefined;
  const filter = /^pnpm --filter (?:@[\w-]+\/)?(\w[\w.-]*) (.+)$/u.exec(suite);
  if (filter) {
    if (!directories.includes(filter[1]!)) return;
    suite = "pnpm " + filter[2]!;
  }
  const runner = path.endsWith(".py")
    ? /^(?:python3? -m )?pytest(?: -q)?(?: ([\w./-]+))?$/u
    : /^(?:(?:npm|pnpm|yarn|bun) (?:test|run test(?::(?:unit|integration|e2e))?)(?: (?:-- )?--run)?|vp test(?: run)?|(?:npx )?(?:vitest(?: run)?|jest)|node --test)(?: (?:-- )?([\w./-]+))?$/u;
  const match = runner.exec(suite);
  if (!match) return;
  const file = match[1];
  if (!file) return command;
  if (file.startsWith("-") || file.includes("..")) return;
  const stem = path
    .split("/")
    .at(-1)!
    .replace(/\.\w+$/u, "");
  const name = file.split("/").at(-1)!;
  if (path.endsWith(".py")) {
    if (name === `test_${stem}.py` || name === `${stem}_test.py`) return command;
  } else if (name.replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/u, "") === stem && name !== stem) {
    return command;
  }
}

// Claude's native Bash result reports tool status and stdout/stderr but no
// exit code. Only consider runner summaries after the collector checks status.
export function confirmedClaudeTest(output: string): boolean {
  const text = NodeUtil.stripVTControlCharacters(output);
  if (
    /\b(?:[1-9]\d* (?:failed|errors?|failures?)|no tests? (?:files? )?found|exit(?:ed)? (?:with )?(?:exit )?code:?\s*[1-9]\d*)\b|^[ \t]*(?:FAIL(?:ED)?\b|ERROR\b|AssertionError\b|not ok\b|[#ℹ] (?:fail|cancelled) [1-9]\d*)/imu.test(
      text,
    )
  )
    return false;
  return (
    /^[ \t]*Tests[ \t]+([1-9]\d*) passed \(\1\)[ \t]*$/mu.test(text) ||
    /^Tests:[ \t]+([1-9]\d*) passed, \1 total[ \t]*$/mu.test(text) ||
    /^([#ℹ]) pass [1-9]\d*\r?\n\1 fail 0[ \t]*$/mu.test(text) ||
    /^(?:=+ )?[1-9]\d* passed in \d+(?:\.\d+)?s(?: =+)?$/mu.test(text) ||
    /^test result: ok\. [1-9]\d* passed; 0 failed;/mu.test(text) ||
    /^ok[ \t]+[\w./-]+[ \t]+(?:\d+\.\d+s|\(cached\))$/mu.test(text)
  );
}

export const verifyChange =
  "Confirm the requested file changed within the authorized scope, then verify the result. Report any missing evidence.";
export const verifyTest =
  "Check the requested change with a relevant authorized test and verify its result. Report any blocker if that is unavailable.";
