import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  pendingThreadMessageJump,
  finishThreadMessageJump,
} from "@t3tools/client-runtime/thread-message-jump";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NotificationResponse } from "expo-notifications";
import * as Notifications from "expo-notifications";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { consumeAndroidLaunchIntent } from "../../native/androidLaunchIntent";
import { installAgentNotificationNavigation } from "./notificationNavigation";
import { consumeLastAgentNotificationResponse } from "./notificationResponseConsumer";

import {
  extractAgentNotificationDeepLink,
  routeAgentNotificationResponseOnce,
} from "./notificationPayload";

import { handleUltraNotificationAction } from "./ultraNotificationAction";

vi.mock("./ultraNotificationAction", () => ({ handleUltraNotificationAction: vi.fn() }));

const readyQueue = vi.hoisted(() => [] as Array<() => void>);

vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  addNotificationResponseReceivedListener: vi.fn(() => ({ remove: vi.fn() })),
  getLastNotificationResponseAsync: vi.fn(),
  clearLastNotificationResponseAsync: vi.fn(),
}));
vi.mock("../../lib/rootNavigation", () => ({
  whenRootNavigationReady: (callback: () => void) => {
    readyQueue.push(callback);
  },
}));
vi.mock("../../native/androidLaunchIntent", () => ({
  consumeAndroidLaunchIntent: vi.fn(),
}));
vi.mock("./androidNotifications", () => ({ setAndroidThreadOnScreen: vi.fn() }));

function responseWithData(data: Record<string, unknown>, identifier = "notification-1") {
  return {
    notification: {
      request: {
        identifier,
        content: {
          data,
        },
      },
    },
  };
}

afterEach(() => {
  readyQueue.length = 0;
  vi.restoreAllMocks();
});

describe("extractAgentNotificationDeepLink", () => {
  it("uses explicit deep links from APNs payload data", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          deepLink: "/threads/env/thread",
          environmentId: "ignored",
          threadId: "ignored",
        }),
      ),
    ).toBe("/threads/env/thread");
  });

  it("falls back to the thread route from environment and thread ids", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({
          environmentId: "env 1",
          threadId: "thread/2",
        }),
      ),
    ).toBe("/threads/env%201/thread%2F2");
  });

  it("opens Usage for an early usage reset", () => {
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({ rich: "1", kind: "usageReset", environmentId: "env-1" }),
      ),
    ).toBe("/settings/usage");
    expect(
      extractAgentNotificationDeepLink(
        responseWithData({ kind: "usageReset", environmentId: "env-1" }),
      ),
    ).toBeNull();
  });

  it("ignores malformed or external links", () => {
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "https://example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/settings" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "//example.com" })),
    ).toBeNull();
    expect(
      extractAgentNotificationDeepLink(responseWithData({ deepLink: "/threads/env/thread?x=1" })),
    ).toBeNull();
    expect(extractAgentNotificationDeepLink({})).toBeNull();
  });
});

describe("routeAgentNotificationResponseOnce", () => {
  it("retries a failed initial response and deduplicates it after navigation succeeds", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = responseWithData({ deepLink: "/threads/env/thread" }) as NotificationResponse;
    const handledResponseIds = new Set<string>();
    const navigate = vi.fn().mockImplementationOnce(() => {
      throw new Error("navigation not ready");
    });
    const clearLastResponse = vi.fn(() => Promise.resolve());
    const consume = () =>
      consumeLastAgentNotificationResponse({
        getLastResponse: () => Promise.resolve(response),
        clearLastResponse,
        handleResponse: (response) =>
          routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate }),
      });

    await consume();
    expect(handledResponseIds.size).toBe(0);
    expect(clearLastResponse).not.toHaveBeenCalled();

    await consume();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(navigate).toHaveBeenLastCalledWith("/threads/env/thread");
    expect(clearLastResponse).toHaveBeenCalledOnce();

    routeAgentNotificationResponseOnce({ handledResponseIds, response, navigate });
    expect(navigate).toHaveBeenCalledTimes(2);
  });
});

describe("installAgentNotificationNavigation", () => {
  const flushReady = () => {
    for (const callback of readyQueue.splice(0)) callback();
  };

  it("carries only native reply text across cold launch and processes a duplicate event once", async () => {
    const data = {
      rich: "1",
      environmentId: "mini",
      threadId: "task/1",
      requestId: "ask",
      eventId: "a".repeat(64),
      kind: "question",
      replyable: "1",
      userText: "injected data",
    };
    const response = {
      ...responseWithData(data),
      actionIdentifier: "ultra.reply",
      userText: "  Keep silent  ",
    } as NotificationResponse;
    const last = vi.mocked(Notifications.getLastNotificationResponseAsync);
    last.mockReset().mockResolvedValue(response);
    vi.mocked(Notifications.clearLastNotificationResponseAsync).mockResolvedValue();
    vi.mocked(consumeAndroidLaunchIntent).mockResolvedValue(true);
    const navigate = vi.fn();
    const dispose = installAgentNotificationNavigation(navigate);
    try {
      const handle = vi
        .mocked(Notifications.addNotificationResponseReceivedListener)
        .mock.calls.at(-1)?.[0];
      handle?.(response);
      await last.mock.results[0]?.value;
      expect(handleUltraNotificationAction).not.toHaveBeenCalled();
      expect(navigate.mock.calls).toEqual([["/threads/mini/task%2F1"]]);
      flushReady();
      expect(handleUltraNotificationAction).toHaveBeenCalledExactlyOnceWith(
        {
          target: { kind: "question", environmentId: "mini", threadId: "task/1", requestId: "ask" },
          reply: "Keep silent",
          eventId: data.eventId,
          notificationId: "notification-1",
        },
        expect.any(AbortSignal),
      );
    } finally {
      dispose();
    }
  });

  it("never turns a review, generic tap or untrusted data into a reply", () => {
    const data = {
      rich: "1",
      environmentId: "mini",
      threadId: "task",
      requestId: "ask",
      eventId: "a".repeat(64),
      kind: "question",
      replyable: "1",
      userText: "injected",
    };
    for (const [fields, actionIdentifier, userText] of [
      [{ kind: "approval" }, "ultra.reply", "approve"],
      [{}, "ultra.open", "approve"],
      [{}, "ultra.reply", undefined],
      [{ replyable: "0" }, "ultra.reply", "injected"],
      [{ rich: undefined }, "ultra.reply", "injected"],
      [{ deepLink: "/threads/other/task" }, "ultra.reply", "injected"],
      [{ eventId: "invalid" }, "ultra.reply", "injected"],
    ] as const) {
      const navigate = vi.fn();
      const action = routeAgentNotificationResponseOnce({
        handledResponseIds: new Set(),
        navigate,
        response: { ...responseWithData({ ...data, ...fields }), actionIdentifier, userText },
      });
      expect(action?.reply).toBeUndefined();
      expect(navigate.mock.calls).toEqual([["/threads/mini/task"]]);
    }
  });

  it.each([false, true])(
    "waits for root navigation readiness to consume the cold-start notification intent and keeps routing when cleanup rejects: %s",
    async (cleanupRejects) => {
      const response = responseWithData({ deepLink: "/threads/env/cold" }) as NotificationResponse;
      const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
      const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
      const consumeLaunchIntent = vi.mocked(consumeAndroidLaunchIntent);
      getLastResponse.mockReset().mockResolvedValue(response);
      clearLastResponse.mockReset().mockResolvedValue();
      consumeLaunchIntent.mockReset().mockImplementation(async () => {
        if (cleanupRejects) throw new Error("native bridge failed");
        return true;
      });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const navigate = vi.fn();
      const dispose = installAgentNotificationNavigation(navigate);

      try {
        await getLastResponse.mock.results[0]!.value;
        expect(navigate).toHaveBeenCalledExactlyOnceWith("/threads/env/cold");
        expect(clearLastResponse).toHaveBeenCalledOnce();
        expect(consumeLaunchIntent).not.toHaveBeenCalled();

        await clearLastResponse.mock.results[0]!.value;
        await Promise.resolve();
        expect(consumeLaunchIntent).not.toHaveBeenCalled();

        flushReady();
        expect(consumeLaunchIntent).toHaveBeenCalledExactlyOnceWith("notification");
        await consumeLaunchIntent.mock.results[0]!.value.catch(() => {});
        expect(warn).toHaveBeenCalledTimes(cleanupRejects ? 1 : 0);

        const handleResponse = vi
          .mocked(Notifications.addNotificationResponseReceivedListener)
          .mock.calls.at(-1)![0];
        handleResponse(response);
        expect(navigate).toHaveBeenCalledTimes(1);
        handleResponse(
          responseWithData(
            { deepLink: "/threads/env/warm" },
            "notification-2",
          ) as NotificationResponse,
        );
        expect(navigate).toHaveBeenCalledTimes(2);
        expect(navigate).toHaveBeenLastCalledWith("/threads/env/warm");
      } finally {
        dispose();
      }
    },
  );

  it("skips consuming the cold-start notification intent if disposed before root navigation is ready", async () => {
    const response = responseWithData({
      deepLink: "/threads/env/disposed",
    }) as NotificationResponse;
    const getLastResponse = vi.mocked(Notifications.getLastNotificationResponseAsync);
    const clearLastResponse = vi.mocked(Notifications.clearLastNotificationResponseAsync);
    const consumeLaunchIntent = vi.mocked(consumeAndroidLaunchIntent);
    getLastResponse.mockReset().mockResolvedValue(response);
    clearLastResponse.mockReset().mockResolvedValue();
    consumeLaunchIntent.mockReset().mockResolvedValue(true);

    const navigate = vi.fn();
    const disposeAfterClear = installAgentNotificationNavigation(navigate);
    await getLastResponse.mock.results[0]!.value;
    await clearLastResponse.mock.results[0]!.value;
    await Promise.resolve();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();

    disposeAfterClear();
    flushReady();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();

    let resolveClear!: () => void;
    getLastResponse.mockReset().mockResolvedValue(response);
    clearLastResponse.mockReset().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveClear = resolve;
        }),
    );
    consumeLaunchIntent.mockReset().mockResolvedValue(true);

    const disposeDuringClear = installAgentNotificationNavigation(navigate);
    await getLastResponse.mock.results[0]!.value;
    disposeDuringClear();
    resolveClear();
    await clearLastResponse.mock.results[0]!.value;
    await Promise.resolve();
    expect(readyQueue).toHaveLength(0);
    flushReady();
    expect(consumeLaunchIntent).not.toHaveBeenCalled();
  });
});

it("only sends a recheck for the authenticated action and consumes a cold-start duplicate once", () => {
  const handledResponseIds = new Set<string>();
  const navigate = vi.fn();
  const recheck = vi.fn();
  const data = {
    rich: "1",
    environmentId: "host",
    threadId: "thread",
    kind: "failed",
    outcome: "failed",
    eventId: "a".repeat(64),
    runId: "b".repeat(64),
  };
  const route = (actionIdentifier: string, fields: Record<string, unknown>) =>
    routeAgentNotificationResponseOnce({
      handledResponseIds,
      navigate,
      recheck,
      response: { ...responseWithData(fields), actionIdentifier },
    });
  route("ultra.recheck", data);
  route("ultra.recheck", data);
  expect(recheck).toHaveBeenCalledTimes(1);
  expect(navigate).not.toHaveBeenCalled();
  route("ultra.proof", { ...data, proofMessageId: "report-1", eventId: "f".repeat(64) });
  const key = scopedThreadKey(EnvironmentId.make("host"), ThreadId.make("thread"));
  expect(pendingThreadMessageJump(key)).toBe("report-1");
  finishThreadMessageJump(key);
  expect(navigate).toHaveBeenCalledWith("/threads/host/thread");
  route("ultra.recheck", { ...data, eventId: "c".repeat(64), runId: "bad" });
  route("ultra.recheck", { ...data, eventId: "d".repeat(64), kind: "question" });
  expect(recheck).toHaveBeenCalledTimes(1);
});

it("routes authenticated bot failure actions once and opens thread on investigate", () => {
  const handledResponseIds = new Set<string>();
  const navigate = vi.fn();
  const botAction = vi.fn();
  const data = {
    rich: "1",
    environmentId: "host",
    threadId: "thread",
    kind: "failed",
    botId: "bot-testflight",
    eventId: "a".repeat(64),
    runId: "b".repeat(64),
  };
  const route = (actionIdentifier: string, fields: Record<string, unknown>) =>
    routeAgentNotificationResponseOnce({
      handledResponseIds,
      navigate,
      botAction,
      response: { ...responseWithData(fields), actionIdentifier },
    });
  route("ultra.bot.investigate", data);
  route("ultra.bot.investigate", data);
  expect(botAction).toHaveBeenCalledTimes(1);
  expect(botAction).toHaveBeenCalledWith({
    environmentId: "host",
    threadId: "thread",
    botId: "bot-testflight",
    action: "investigate",
    eventId: "a".repeat(64),
  });
  expect(navigate).toHaveBeenCalledWith("/threads/host/thread");

  navigate.mockClear();
  route("ultra.bot.pause", { ...data, eventId: "e".repeat(64) });
  expect(botAction).toHaveBeenCalledTimes(2);
  expect(botAction).toHaveBeenLastCalledWith({
    environmentId: "host",
    threadId: "thread",
    botId: "bot-testflight",
    action: "pause",
    eventId: "e".repeat(64),
  });
  expect(navigate).not.toHaveBeenCalled();

  route("ultra.bot.retry", { ...data, eventId: "f".repeat(64), kind: "completed" });
  expect(botAction).toHaveBeenCalledTimes(2);
});
