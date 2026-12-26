import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { readAccounts } from "./UsageLimitRefill.ts";

const claude = ProviderDriverKind.make("claudeAgent");
const failedAt = Date.parse("2026-12-23T10:00:00.000Z");
const now = failedAt + 60 * 60_000;
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const limits = (usedPercent: number, checkedAt = now) => ({
  checkedAt: iso(checkedAt),
  windows: [
    {
      id: "five_hour",
      kind: "session" as const,
      label: "5 hour",
      usedPercent,
      resetsAt: iso(now + 24 * 60 * 60_000),
    },
  ],
});

const provider = (endpoint?: string, usage = limits(0)): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: claude,
    auth: { status: "authenticated", ...(endpoint ? { endpoint } : {}) },
    models: [],
    usageLimits: usage,
  }) as unknown as ServerProvider;

const hub = (
  ...accounts: ReadonlyArray<ReturnType<typeof limits> & { readonly unavailable?: unknown }>
): UsageLimitSourceSnapshot =>
  ({
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy",
    label: "hub",
    origin: "https://hub.example",
    checkedAt: iso(now),
    accounts: accounts.map((usageLimits, index) => ({
      id: `account-${index}`,
      driver: claude,
      usageLimits,
    })),
  }) as unknown as UsageLimitSourceSnapshot;

it.each([
  [
    "spent and refilled accounts",
    [limits(100), limits(3)],
    ["hub:account-0 spent", "hub:account-1 open"],
  ],
  ["an account that only dipped below its cap", [limits(97)], []],
  ["a reading from before the failure", [limits(3, failedAt - 1)], []],
  [
    "an account that could not be read",
    [limits(100), { ...limits(0), unavailable: {} }],
    ["hub:account-0 spent"],
  ],
] as const)("reads %s behind a hub", (_name, accounts, expected) => {
  const readings = readAccounts(
    provider("https://hub.example"),
    [hub(...accounts)],
    "claude-opus-5-6",
    failedAt,
    now,
  );
  expect(readings.map(({ account, state }) => `${account} ${state}`)).toEqual(expected);
});

it("reads the instance's own login without a hub, and never one its endpoint bypasses", () => {
  const read = (selected: ServerProvider, sources: ReadonlyArray<UsageLimitSourceSnapshot> = []) =>
    readAccounts(selected, sources, null, failedAt, now).map(({ state }) => state);
  expect(read(provider(undefined, limits(100)))).toEqual(["spent"]);
  expect(read(provider(undefined, limits(3)))).toEqual(["open"]);
  expect(read(provider("https://other.example"), [hub()])).toEqual([]);
});
