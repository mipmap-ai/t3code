import type {
  ProviderBilling,
  ServerProvider,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";

import { hubRoutes, instanceHubs, modelQuotas, type ModelRun } from "./usageLimits.ts";

// The sign-in types providers report. Claude also reports the name of its plan.
const SIGN_IN_BILLING: ReadonlyMap<string | undefined, ProviderBilling> = new Map([
  ["chatgpt", "subscription"],
  ["oauth-personal", "subscription"],
  ["oauth-business", "subscription"],
  ["browser", "subscription"],
  ["apiKey", "pay-per-use"],
  ["amazonBedrock", "pay-per-use"],
  ["bedrock", "pay-per-use"],
  ["gcp", "pay-per-use"],
  ["gemini-api-key", "pay-per-use"],
  ["agent-platform", "pay-per-use"],
]);

// A hub holds these only as subscription sign-ins, so leaving their usage unread hides no billing.
const SUBSCRIPTION_ONLY_HUB_PROVIDERS: ReadonlySet<string> = new Set([
  "antigravity",
  "kimi",
  "kimi-ai",
]);

/** How a run on an instance is paid for, or null when what it reports does not tell. */
export function billingOf(
  provider: ServerProvider,
  sources: UsageLimitSourceSnapshots,
  model: string | null | undefined,
): ProviderBilling | null {
  const { type, endpoint } = provider.auth;
  if (endpoint !== undefined || type === "customEndpoint") {
    // Every account a hub lists is a sign-in with a plan. An unread one may be anything.
    const hubs = instanceHubs(provider, sources);
    const readable = hubs.every(
      (hub) =>
        !hub.error &&
        !hub.unreadProviders?.some((name) => !SUBSCRIPTION_ONLY_HUB_PROVIDERS.has(name)),
    );
    const accounts = hubs.flatMap((hub) => hub.accounts);
    return readable && accounts.some(hubRoutes(hubs, provider.driver, model ?? null))
      ? "subscription"
      : null;
  }
  const namesPlan = provider.driver === "claudeAgent" && type !== undefined;
  return SIGN_IN_BILLING.get(type) ?? (namesPlan ? "subscription" : null);
}

/**
 * Whether Auto may move a run billed as `here` to an account billed as `there`. It never starts
 * spending money by itself, and unknown billing may turn out to charge per use.
 */
export function keepsBilling(
  here: ProviderBilling | null | undefined,
  there: ProviderBilling | null | undefined,
): boolean {
  return here ? there === here : there !== "pay-per-use";
}

/**
 * Which runs a subscription with nothing left would refuse. One whose billing is unknown does not
 * count, so that no run moves to an account like it for that reason.
 */
export function areUsedUp(runs: ReadonlyArray<ModelRun>, now: number): ReadonlyArray<boolean> {
  const quotas = modelQuotas(runs, now);
  return runs.map(
    ({ provider, sources, model }, index) =>
      quotas[index]?.remainingPercent === 0 &&
      billingOf(provider, sources, model) === "subscription",
  );
}
