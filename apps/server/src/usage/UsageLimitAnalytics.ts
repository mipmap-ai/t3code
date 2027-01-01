/**
 * Reports how much of each subscription is used, every hour and when a week ends, so that what Auto
 * leaves unused can be followed over time.
 *
 * @module UsageLimitAnalytics
 */
import type { ServerProvider, UsageLimitSourceSnapshots } from "@t3tools/contracts";
import { AUTO_PROVIDER_DRIVERS, autoRouteKeys, canRunAuto } from "@t3tools/shared/autoProvider";
import { isProxied, planUsageWindows } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { ownReadAt } from "../provider/AutoProvider.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import { followWeeks, readingProperties, type UsageReading, type UsageWeek } from "./usageWeeks.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;

/** The plan names providers use, longest first. Any other could name a customer. */
const PLANS = [
  "business premium",
  "pro 100",
  "pro 200",
  "pro 500",
  "pro",
  "max",
  "ultra",
  "plus",
  "team",
  "business",
  "enterprise",
  "edu",
  "free",
  "go",
  "subscription",
];

function planOf(label: string | undefined) {
  const words = ` ${label?.toLowerCase() ?? ""} `;
  return PLANS.find((plan) => words.includes(` ${plan} `))?.replaceAll(" ", "_") ?? "unknown";
}

function readingsOf(
  providers: ReadonlyArray<ServerProvider>,
  sources: UsageLimitSourceSnapshots,
): ReadonlyArray<UsageReading> {
  const keyOf = autoRouteKeys(providers);
  const logins = new Map(
    providers
      .filter((provider) => canRunAuto(provider) && !isProxied(provider))
      .map((provider) => [keyOf(provider), provider]),
  );
  const own = [...logins].map(([key, provider]) => ({
    key,
    driver: provider.driver,
    source: "own" as const,
    plan: provider.auth.label,
    limits: provider.usageLimits,
    readAt: ownReadAt(provider),
  }));
  const hub = sources.flatMap(({ id, accounts }) =>
    accounts
      .filter(({ driver }) => AUTO_PROVIDER_DRIVERS.has(driver))
      .map((account) => ({
        key: `${id}:${account.id}`,
        driver: account.driver,
        source: "hub" as const,
        plan: account.plan,
        limits: account.usageLimits,
        readAt: Date.parse(account.usageLimits.checkedAt) || null,
      })),
  );
  return [...own, ...hub].flatMap(({ key, driver, source, plan, limits, readAt }) =>
    limits === undefined || limits.unavailable || readAt === null
      ? []
      : planUsageWindows(driver, limits.windows)
          .filter(({ kind }) => kind === "weekly" || kind === "session")
          .map((window) => ({
            key: `${key}\n${window.id}`,
            provider: driver,
            source,
            plan: planOf(plan),
            window,
            readAt,
          })),
  );
}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const limitSources = yield* UsageLimitSources.UsageLimitSources;
  const analytics = yield* AnalyticsService.AnalyticsService;
  const sql = yield* SqlClient.SqlClient;
  let weeks: ReadonlyMap<string, UsageWeek> = new Map();
  let autoUsedAt = 0;
  // An event that is not accepted means telemetry is off, and accounts are not read for it again.
  let isRecording = true;

  const wasAutoUsed = Effect.fn("UsageLimitAnalytics.wasAutoUsed")(function* (now: number) {
    if (now - autoUsedAt < WEEK) return true;
    const since = DateTime.formatIso(DateTime.makeUnsafe(now - WEEK));
    const [run] = yield* sql<{ readonly requested_at: string }>`
      SELECT requested_at FROM orchestration_v2_projection_runs
      WHERE requested_at > ${since}
        AND json_extract(payload_json, '$.modelSelection.auto') IS NOT NULL
      ORDER BY requested_at DESC LIMIT 1
    `;
    if (!run) return false;
    autoUsedAt = Date.parse(run.requested_at);
    return true;
  });

  const renew = Effect.fn("UsageLimitAnalytics.renew")(function* (now: number) {
    const isOld = (readAt: number | null) => readAt === null || now - readAt > HOUR;
    const logins = (yield* registry.getProviders).filter(
      (provider) =>
        canRunAuto(provider) &&
        !isProxied(provider) &&
        // Reading Antigravity starts its CLI for up to 30 s.
        provider.driver !== "antigravity" &&
        isOld(ownReadAt(provider)),
    );
    const hubs = yield* limitSources.current;
    yield* Effect.forEach(logins, ({ instanceId }) => registry.refreshUsageLimits(instanceId), {
      concurrency: 2,
      discard: true,
    });
    if (hubs.some(({ checkedAt }) => isOld(Date.parse(checkedAt)))) yield* limitSources.refresh;
  });

  const observe = Effect.gen(function* () {
    if (!(yield* wasAutoUsed(yield* Clock.currentTimeMillis))) return;
    if (isRecording) yield* renew(yield* Clock.currentTimeMillis);
    const now = yield* Clock.currentTimeMillis;
    const readings = readingsOf(yield* registry.getProviders, yield* limitSources.current);
    // With nothing to record, only a new reading can show whether telemetry is on.
    if (readings.length === 0) isRecording = true;
    for (const reading of readings) {
      isRecording = yield* analytics.record(
        "usage_limit.observed",
        readingProperties(reading, now),
      );
    }
    const followed = followWeeks(weeks, readings);
    weeks = followed.weeks;
    for (const { reading, closedAt, hoursObserved, hoursFull } of followed.closed) {
      yield* analytics.record("usage_limit.week_closed", {
        ...readingProperties(reading, closedAt),
        hoursObserved,
        hoursFull,
      });
    }
  }).pipe(Effect.withSpan("UsageLimitAnalytics.observe"), Effect.ignoreCause({ log: true }));

  yield* forkParked(
    observe.pipe(
      Effect.repeat(Schedule.spaced("1 hour")),
      // Providers report their first readings after the server has started.
      Effect.delay("5 minutes"),
    ),
  );
});

export const layer = Layer.effectDiscard(make);
