import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { botFleetRowAction, botLastSuccessAt, isBotActive } from "./botFleetRows.ts";

const mini = EnvironmentId.make("env-mini");
const air = EnvironmentId.make("env-air");

const bot = (
  runs: { active?: number; queued?: number; awaitingInput?: number } = {},
  options: { paused?: boolean; waitingRuns?: unknown[] | null } = {},
) => {
  const counts = { active: 0, queued: 0, awaitingInput: 0, ...runs };
  return {
    paused: options.paused ?? false,
    runs: counts,
    installations: [
      {
        environmentId: mini,
        runs: counts,
        waitingRuns: (options.waitingRuns ?? null) as never,
      },
    ],
  } as unknown as Parameters<typeof botFleetRowAction>[0];
};

describe("botFleetRowAction", () => {
  it("opens the one named waiting run, and falls back when the host cannot name it", () => {
    const named = bot(
      { active: 1, awaitingInput: 1 },
      {
        waitingRuns: [
          {
            threadId: ThreadId.make("thread-1"),
            messageId: MessageId.make("message-1"),
            request: "input",
          },
        ],
      },
    );
    expect(botFleetRowAction(named, null)).toMatchObject({
      kind: "open_request",
      request: "input",
      target: { environmentId: mini, threadId: "thread-1" },
    });
    expect(
      botFleetRowAction(bot({ active: 1, awaitingInput: 1 }, { waitingRuns: null }), null),
    ).toEqual({ kind: "open_request", request: "approval", target: null });
  });

  it("offers reconnect only for a connection this client lost", () => {
    expect(botFleetRowAction(bot(), { cause: "host_stale", environmentId: air })).toEqual({
      kind: "reconnect",
      environmentId: air,
    });
    expect(botFleetRowAction(bot(), { cause: "host_offline", environmentId: air })).toBeNull();
    expect(botFleetRowAction(bot(), { cause: "host_denied", environmentId: air })).toBeNull();
  });

  it("never offers retry while a run is in flight or the Bot is paused", () => {
    const failed = { cause: "run_failed", environmentId: mini } as const;
    expect(botFleetRowAction(bot(), failed)).toEqual({ kind: "retry" });
    expect(botFleetRowAction(bot({ active: 1 }), failed)).toBeNull();
    expect(botFleetRowAction(bot({ queued: 1 }), failed)).toBeNull();
    expect(botFleetRowAction(bot({}, { paused: true }), failed)).toBeNull();
  });

  it("sends configuration problems to settings", () => {
    expect(botFleetRowAction(bot(), { cause: "policy_blocked", environmentId: mini })).toEqual({
      kind: "open_settings",
    });
    expect(botFleetRowAction(bot(), { cause: "dispatch_failed", environmentId: mini })).toEqual({
      kind: "open_settings",
    });
  });
});

describe("isBotActive", () => {
  it("leaves a run waiting on the user out of activity", () => {
    expect(isBotActive(bot({ active: 1 }))).toBe(true);
    expect(isBotActive(bot({ active: 1, awaitingInput: 1 }))).toBe(false);
  });
});

describe("botLastSuccessAt", () => {
  it("reads the newest completed run", () => {
    const at = "2026-12-20T03:00:00.000Z";
    expect(botLastSuccessAt({ evidence: { lastCompleted: { occurredAt: at } } } as never)).toBe(at);
    expect(botLastSuccessAt({ evidence: { lastCompleted: null } } as never)).toBeNull();
  });
});
