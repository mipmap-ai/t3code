import type {
  ModelRoutingRecord,
  ModelRoutingRoute,
  ModelRoutingTurnTokenUsage,
} from "@t3tools/contracts/modelRouting";
import type { UsageModelPriceOverride } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  createOverrideRateTable,
  lookupRate,
  parseRateTable,
  priceUsageWithCacheSavings,
  type RateTable,
} from "../usage/usagePricing.ts";

export interface ModelRoutingPricingTables {
  readonly rates: RateTable;
  readonly overrides: RateTable;
}

export const EMPTY_PRICING_TABLES: ModelRoutingPricingTables = {
  rates: new Map(),
  overrides: new Map(),
};

/** Reference turn profile used only when a legacy eval record lacks measured token counts. */
const REFERENCE_TURN_TOTALS = {
  inputTokens: 10_000,
  uncachedInputTokens: 10_000,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 2_000,
  reasoningTokens: 0,
  totalTokens: 12_000,
} as const;

export const loadModelRoutingPricingTables = Effect.fn("ModelRoutingPricing.loadTables")(function* (
  stateDir: string,
  priceOverrides?: Readonly<Record<string, UsageModelPriceOverride>>,
): Effect.fn.Return<ModelRoutingPricingTables, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ratesPath = path.join(stateDir, "usage-model-rates.json");
  const rates = yield* fs.readFileString(ratesPath).pipe(
    Effect.map((raw) => {
      try {
        const parsed = JSON.parse(raw) as { readonly document?: unknown };
        return parseRateTable(parsed.document ?? parsed);
      } catch {
        return new Map() as RateTable;
      }
    }),
    Effect.orElseSucceed(() => new Map() as RateTable),
  );
  const overrides =
    priceOverrides !== undefined
      ? createOverrideRateTable(priceOverrides)
      : (new Map() as RateTable);
  return { rates, overrides };
});

function toTotals(usage: ModelRoutingTurnTokenUsage) {
  const uncachedInputTokens = Math.max(0, usage.inputTokens - usage.cachedInputTokens);
  return {
    inputTokens: usage.inputTokens,
    uncachedInputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    outputTokens: usage.outputTokens,
    reasoningTokens: 0,
    totalTokens: usage.inputTokens + usage.outputTokens,
  };
}

function priceEvalTurnUsage(
  tables: ModelRoutingPricingTables,
  model: string,
  canonicalModel: string,
  usage: ModelRoutingTurnTokenUsage,
): number | null {
  const rateModel =
    tables.overrides.has(model.trim()) || lookupRate(tables.rates, model) !== null
      ? model
      : canonicalModel;
  const priced = priceUsageWithCacheSavings(
    tables.rates,
    {
      model: rateModel,
      totals: toTotals(usage),
      reportedCostUsd: usage.reportedCostUsd,
      speed: "standard",
    },
    tables.overrides,
  );
  if (priced.costSource === "unpriced") return null;
  return Number.isFinite(priced.costUsd) ? priced.costUsd : null;
}

export interface EvalUsageSummary {
  readonly meanInputTokens?: number;
  readonly meanOutputTokens?: number;
  readonly meanCachedInputTokens?: number;
  readonly meanCostUsd?: number;
}

export function summarizeEvalTurnUsages(
  tables: ModelRoutingPricingTables,
  model: string,
  canonicalModel: string,
  usages: ReadonlyArray<ModelRoutingTurnTokenUsage>,
): EvalUsageSummary {
  if (usages.length === 0) return {};
  let sumInput = 0;
  let sumOutput = 0;
  let sumCached = 0;
  let sumCost = 0;
  let pricedCount = 0;
  for (const usage of usages) {
    sumInput += usage.inputTokens;
    sumOutput += usage.outputTokens;
    sumCached += usage.cachedInputTokens;
    const cost = priceEvalTurnUsage(tables, model, canonicalModel, usage);
    if (cost !== null) {
      sumCost += cost;
      pricedCount += 1;
    }
  }
  const n = usages.length;
  return {
    meanInputTokens: Math.round(sumInput / n),
    meanOutputTokens: Math.round(sumOutput / n),
    meanCachedInputTokens: Math.round(sumCached / n),
    ...(pricedCount > 0 ? { meanCostUsd: Number((sumCost / pricedCount).toFixed(6)) } : {}),
  };
}

export function estimateRouteEvalCostUsd(
  tables: ModelRoutingPricingTables,
  route: Pick<ModelRoutingRoute, "model" | "canonicalModel">,
  record: Pick<
    ModelRoutingRecord,
    "meanCostUsd" | "meanInputTokens" | "meanOutputTokens" | "meanCachedInputTokens"
  >,
): number | null {
  if (
    record.meanInputTokens !== undefined &&
    record.meanOutputTokens !== undefined &&
    Number.isFinite(record.meanInputTokens) &&
    Number.isFinite(record.meanOutputTokens)
  ) {
    const priced = priceEvalTurnUsage(tables, route.model, route.canonicalModel, {
      inputTokens: Math.max(0, Math.round(record.meanInputTokens)),
      outputTokens: Math.max(0, Math.round(record.meanOutputTokens)),
      cachedInputTokens: Math.max(0, Math.round(record.meanCachedInputTokens ?? 0)),
      cacheCreationTokens: 0,
      reportedCostUsd: null,
    });
    if (priced !== null) return Number(priced.toFixed(6));
  }
  if (record.meanCostUsd !== undefined && Number.isFinite(record.meanCostUsd)) {
    return Number(record.meanCostUsd.toFixed(6));
  }
  const rateModel =
    tables.overrides.has(route.model.trim()) || lookupRate(tables.rates, route.model) !== null
      ? route.model
      : route.canonicalModel;
  const fallback = priceUsageWithCacheSavings(
    tables.rates,
    {
      model: rateModel,
      totals: REFERENCE_TURN_TOTALS,
      reportedCostUsd: null,
      speed: "standard",
    },
    tables.overrides,
  );
  if (fallback.costSource === "unpriced") return null;
  return Number.isFinite(fallback.costUsd) ? Number(fallback.costUsd.toFixed(6)) : null;
}
