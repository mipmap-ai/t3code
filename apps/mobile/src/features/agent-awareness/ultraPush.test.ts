import { describe, expect, it, vi } from "vite-plus/test";
import {
  initialUltraPushPreferences,
  isUltraPushPreferences,
  serializePushUpdates,
  syncUltraPush,
  ultraPushBaseUrl,
} from "./ultraPush";
import { routeAgentNotificationResponseOnce } from "./notificationPayload";

describe("direct Ultra notifications", () => {
  const target = { base: "https://mini.test", bearer: "fixture-session" };
  const preferences = { ...initialUltraPushPreferences, enabled: true, question: false };
  it("requires explicit consent and valid preferences", () => {
    expect(initialUltraPushPreferences.enabled).toBe(false);
    expect(isUltraPushPreferences(preferences)).toBe(true);
    expect(isUltraPushPreferences({ ...preferences, enabled: "false" })).toBe(false);
    expect(isUltraPushPreferences({ enabled: true })).toBe(false);
    expect(isUltraPushPreferences(null)).toBe(false);
  });
  it("allows HTTPS and encrypted tailnet routes only", () => {
    expect(ultraPushBaseUrl("https://mini.test/prefix/")).toBe("https://mini.test/prefix");
    expect(ultraPushBaseUrl("http://100.114.101.54:3773/")).toBe("http://100.114.101.54:3773");
    for (const url of [
      "invalid",
      "http://100.63.1.2",
      "http://100.128.1.2",
      "http://100.64.1.2.example.org",
      "http://192.168.1.1",
      "https://user@test",
      "https://test?token=x",
      "file:///tmp",
    ]) {
      expect(ultraPushBaseUrl(url)).toBeNull();
    }
  });
  it.each(["ios", "android"] as const)(
    "sends native %s token with exactly the four toggles",
    async (platform) => {
      const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
      const device = { platform, token: "fixture-device" };
      expect(await syncUltraPush(target, preferences, device, send)).toBe(true);
      expect(send).toHaveBeenCalledWith("https://mini.test/api/ultra/push/register", {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        signal: expect.any(AbortSignal),
        headers: { Authorization: "Bearer fixture-session", "Content-Type": "application/json" },
        body: JSON.stringify({
          ...device,
          preferences: { approval: true, question: false, completion: true, failure: true },
        }),
      });
    },
  );
  it("removes the registration on permission loss or disable without sending the token", async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    await syncUltraPush(target, preferences, null, send);
    await syncUltraPush(
      target,
      initialUltraPushPreferences,
      { platform: "ios", token: "unused" },
      send,
    );
    expect(send.mock.calls.map(([url, init]) => [url, init?.body])).toEqual(
      Array.from({ length: 2 }, () => ["https://mini.test/api/ultra/push/unregister", "{}"]),
    );
  });
  it("never reports unsupported or unreachable endpoints as ready", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error("offline"));
    expect(await syncUltraPush(target, preferences, null, send)).toBe(false);
    expect(await syncUltraPush(target, preferences, null, send)).toBe(false);
  });
  it("serializes token changes and opt-out while a write is in progress", async () => {
    let enabled = true;
    const writes: boolean[] = [];
    const updates = serializePushUpdates(
      async () => {
        const current = enabled;
        await Promise.resolve();
        writes.push(current);
      },
      () => {
        throw new Error("unexpected failure");
      },
    );
    const first = updates.refresh();
    void updates.refresh();
    enabled = false;
    void updates.refresh();
    await first;
    updates.dispose();
    await updates.refresh();
    expect(writes).toEqual([true, false]);
  });
  it("opens the thread once for repeated deliveries with different transport IDs", () => {
    const navigate = vi.fn();
    const handledResponseIds = new Set<string>();
    for (const identifier of ["first", "retry"]) {
      const data = {
        eventId: "turn-finished",
        environmentId: "mini",
        threadId: "a/b",
        kind: "completed",
      };
      routeAgentNotificationResponseOnce({
        handledResponseIds,
        navigate,
        response: { notification: { request: { identifier, content: { data } } } },
      });
    }
    expect(navigate.mock.calls).toEqual([["/threads/mini/a%2Fb"]]);
  });
});
