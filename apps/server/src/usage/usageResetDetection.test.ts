import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  annotateResets,
  emptyResetState,
  noteRedemption,
  observeResets,
  type ResetState,
  watchedDrivers,
} from "./usageResetDetection.ts";

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const hour = 60 * 60_000;
const friday = Date.parse("2026-12-18T09:00:00.000Z");
const tuesday = Date.parse("2026-12-15T12:00:00.000Z");
const nextFriday = friday + 7 * 24 * hour;
const watched = watchedDrivers({ codex: true, claudeAgent: false });

function account(
  used: number,
  overrides: Partial<UsageLimitSourceAccount> & { resetsAt?: number; credits?: number } = {},
): UsageLimitSourceAccount {
  const { resetsAt = friday, credits, ...rest } = overrides;
  return {
    id: "codex-auth.json",
    driver: ProviderDriverKind.make("codex"),
    email: "dev@example.com",
    usageLimits: {
      checkedAt: iso(tuesday),
      windows: [
        {
          id: "weekly",
          kind: "weekly",
          label: "Weekly",
          usedPercent: used,
          resetsAt: iso(resetsAt),
        },
      ],
      ...(credits === undefined ? {} : { resetCredits: { availableCount: credits } }),
    },
    ...rest,
  };
}

function hub(
  accounts: ReadonlyArray<UsageLimitSourceAccount>,
  id = "hub",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(id),
    kind: "cliproxy",
    label: id,
    endpoint: `https://${id}.example`,
    checkedAt: iso(tuesday),
    accounts,
  };
}

function run(
  readings: ReadonlyArray<ReadonlyArray<UsageLimitSourceSnapshot>>,
  start: ResetState = emptyResetState,
  step = 15 * 60_000,
) {
  let state = start;
  const alerts = [];
  let sources: ReadonlyArray<UsageLimitSourceSnapshot> = [];
  for (const [index, reading] of readings.entries()) {
    const result = observeResets(state, reading, watched, tuesday + index * step);
    state = result.state;
    alerts.push(...result.alerts);
    sources = annotateResets(reading, state, watched);
  }
  return { state, alerts, sources };
}

describe("usage reset detection", () => {
  it("announces a spent weekly limit that refills days before Friday, once", () => {
    const { alerts, sources, state } = run([
      [hub([account(98.3)])],
      [hub([account(0, { resetsAt: nextFriday })])],
      [hub([account(0.4, { resetsAt: nextFriday })])],
    ]);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      provider: "Codex",
      account: "dev@example.com",
      reset: { windowLabel: "Weekly", previousUsedPercent: 98.3 },
    });
    expect(alerts[0]?.reset.scheduledResetAt).toBe(iso(friday));
    expect(sources[0]?.accounts[0]?.earlyResets).toEqual([alerts[0]?.reset]);
    expect(JSON.stringify(state)).not.toContain("dev@example.com");
  });

  it("stays quiet for first readings, scheduled resets and partly used limits", () => {
    expect(run([[hub([account(0, { resetsAt: nextFriday })])]]).alerts).toEqual([]);
    const scheduled = observeResets(
      run([[hub([account(98)])]]).state,
      [hub([account(0, { resetsAt: nextFriday })])],
      watched,
      friday - 10 * 60_000,
    );
    expect(scheduled.alerts).toEqual([]);
    expect(run([[hub([account(30)])], [hub([account(0)])]]).alerts).toEqual([]);
    expect(run([[hub([account(98)])], [hub([account(40)])]]).alerts).toEqual([]);
    const unscheduled = account(98);
    const noSchedule = {
      ...unscheduled,
      usageLimits: {
        ...unscheduled.usageLimits,
        windows: unscheduled.usageLimits.windows.map(({ resetsAt: _drop, ...window }) => window),
      },
    };
    expect(run([[hub([noSchedule])], [hub([account(0)])]]).alerts).toEqual([]);
  });

  it("keeps the last good reading across failed reads", () => {
    const failed = account(0, {
      usageLimits: {
        checkedAt: iso(tuesday),
        windows: [],
        unavailable: { reason: "probeFailed" },
      },
    });
    const { alerts } = run([
      [hub([account(98)])],
      [hub([failed])],
      [{ ...hub([]), error: "Hub offline" }],
      [hub([account(0, { resetsAt: nextFriday })])],
    ]);
    expect(alerts).toHaveLength(1);
  });

  it("treats a different login in the same auth file as a new account", () => {
    const { alerts } = run([
      [hub([account(98)])],
      [hub([account(0, { email: "other@example.com", resetsAt: nextFriday })])],
    ]);
    expect(alerts).toEqual([]);
  });

  it("counts one login listed by two hubs once and prefers its newest reading", () => {
    const stale = account(98, {
      usageLimits: {
        ...account(98).usageLimits,
        checkedAt: iso(tuesday - hour),
      },
    });
    const { alerts, sources } = run([
      [hub([account(98)], "a"), hub([account(98)], "b")],
      [hub([account(0, { resetsAt: nextFriday })], "a"), hub([stale], "b")],
      [hub([stale], "a"), hub([account(0, { resetsAt: nextFriday })], "b")],
    ]);
    expect(alerts).toHaveLength(1);
    expect(sources.map((source) => source.accounts[0]?.earlyResets?.length)).toEqual([1, 1]);
  });

  it("expects refills after a reset credit is redeemed here or elsewhere", () => {
    const sources = [hub([account(98)])];
    const before = run([sources]).state;
    const here = observeResets(
      noteRedemption(before, sources, "hub", "codex-auth.json", tuesday),
      [hub([account(0, { resetsAt: nextFriday })])],
      watched,
      tuesday + hour,
    );
    expect(here.alerts).toEqual([]);
    const elsewhere = run([
      [hub([account(98, { credits: 2 })])],
      [hub([account(0, { resetsAt: nextFriday, credits: 1 })])],
    ]);
    expect(elsewhere.alerts).toEqual([]);
    const later = observeResets(
      noteRedemption(before, sources, "hub", "codex-auth.json", tuesday),
      [hub([account(0, { resetsAt: nextFriday })])],
      watched,
      tuesday + 3 * hour,
    );
    expect(later.alerts).toHaveLength(1);
  });

  it("ignores providers nobody watches and forgets them when unwatched", () => {
    const claude = account(98, { driver: ProviderDriverKind.make("claudeAgent"), id: "claude" });
    const refilled = { ...claude, usageLimits: account(0, { resetsAt: nextFriday }).usageLimits };
    expect(run([[hub([claude])], [hub([refilled])]]).alerts).toEqual([]);
    const { state } = run([[hub([account(98)])], [hub([account(0, { resetsAt: nextFriday })])]]);
    const off = observeResets(state, [hub([account(0)])], new Set(), tuesday + hour);
    expect(off.state).toEqual(emptyResetState);
    expect(
      annotateResets([hub([account(0)])], off.state, new Set())[0]?.accounts[0],
    ).not.toHaveProperty("earlyResets");
  });

  it("compares only fresh reads, so a reading lent across an outage cannot read as a refill", () => {
    const failed = account(0, {
      usageLimits: { checkedAt: iso(tuesday), windows: [], unavailable: { reason: "probeFailed" } },
    });
    // Hub b failed since Monday and shows its lent 0% reading; observe sees only its failed read.
    const { alerts, state } = run([
      [hub([account(0)], "a"), hub([account(0)], "b")],
      [hub([account(98.3)], "a"), hub([failed], "b")],
      [{ ...hub([], "a"), error: "Hub offline" }, hub([failed], "b")],
    ]);
    expect(alerts).toEqual([]);
    const real = observeResets(
      state,
      [hub([account(0, { resetsAt: nextFriday })], "a")],
      watched,
      tuesday + 4 * hour,
    );
    expect(real.alerts).toHaveLength(1);
  });

  it("gives one refill one id when the provider jitters its reset time", () => {
    const spent = run([[hub([account(98)])]]).state;
    const first = observeResets(
      spent,
      [hub([account(0, { resetsAt: nextFriday })])],
      watched,
      tuesday + hour,
    );
    const otherHost = observeResets(
      run([[hub([account(98, { resetsAt: friday + 1_500 })])]]).state,
      [hub([account(0, { resetsAt: nextFriday })])],
      watched,
      tuesday + hour,
    );
    expect(otherHost.alerts[0]?.reset.id).toBe(first.alerts[0]?.reset.id);
    // The jittered schedule comes back spent and refills again: still the same refill here.
    const again = run(
      [
        [hub([account(98, { resetsAt: friday + 2_000 })])],
        [hub([account(0, { resetsAt: nextFriday })])],
      ],
      first.state,
    );
    expect(again.alerts).toEqual([]);
  });

  it("keeps the credit count when a credit read times out", () => {
    const { alerts } = run([
      [hub([account(98, { credits: 2 })])],
      [hub([account(98)])],
      [hub([account(0, { resetsAt: nextFriday, credits: 1 })])],
    ]);
    expect(alerts).toEqual([]);
  });
});
