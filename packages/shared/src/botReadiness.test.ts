import { describe, expect, it } from "vite-plus/test";

import { evaluateBotReadiness } from "./botReadiness.ts";

const ready = {
  enabled: true,
  runtimeMode: "full-access",
  instructions: "Review new pull requests, comment on real bugs, then stop.",
  limitMinutes: 15,
  threadMode: "new_thread",
} as const;
const signed = { schedule: { type: "webhook" }, webhook: { hasSecret: true } } as const;
const unsigned = { schedule: { type: "webhook" }, webhook: { hasSecret: false } } as const;
const timer = { schedule: { type: "interval" } } as const;
const watcher = `${ready.instructions} Call watch_pull_request on each one.`;

type Bot = Parameters<typeof evaluateBotReadiness>[0];
type Triggers = Parameters<typeof evaluateBotReadiness>[1];

describe("evaluateBotReadiness", () => {
  it.each<[string, Partial<Bot>, Triggers, string[]]>([
    ["a bounded Bot with signed triggers", {}, [signed, timer], []],
    ["no run limit", { limitMinutes: null }, [], ["unbounded_limit"]],
    ["one unsigned webhook among others", {}, [signed, unsigned], ["unsigned_webhook"]],
    [
      "an unsigned webhook without full access",
      { runtimeMode: "approval-required" },
      [unsigned],
      ["unsigned_webhook"],
    ],
    [
      "a PR watcher that settles by default",
      { instructions: watcher },
      [],
      ["pr_watcher_auto_settle"],
    ],
    ["a PR watcher that keeps its thread", { instructions: watcher, autoSettle: false }, [], []],
    ["a PR watcher in one thread", { instructions: watcher, threadMode: "continue" }, [], []],
    [
      "only unwatch_pull_request",
      { instructions: `${ready.instructions} Call unwatch_pull_request.` },
      [],
      [],
    ],
    [
      "short instructions with full access",
      { instructions: "  Fix the build.  " },
      [],
      ["short_instructions"],
    ],
    [
      "short instructions without full access",
      { instructions: "Fix the build.", runtimeMode: "auto" },
      [],
      [],
    ],
    ["short instructions while paused", { instructions: "Fix the build.", enabled: false }, [], []],
    [
      "everything at once",
      { instructions: "watch_pull_request", limitMinutes: null },
      [unsigned],
      ["unbounded_limit", "unsigned_webhook", "pr_watcher_auto_settle", "short_instructions"],
    ],
  ])("reports %s", (_name, bot, triggers, codes) => {
    const warnings = evaluateBotReadiness({ ...ready, ...bot }, triggers);
    expect(warnings.map((warning) => warning.code)).toEqual(codes);
  });
});
