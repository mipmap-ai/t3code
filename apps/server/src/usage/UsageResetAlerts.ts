import type { UsageLimitSourceSnapshot } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  emptyResetState,
  noteRedemption,
  observeResets,
  ResetState,
  type UsageResetAlert,
  watchedDrivers,
} from "./usageResetDetection.ts";

/**
 * Ultra: watches hub readings for limits that refill before their schedule. UsageLimitSources
 * reports every refresh here; the push relay and clients learn of each alert once.
 */
export class UsageResetAlerts extends Context.Reference<{
  /** Whether some watched provider has a hub to read, so the host polls without a client. */
  readonly watching: Effect.Effect<boolean>;
  readonly observe: (
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) => Effect.Effect<ReadonlyArray<UsageLimitSourceSnapshot>>;
  readonly redeemed: (
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
    sourceId: string,
    accountId: string,
  ) => Effect.Effect<void>;
  readonly alerts: Stream.Stream<UsageResetAlert>;
}>("t3/usage/UsageResetAlerts", {
  defaultValue: () => ({
    watching: Effect.succeed(false),
    observe: Effect.succeed,
    redeemed: () => Effect.void,
    alerts: Stream.empty,
  }),
}) {}

const storageKey = "ultra-usage-reset-state";
const decodeState = Schema.decodeEffect(Schema.fromJsonString(ResetState));
const encodeState = Schema.encodeEffect(Schema.fromJsonString(ResetState));

const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const store = yield* ServerSecretStore;
  const lock = yield* Semaphore.make(1);
  const loaded = yield* store.get(storageKey).pipe(
    Effect.flatMap((bytes) =>
      Option.isNone(bytes)
        ? Effect.succeed(emptyResetState)
        : decodeState(new TextDecoder().decode(bytes.value)),
    ),
    Effect.orElseSucceed(() => emptyResetState),
  );
  const state = yield* Ref.make(loaded);
  const saved = yield* Ref.make(yield* encodeState(loaded).pipe(Effect.orElseSucceed(() => "")));
  const pubsub = yield* Effect.acquireRelease(PubSub.unbounded<UsageResetAlert>(), PubSub.shutdown);
  const watched = settings.getSettings.pipe(
    Effect.map((current) => watchedDrivers(current.usageResetAlerts)),
    Effect.orElseSucceed((): ReadonlySet<string> => new Set()),
  );
  const save = Effect.fn("UsageResetAlerts.save")(
    function* (next: ResetState) {
      yield* Ref.set(state, next);
      const encoded = yield* encodeState(next);
      if (encoded === (yield* Ref.get(saved))) return;
      yield* store.set(storageKey, new TextEncoder().encode(encoded));
      yield* Ref.set(saved, encoded);
    },
    Effect.catch(() => Effect.logWarning("Could not save usage reset alert state")),
  );

  const observe = Effect.fn("UsageResetAlerts.observe")(function* (
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const result = observeResets(yield* Ref.get(state), sources, yield* watched, now);
    yield* save(result.state);
    for (const alert of result.alerts) {
      yield* Effect.logInfo("Usage limit reset before its schedule", {
        provider: alert.provider,
        window: alert.reset.windowLabel,
      });
      yield* PubSub.publish(pubsub, alert);
    }
    return result.sources;
  }, lock.withPermits(1));

  const redeemed = Effect.fn("UsageResetAlerts.redeemed")(function* (
    sources: ReadonlyArray<UsageLimitSourceSnapshot>,
    sourceId: string,
    accountId: string,
  ) {
    yield* save(
      noteRedemption(
        yield* Ref.get(state),
        sources,
        sourceId,
        accountId,
        yield* Clock.currentTimeMillis,
      ),
    );
  }, lock.withPermits(1));

  return {
    watching: settings.getSettings.pipe(
      Effect.map(
        (current) =>
          watchedDrivers(current.usageResetAlerts).size > 0 &&
          Object.values(current.usageLimitSources).some(
            (source) => source.enabled && source.kind === "cliproxy",
          ),
      ),
      Effect.orElseSucceed(() => false),
    ),
    observe,
    redeemed,
    alerts: Stream.fromPubSub(pubsub),
  };
});

export const layer = Layer.effect(UsageResetAlerts, make);
