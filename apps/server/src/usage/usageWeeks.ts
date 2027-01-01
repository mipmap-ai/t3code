import type { ServerProviderUsageWindow } from "@t3tools/contracts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** One account's reading of one limit. `key` names the account here and is never reported. */
export interface UsageReading {
  readonly key: string;
  readonly provider: string;
  readonly source: "own" | "hub";
  readonly plan: string;
  readonly window: Pick<
    ServerProviderUsageWindow,
    "id" | "kind" | "usedPercent" | "resetsAt" | "windowDurationMins"
  >;
  readonly readAt: number;
}

/** What has been seen of an account's week so far. */
export interface UsageWeek {
  readonly reading: UsageReading;
  readonly hoursObserved: number;
  readonly hoursFull: number;
}

const resetOf = ({ window }: UsageReading) => {
  const at = Date.parse(window.resetsAt ?? "");
  return Number.isFinite(at) ? at : null;
};

function scopeOf({ provider, window }: UsageReading) {
  if (provider === "antigravity") {
    return /^(gemini|3p)-/.exec(window.id)?.[1] ?? "overall";
  }
  return window.id.startsWith("seven_day_") ? "model" : "overall";
}

/** What metrics say about a reading, as it stood at `now`. */
export function readingProperties(reading: UsageReading, now: number) {
  const { provider, source, plan, window, readAt } = reading;
  const reset = resetOf(reading);
  const length =
    (window.windowDurationMins ?? (window.kind === "weekly" ? 7 * 24 * 60 : 0)) * MINUTE;
  return {
    provider,
    source,
    plan,
    window: window.kind,
    scope: scopeOf(reading),
    usedPercent: Math.round(window.usedPercent),
    ...(reset === null || length === 0
      ? {}
      : {
          timeGonePercent: Math.round(
            Math.min(100, Math.max(0, 100 - ((reset - now) / length) * 100)),
          ),
        }),
    readingAgeMins: Math.max(0, Math.round((now - readAt) / MINUTE)),
  };
}

/** Whether a newer reading shows that the week of an older one has ended. */
function isWeekOver(before: UsageReading, after: UsageReading) {
  const reset = resetOf(before);
  if (reset === null) return false;
  const hasPassed = reset <= after.readAt;
  const next = resetOf(after);
  if (next === null) return hasPassed;
  // An unused window can be measured from now, so its reset moves every hour and no week ends.
  return next - reset > HOUR && (hasPassed || before.window.usedPercent > 0);
}

/** Adds an hour's readings to the weeks followed so far, and lists the weeks they show to be over. */
export function followWeeks(
  weeks: ReadonlyMap<string, UsageWeek>,
  readings: ReadonlyArray<UsageReading>,
) {
  const next = new Map(weeks);
  const closed: Array<UsageWeek & { readonly closedAt: number }> = [];
  for (const reading of readings) {
    if (reading.window.kind !== "weekly") continue;
    const week = weeks.get(reading.key);
    if (week && reading.readAt <= week.reading.readAt) continue;
    const isOver = week !== undefined && isWeekOver(week.reading, reading);
    if (isOver) {
      closed.push({
        ...week,
        closedAt: Math.min(resetOf(week.reading) ?? reading.readAt, reading.readAt),
      });
    }
    const soFar = week && !isOver ? week : { hoursObserved: 0, hoursFull: 0 };
    next.set(reading.key, {
      reading,
      hoursObserved: soFar.hoursObserved + 1,
      hoursFull: soFar.hoursFull + (reading.window.usedPercent >= 100 ? 1 : 0),
    });
  }
  return { weeks: next, closed };
}
