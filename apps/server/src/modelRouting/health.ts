import { ForwardCompatibleArray } from "@t3tools/contracts/baseSchemas";
import {
  MODEL_ROUTING_DEGRADED_BELOW_PERCENT,
  MODEL_ROUTING_EXHAUSTED_BELOW_PERCENT,
  MODEL_ROUTING_HEALTH_TTL_MS,
  ModelRoutingHealthErrorClass,
  ModelRoutingQuotaWindow,
  StrictIsoDateTime,
  type ModelRoutingEffectiveHealth,
  type ModelRoutingHealthReport,
  type ModelRoutingRouteId,
} from "@t3tools/contracts/modelRouting";
import type { ModelQuota } from "@t3tools/shared/usageLimits";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CanonicalCatalog } from "./canonicalCatalog.ts";

export const ROUTE_HEALTH_FILE_NAME = "route-health.json";

/** The server reads accounts every 5 minutes by default, so a reading outlives two missed ones. */
const SERVER_QUOTA_TTL_MS = 15 * 60_000;

/** A trip reported without an end still ends, so an outage nobody clears does not block a route for good. */
const OPEN_ENDED_TRIP_TTL_MS = 6 * 3_600_000;

export type StoredHealth =
  | {
      readonly state: "measured";
      readonly window5h: ModelRoutingQuotaWindow;
      readonly windowWeekly: ModelRoutingQuotaWindow;
      readonly measuredAt: number;
      readonly ttlMs: number;
    }
  | (Extract<ModelRoutingHealthReport, { state: "tripped" }> & { readonly reportedAt: number })
  | { readonly state: "unknown" };

export interface HealthKey {
  readonly environmentId: string;
  readonly providerInstanceId: string;
  readonly canonicalModel: string;
  readonly accountPoolId: string;
}

function healthKeyString(key: HealthKey): string {
  return [key.environmentId, key.providerInstanceId, key.canonicalModel, key.accountPoolId].join(
    "\0",
  );
}

/** Health is keyed by canonical model, so dated snapshots and aliases share one entry. */
function canonicalizeHealthModel(
  catalog: CanonicalCatalog,
  driverKind: string,
  model: string,
): string {
  const provider = catalog.resolveProviderModel(driverKind, model);
  if (provider.mapped) return provider.canonicalModel;
  const served = catalog.resolveServedModel(model);
  return served.mapped ? served.canonicalModel : model;
}

const UNKNOWN_HEALTH: ModelRoutingEffectiveHealth = {
  tier: "unknown",
  usable: true,
  headroomPercent: null,
  recoversAt: null,
  quotaRecovery: false,
};

function parseTime(value: string | null): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function exhaustionHold(
  stored: Extract<StoredHealth, { state: "measured" }>,
  now: number,
): { readonly held: boolean; readonly recoversAt: string | null } {
  const exhausted = [stored.window5h, stored.windowWeekly].filter(
    (window) => window.remainingPercent < MODEL_ROUTING_EXHAUSTED_BELOW_PERCENT,
  );
  if (exhausted.length === 0) return { held: false, recoversAt: null };
  let latest: number | null = null;
  let latestIso: string | null = null;
  for (const window of exhausted) {
    const resetsAt = parseTime(window.resetsAt);
    // A window with no reset time holds until a fresh measurement recovers it.
    if (resetsAt === null) return { held: true, recoversAt: null };
    if (latest === null || resetsAt > latest) {
      latest = resetsAt;
      latestIso = window.resetsAt;
    }
  }
  return latest !== null && latest > now
    ? { held: true, recoversAt: latestIso }
    : { held: false, recoversAt: null };
}

/**
 * Exhaustion (< 2%) holds past the 60s TTL until its window resets or a fresh report recovers it;
 * any other stale measurement decays to `unknown`.
 */
export function effectiveHealth(
  stored: StoredHealth | undefined,
  now: number,
  catalog: CanonicalCatalog,
): ModelRoutingEffectiveHealth {
  if (stored === undefined || stored.state === "unknown") return UNKNOWN_HEALTH;
  if (stored.state === "tripped") {
    // Ends once the catalog maps the served model, so it needs that model's name.
    const unmapped =
      stored.errorClass === "served_model_uncataloged" ? stored.uncatalogedRawModelId : undefined;
    if (unmapped !== undefined && catalog.resolveServedModel(unmapped).mapped) {
      return UNKNOWN_HEALTH;
    }
    const until = parseTime(stored.until) ?? stored.reportedAt + OPEN_ENDED_TRIP_TTL_MS;
    if (unmapped === undefined && until <= now) {
      return UNKNOWN_HEALTH;
    }
    return {
      tier: "tripped",
      usable: false,
      headroomPercent: null,
      recoversAt: unmapped === undefined ? stored.until : null,
      quotaRecovery: stored.errorClass === "quota_exhausted" && stored.until !== null,
      reason: stored.reason,
    };
  }
  const hold = exhaustionHold(stored, now);
  const headroom = Math.min(stored.window5h.remainingPercent, stored.windowWeekly.remainingPercent);
  if (hold.held) {
    return {
      tier: "exhausted",
      usable: false,
      headroomPercent: headroom,
      recoversAt: hold.recoversAt,
      quotaRecovery: hold.recoversAt !== null,
    };
  }
  if (now - stored.measuredAt > stored.ttlMs) return UNKNOWN_HEALTH;
  if (headroom < MODEL_ROUTING_EXHAUSTED_BELOW_PERCENT) {
    // The exhausted window has reset, but no fresh measurement has arrived yet.
    return UNKNOWN_HEALTH;
  }
  return {
    tier: headroom < MODEL_ROUTING_DEGRADED_BELOW_PERCENT ? "degraded" : "healthy",
    usable: true,
    headroomPercent: headroom,
    recoversAt: null,
    quotaRecovery: false,
  };
}

/** Health from the server's own reading of the account behind a route. */
export function quotaHealth(
  { remainingPercent, resetsAt, checkedAt }: ModelQuota,
  now: number,
  catalog: CanonicalCatalog,
): ModelRoutingEffectiveHealth {
  const measuredAt = Date.parse(checkedAt);
  // With no reset to wait for, an old reading cannot say that the account is still used up.
  if (resetsAt === null && now - measuredAt > SERVER_QUOTA_TTL_MS) return UNKNOWN_HEALTH;
  return effectiveHealth(
    {
      state: "measured",
      window5h: { remainingPercent, resetsAt },
      windowWeekly: { remainingPercent: 100, resetsAt: null },
      measuredAt,
      ttlMs: SERVER_QUOTA_TTL_MS,
    },
    now,
    catalog,
  );
}

/** Ranks usable health for the solver: healthy (>= 30%) > unknown > degraded (< 30%). */
export function headroomRank(health: ModelRoutingEffectiveHealth): number {
  switch (health.tier) {
    case "healthy":
      return 100 + (health.headroomPercent ?? 0);
    case "unknown":
      return 50;
    case "degraded":
      return health.headroomPercent ?? 0;
    default:
      return -1;
  }
}

/**
 * What a restart must not forget; an entry that cannot be read is dropped alone. A trip's `reason`
 * is an agent's own words, so it is never written down.
 */
const SavedHolds = ForwardCompatibleArray(
  Schema.Struct({
    key: Schema.String,
    health: Schema.Union([
      Schema.Struct({
        state: Schema.Literal("tripped"),
        errorClass: ModelRoutingHealthErrorClass,
        until: Schema.NullOr(StrictIsoDateTime),
        uncatalogedRawModelId: Schema.optionalKey(Schema.String),
        reportedAt: Schema.Finite,
      }),
      Schema.Struct({
        state: Schema.Literal("measured"),
        window5h: ModelRoutingQuotaWindow,
        windowWeekly: ModelRoutingQuotaWindow,
        measuredAt: Schema.Finite,
        ttlMs: Schema.Finite,
      }),
    ]),
  }),
);
export type SavedHolds = typeof SavedHolds.Type;

const decodeHolds = Schema.decodeUnknownOption(Schema.fromJsonString(SavedHolds));
export const encodeHolds = Schema.encodeSync(Schema.fromJsonString(SavedHolds));

/** A missing or invalid file holds nothing: an unknown route is usable. */
export const loadHolds = Effect.fn("modelRouting.loadHolds")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(filePath).pipe(Effect.option);
  return Option.getOrElse(Option.flatMap(text, decodeHolds), (): SavedHolds => []);
});

export interface RouteHealthStore {
  readonly report: (
    route: ModelRoutingRouteId & { readonly driverKind: string },
    report: ModelRoutingHealthReport,
    now: number,
  ) => { readonly key: string; readonly canonicalModel: string };
  readonly get: (key: HealthKey) => StoredHealth | undefined;
  readonly effective: (key: HealthKey, now: number) => ModelRoutingEffectiveHealth;
  /** Forgets a trip or exhaustion in force. */
  readonly clearHold: (key: HealthKey, now: number) => boolean;
  /** Trips and exhaustion in force. Exhaustion with no known reset is left out: it could be over already. */
  readonly holds: (now: number) => SavedHolds;
  readonly restore: (holds: SavedHolds) => void;
  readonly setCatalog: (catalog: CanonicalCatalog) => void;
}

export function makeRouteHealthStore(initialCatalog: CanonicalCatalog): RouteHealthStore {
  const entries = new Map<string, StoredHealth>();
  let catalog = initialCatalog;
  return {
    setCatalog: (next) => {
      catalog = next;
    },
    report: (route, report, now) => {
      const canonicalModel = canonicalizeHealthModel(catalog, route.driverKind, route.model);
      const key = healthKeyString({
        environmentId: route.environmentId,
        providerInstanceId: route.providerInstanceId,
        canonicalModel,
        accountPoolId: route.accountPoolId,
      });
      const previous = entries.get(key);
      if (report.state === "unknown" && previous !== undefined) {
        const current = effectiveHealth(previous, now, catalog);
        if (current.tier === "exhausted") {
          return { key, canonicalModel };
        }
      }
      const stored: StoredHealth =
        report.state === "measured"
          ? {
              state: "measured",
              window5h: report.window5h,
              windowWeekly: report.windowWeekly,
              measuredAt: now,
              ttlMs: MODEL_ROUTING_HEALTH_TTL_MS,
            }
          : report.state === "tripped"
            ? {
                ...report,
                until: report.errorClass === "served_model_uncataloged" ? null : report.until,
                reportedAt: now,
              }
            : { state: "unknown" };
      entries.set(key, stored);
      return { key, canonicalModel };
    },
    get: (key) => entries.get(healthKeyString(key)),
    effective: (key, now) => effectiveHealth(entries.get(healthKeyString(key)), now, catalog),
    clearHold: (key, now) => {
      const k = healthKeyString(key);
      return !effectiveHealth(entries.get(k), now, catalog).usable && entries.delete(k);
    },
    holds: (now) =>
      [...entries].flatMap(([key, stored]): SavedHolds => {
        const current = effectiveHealth(stored, now, catalog);
        if (current.usable || stored.state === "unknown") return [];
        if (stored.state === "measured") {
          return current.recoversAt === null ? [] : [{ key, health: stored }];
        }
        const { reason: _, ...health } = stored;
        return [{ key, health }];
      }),
    restore: (holds) => {
      for (const { key, health } of holds) {
        entries.set(
          key,
          health.state === "measured"
            ? health
            : {
                ...health,
                reason: `${health.errorClass}, reported before the server restarted`,
              },
        );
      }
    },
  };
}
