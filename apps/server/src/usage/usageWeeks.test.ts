import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { followWeeks, type UsageReading, type UsageWeek } from "./usageWeeks.ts";

const HOUR = 3_600_000;
const at = (hours: number) => 1_800_000_000_000 + hours * HOUR;

const reading = (hour: number, usedPercent: number, resetHour: number | null): UsageReading => ({
  key: "login",
  provider: "codex",
  source: "own",
  plan: "pro",
  readAt: at(hour),
  window: {
    id: "secondary",
    kind: "weekly",
    usedPercent,
    ...(resetHour === null
      ? {}
      : { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(at(resetHour))) }),
  },
});

const closedWeeks = (readings: ReadonlyArray<UsageReading>) => {
  let weeks: ReadonlyMap<string, UsageWeek> = new Map();
  return readings.flatMap((next) => {
    const followed = followWeeks(weeks, [next]);
    weeks = followed.weeks;
    return followed.closed.map((week) => ({
      used: week.reading.window.usedPercent,
      closedAt: (week.closedAt - at(0)) / HOUR,
      hoursObserved: week.hoursObserved,
      hoursFull: week.hoursFull,
    }));
  });
};

it("closes a week at its reset with the last reading before it", () => {
  const week = [reading(0, 90, 3), reading(1, 100, 3), reading(2, 100, 3)];
  const closed = [{ used: 100, closedAt: 3, hoursObserved: 3, hoursFull: 2 }];
  expect(closedWeeks([...week, reading(4, 1, 171)])).toEqual(closed);
  // Claude names no reset until the new week is first used.
  expect(closedWeeks([...week, reading(4, 0, null), reading(5, 1, 172)])).toEqual(closed);
});

it("closes a week that is reset early, and none while an unused window slides along", () => {
  expect(closedWeeks([reading(0, 60, 100), reading(1, 0, 169)])).toEqual([
    { used: 60, closedAt: 1, hoursObserved: 1, hoursFull: 0 },
  ]);
  expect(closedWeeks([reading(0, 0, 168), reading(2, 0, 170), reading(4, 0, 172)])).toEqual([]);
});
