import { describe, expect, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { taskSummary } from "./botTriggerSummary.ts";

describe("taskSummary", () => {
  it("suppresses promised next run when the parent Bot is paused while keeping cadence and independently paused triggers clear", () => {
    const now = Date.parse("2026-10-22T20:00:00.000Z");
    const nextRunAt = "2026-10-23T02:00:00.000Z";
    const enabledTrigger = {
      botId: "bot:joker",
      enabled: true,
      schedule: { type: "interval" as const, everyMs: 6 * 3_600_000 },
      nextRunAt,
    };

    expect(taskSummary(enabledTrigger, undefined, now, mSource, "en-US", true)).toBe(
      "Every 6 hours",
    );
    expect(
      taskSummary({ ...enabledTrigger, enabled: false }, undefined, now, mSource, "en-US", true),
    ).toBe("Every 6 hours · Paused");
    expect(taskSummary(enabledTrigger, undefined, now, mSource, "en-US", false)).toContain(
      "Every 6 hours · Next run",
    );
    expect(
      taskSummary({ ...enabledTrigger, botId: undefined }, undefined, now, mSource, "en-US"),
    ).toContain("Every 6 hours · Next run");
  });
});
