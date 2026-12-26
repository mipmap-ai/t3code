import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { exhaustedUsageWindow, hubRoutes, instanceHubs } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

/** One account's state now. An account that is unread, or only just under its cap, is left out. */
export interface AccountReading {
  readonly account: string;
  readonly state: "spent" | "open";
}

/** How often a waiting thread re-reads its accounts when nothing else does. */
export const REFILL_POLL_MS = 5 * 60_000;
/** A window that only dipped below its cap would run out again at once. */
const OPEN_BELOW_PERCENT = 90;

/**
 * Reads the accounts that serve a model for an instance: those its hub routes the model to, or the
 * instance's own login. Only readings taken after `since` count.
 */
export function readAccounts(
  provider: ServerProvider | undefined,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  model: string | null,
  since: number,
  now: number,
): ReadonlyArray<AccountReading> {
  if (!provider) return [];
  const hubs = instanceHubs(provider, sources);
  const routes = hubRoutes(hubs, provider.driver, model);
  const accounts =
    hubs.length > 0
      ? hubs.flatMap((hub) =>
          hub.accounts
            .filter(routes)
            .map((account) => ({ ...account, id: `${hub.id}:${account.id}` })),
        )
      : provider.auth.endpoint === undefined
        ? [{ id: "login", driver: provider.driver, usageLimits: provider.usageLimits }]
        : [];
  return accounts.flatMap(({ id, driver, usageLimits }): ReadonlyArray<AccountReading> => {
    if (!usageLimits || usageLimits.unavailable || usageLimits.windows.length === 0) return [];
    if (!(Date.parse(usageLimits.checkedAt) > since)) return [];
    const exhausted = (windows: typeof usageLimits.windows) =>
      exhaustedUsageWindow(
        { ...provider, driver, usageLimits: { ...usageLimits, windows } },
        now,
        model,
      ) !== undefined;
    if (exhausted(usageLimits.windows)) return [{ account: id, state: "spent" }];
    const nearlySpent = usageLimits.windows.map((window) =>
      (window.usedPercent ?? 0) >= OPEN_BELOW_PERCENT ? { ...window, usedPercent: 100 } : window,
    );
    return exhausted(nearlySpent) ? [] : [{ account: id, state: "open" }];
  });
}

/** Tells the limit recovery sweep which accounts behind a waiting thread have allowance. */
export class UsageLimitRefill extends Context.Reference<{
  readonly read: (input: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string | null;
    readonly since: number;
  }) => Effect.Effect<ReadonlyArray<AccountReading>>;
  /** Emits when a reading may have changed. */
  readonly changes: Stream.Stream<unknown>;
}>("t3/usage/UsageLimitRefill", {
  defaultValue: () => ({ read: () => Effect.succeed([]), changes: Stream.empty }),
}) {}

export const layer = Layer.effect(
  UsageLimitRefill,
  Effect.gen(function* () {
    const sources = yield* UsageLimitSources.UsageLimitSources;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const scope = yield* Effect.scope;
    const refreshedAt = yield* Ref.make(0);
    return {
      read: Effect.fn("UsageLimitRefill.read")(function* ({ instanceId, model, since }) {
        const provider = (yield* providers.getProviders).find(
          (candidate) => candidate.instanceId === instanceId,
        );
        if (!provider) return [];
        const now = yield* Clock.currentTimeMillis;
        const current = yield* sources.current;
        // Hubs are polled only for an open client or reset alerts, and a waiting thread has neither.
        // The refresh runs on its own, and `changes` reports it. Direct logins refresh with a client.
        if (
          instanceHubs(provider, current).some(
            (hub) => now - Date.parse(hub.checkedAt) >= REFILL_POLL_MS,
          ) &&
          now - (yield* Ref.get(refreshedAt)) >= REFILL_POLL_MS
        ) {
          yield* Ref.set(refreshedAt, now);
          yield* sources.refresh.pipe(Effect.forkIn(scope));
        }
        return readAccounts(provider, current, model, since, now);
      }),
      changes: Stream.merge(sources.streamChanges, providers.streamChanges),
    };
  }),
);
