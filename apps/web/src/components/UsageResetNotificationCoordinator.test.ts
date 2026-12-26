import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshot } from "@t3tools/contracts/providerUsageLimits";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "vite-plus/test";

import { usageResetNotices } from "./UsageResetNotificationCoordinator";

const detectedAt = "2026-12-15T12:00:00.000Z";
const reset = {
  id: "reset-1",
  windowId: "weekly",
  windowLabel: "Weekly",
  previousUsedPercent: 98.3,
  scheduledResetAt: "2026-12-18T09:00:00.000Z",
  detectedAt,
};
const account = {
  id: "codex-auth.json",
  driver: ProviderDriverKind.make("codex"),
  email: "dev@example.com",
  usageLimits: { checkedAt: detectedAt, windows: [] },
  earlyResets: [reset],
};
const hub = (id: string): UsageLimitSourceSnapshot => ({
  id: UsageLimitSourceId.make(id),
  kind: "cliproxy",
  label: id,
  checkedAt: detectedAt,
  accounts: [account],
});

describe("usage reset notices", () => {
  it("records each reset once and interrupts only while it is recent", () => {
    const environmentId = EnvironmentId.make("mini");
    const now = Date.parse(detectedAt) + 5 * 60_000;
    const notices = usageResetNotices(environmentId, [hub("a"), hub("b")], new Set(), now);
    expect(notices).toEqual([
      {
        subject: "Codex · Weekly · dev@example.com",
        announce: true,
        item: expect.objectContaining({
          id: "usage-reset:reset-1",
          category: "usage-reset",
          threadId: null,
          createdAt: detectedAt,
        }),
      },
    ]);
    expect(usageResetNotices(environmentId, [hub("a")], new Set(["reset-1"]), now)).toEqual([]);
    expect(
      usageResetNotices(environmentId, [hub("a")], new Set(), now + 2 * 60 * 60_000)[0]?.announce,
    ).toBe(false);
  });
});
