import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as UsageResetAlerts from "./UsageResetAlerts.ts";

const hour = 60 * 60_000;
const friday = Date.parse("2026-12-18T09:00:00.000Z");
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

function hub(used: number, resetsAt: number, unavailable = false): UsageLimitSourceSnapshot {
  const account: UsageLimitSourceAccount = {
    id: "codex-auth.json",
    driver: ProviderDriverKind.make("codex"),
    email: "dev@example.com",
    usageLimits: {
      checkedAt: iso(0),
      windows: unavailable
        ? []
        : [
            {
              id: "weekly",
              kind: "weekly",
              label: "Weekly",
              usedPercent: used,
              resetsAt: iso(resetsAt),
            },
          ],
      ...(unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  };
  return {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy",
    label: "hub",
    endpoint: "https://hub.example",
    checkedAt: iso(0),
    accounts: [account],
  };
}

const memoryStore = Layer.sync(ServerSecretStore, () => {
  const values = new Map<string, Uint8Array>();
  return {
    get: (name: string) => Effect.sync(() => Option.fromNullishOr(values.get(name))),
    set: (name: string, value: Uint8Array) => Effect.sync(() => void values.set(name, value)),
    create: (name: string, value: Uint8Array) => Effect.sync(() => void values.set(name, value)),
    getOrCreateRandom: () => Effect.succeed(new Uint8Array()),
    remove: (name: string) => Effect.sync(() => void values.delete(name)),
  };
});

const layer = UsageResetAlerts.layer.pipe(
  Layer.provide([
    memoryStore,
    ServerSettingsService.layerTest({ usageResetAlerts: { codex: true } }),
  ]),
);

describe("UsageResetAlerts", () => {
  it.effect("holds alerts raised before the push relay subscribes", () =>
    Effect.gen(function* () {
      const service = yield* UsageResetAlerts.UsageResetAlerts;
      yield* TestClock.setTime(friday - 3 * 24 * hour);
      yield* service.observe([hub(98, friday)], [hub(98, friday)]);
      yield* TestClock.adjust(hour);
      const refilled = [hub(0, friday + 7 * 24 * hour)];
      const published = yield* service.observe(refilled, refilled);
      expect(published[0]?.accounts[0]?.earlyResets).toHaveLength(1);
      const [alert] = yield* service.alerts.pipe(Stream.take(1), Stream.runCollect);
      expect(alert?.reset.previousUsedPercent).toBe(98);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("ignores a reading lent across a failed read", () =>
    Effect.gen(function* () {
      const service = yield* UsageResetAlerts.UsageResetAlerts;
      yield* TestClock.setTime(friday - 3 * 24 * hour);
      const lent = hub(0, friday);
      yield* service.observe([lent], [lent]);
      yield* TestClock.adjust(hour);
      yield* service.observe([hub(98, friday)], [hub(98, friday)]);
      yield* TestClock.adjust(hour);
      // The hub failed; clients keep seeing the 0% reading lent from before the spend.
      const published = yield* service.observe([hub(0, friday, true)], [lent]);
      expect(published[0]?.accounts[0]).not.toHaveProperty("earlyResets");
      yield* TestClock.adjust(hour);
      const refilled = [hub(0, friday + 7 * 24 * hour)];
      yield* service.observe(refilled, refilled);
      const alerts = yield* service.alerts.pipe(Stream.take(1), Stream.runCollect);
      expect(alerts).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
  );
});
