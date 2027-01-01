import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  autoLevelOf,
  autoLevelOption,
  autoRouteKeys,
  chooseAutoRoute,
  offersAuto,
  readAutoRoute,
} from "./autoProvider.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");
const HOUR = 3_600_000;
const at = (hours: number) => DateTime.formatIso(DateTime.makeUnsafe(now + hours * HOUR));

const weekly = (usedPercent: number, resetsInHours: number, id = "seven_day") =>
  ({
    id,
    kind: "weekly",
    label: "Weekly",
    usedPercent,
    windowDurationMins: 10_080,
    resetsAt: at(resetsInHours),
  }) satisfies ServerProviderUsageWindow;

const session = (usedPercent: number, resetsInHours: number) =>
  ({
    id: "five_hour",
    kind: "session",
    label: "Session",
    usedPercent,
    windowDurationMins: 300,
    resetsAt: at(resetsInHours),
  }) satisfies ServerProviderUsageWindow;

function instance(
  id: string,
  driver: string,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  overrides: Partial<ServerProvider> = {},
): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(id),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: driver === "codex" ? "chatgpt" : "oauth-personal",
      email: `${id}@example.com`,
    },
    checkedAt: at(0),
    models: [{ slug: "opus", name: "Opus", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt: at(0), windows: [...windows] },
    ...overrides,
  };
}

const claude = (...windows: ReadonlyArray<ServerProviderUsageWindow>) =>
  instance("claude", "claudeAgent", windows);
const codex = (...windows: ReadonlyArray<ServerProviderUsageWindow>) =>
  instance("codex", "codex", windows);

function choose(
  providers: ReadonlyArray<ServerProvider>,
  options: {
    readonly model?: string;
    readonly sources?: ReadonlyArray<UsageLimitSourceSnapshot>;
    readonly picks?: Readonly<Record<string, number>>;
    readonly refused?: Readonly<Record<string, number>>;
    readonly readAt?: number;
    readonly starred?: string;
  } = {},
) {
  const keyOf = autoRouteKeys(providers);
  return chooseAutoRoute(
    providers.map((provider) =>
      readAutoRoute(
        {
          provider,
          model: options.model ?? "opus",
          key: keyOf(provider),
          isStarred: options.starred === provider.instanceId,
          sources: options.sources ?? [],
          readAt: options.readAt ?? now,
          recentPicks: options.picks?.[provider.instanceId] ?? 0,
          refusedUntil: options.refused?.[provider.instanceId] ?? null,
        },
        now,
      ),
    ),
  );
}

const picked = (...args: Parameters<typeof choose>) => {
  const choice = choose(...args);
  return choice.outcome === "picked"
    ? `${choice.route.provider.instanceId}:${choice.reason}`
    : choice.outcome;
};

describe("chooseAutoRoute", () => {
  it("picks the provider furthest behind pace, not the one with most left", () => {
    // Claude: 40% left for 10% of the week. Codex: 90% left for 95% of it.
    expect(picked([claude(weekly(60, 17)), codex(weekly(10, 160))])).toBe("claude:best_pace");
    expect(picked([claude(weekly(95, 84)), codex(weekly(50, 84))])).toBe("codex:best_pace");
  });

  it("spreads a burst of new threads before any reading shows them", () => {
    const providers = [claude(weekly(50, 84)), codex(weekly(53, 84))];
    expect(picked(providers)).toBe("claude:best_pace");
    expect(picked(providers, { picks: { claude: 4 } })).toBe("codex:best_pace");
  });

  it("uses an account that is nearly out only when no other has more", () => {
    const nearlyOut = claude(session(90, 3), weekly(10, 20));
    expect(picked([nearlyOut, codex(weekly(80, 84))])).toBe("codex:only_candidate");
    expect(picked([nearlyOut, codex(weekly(100, 84))])).toBe("claude:best_low");
    expect(picked([claude(session(90, 0.1), weekly(10, 20)), codex(weekly(80, 84))])).toBe(
      "claude:best_pace",
    );
    expect(picked([claude(session(90, -1), weekly(10, 20)), codex(weekly(80, 84))])).toBe(
      "claude:best_pace",
    );
  });

  it("counts a model's own weekly window only for that model", () => {
    const providers = [
      claude(weekly(10, 84), weekly(100, 84, "seven_day_opus")),
      codex(weekly(50, 84)),
    ];
    expect(picked(providers, { model: "opus" })).toBe("codex:only_candidate");
    expect(picked(providers, { model: "sonnet" })).toBe("claude:best_pace");
  });

  it("says when the first account reopens once every one is spent", () => {
    expect(
      choose([claude(session(100, 2), weekly(100, 30)), codex(weekly(20, 84))], {
        refused: { codex: now + 5 * HOUR },
      }),
    ).toEqual({ outcome: "spent", reopensAt: now + 5 * HOUR });
  });

  it("does not call everything spent while one account is unread", () => {
    expect(choose([claude(weekly(100, 30)), codex()])).toEqual({ outcome: "unreadable" });
    expect(picked([claude(weekly(10, 30)), codex(weekly(10, 84))], { readAt: now - HOUR })).toBe(
      "unreadable",
    );
  });

  it("waits for a new reading once the week ended, except for Antigravity", () => {
    const ended = weekly(90, -1);
    expect(picked([claude(ended), codex(weekly(50, 84))])).toBe("codex:only_candidate");
    const antigravity = instance("agy", "antigravity", [{ ...ended, id: "gemini-weekly" }]);
    const gemini = { model: "gemini-4-neon", readAt: now - HOUR };
    expect(picked([antigravity], gemini)).toBe("agy:only_candidate");
  });

  it("never picks an account that is billed per use", () => {
    const api = instance("api", "claudeAgent", [weekly(0, 84)], {
      auth: { status: "authenticated", type: "apiKey" },
    });
    expect(picked([api, codex(weekly(90, 84))])).toBe("codex:only_candidate");
  });

  it("counts two instances on one account once and prefers the starred one", () => {
    const auth = { status: "authenticated", type: "chatgpt", email: "me@example.com" } as const;
    const twins = [
      instance("codex", "codex", [weekly(10, 84)], { auth }),
      instance("codex_2", "codex", [weekly(10, 84)], { auth }),
    ];
    expect(picked(twins, { starred: "codex_2" })).toBe("codex_2:only_candidate");
    expect(offersAuto(twins, [])).toBe(false);
    expect(offersAuto([...twins, claude(weekly(5, 84))], [])).toBe(true);
  });
});

describe("accounts behind a hub", () => {
  const endpoint = "https://hub.example.com";
  const proxied = instance("claude", "claudeAgent", [], {
    auth: { status: "authenticated", type: "customEndpoint", endpoint },
  });
  const account = (id: string, ...windows: ReadonlyArray<ServerProviderUsageWindow>) => ({
    id,
    driver: ProviderDriverKind.make("claudeAgent"),
    usageLimits: { checkedAt: at(0), windows: [...windows] },
  });
  const hub = (overrides: Partial<UsageLimitSourceSnapshot>): UsageLimitSourceSnapshot => ({
    id: UsageLimitSourceId.make("hub"),
    label: "Hub",
    kind: "cliproxy",
    origin: endpoint,
    checkedAt: at(0),
    accounts: [],
    ...overrides,
  });

  it("averages the accounts that have room, since the hub decides which one serves", () => {
    const choice = choose([proxied], {
      sources: [
        hub({
          accounts: [
            account("a", weekly(100, 84)),
            account("b", weekly(50, 84)),
            account("c", weekly(90, 84)),
          ],
        }),
      ],
    });
    expect(choice).toMatchObject({ outcome: "picked" });
    expect(choice.outcome === "picked" && choice.score).toBeCloseTo((50 / 50 + 10 / 50) / 2);
  });

  it("accepts kinds a hub holds only as subscriptions, and no other unread kind", () => {
    const accounts = [account("a", weekly(50, 84))];
    expect(
      picked([proxied], { sources: [hub({ accounts, unreadProviders: ["antigravity"] })] }),
    ).toBe("claude:only_candidate");
    expect(picked([proxied], { sources: [hub({ accounts, unreadProviders: ["vertex"] })] })).toBe(
      "unreadable",
    );
    expect(picked([proxied], { sources: [hub({ accounts, error: "down" })] })).toBe("unreadable");
  });
});

describe("levels", () => {
  const capabilities = (...ids: ReadonlyArray<string>) => ({
    optionDescriptors: [
      {
        id: "reasoningEffort",
        label: "Effort",
        type: "select" as const,
        options: ids.map((id) => ({ id, label: id })),
      },
    ],
  });

  it("uses the same level or the nearest lower one", () => {
    const upToHigh = capabilities("minimal", "low", "medium", "high");
    expect(autoLevelOption(upToHigh, "medium")?.value).toBe("medium");
    expect(autoLevelOption(upToHigh, "max")?.value).toBe("high");
    expect(autoLevelOption(capabilities("high", "ultra"), "low")?.value).toBe("high");
    expect(autoLevelOption(null, "low")).toBeNull();
  });

  it("reads the caller's own effort back as a level", () => {
    const effort = (value: string) => ({ options: [{ id: "effort", value }] });
    expect(autoLevelOf(effort("xhigh"))).toBe("xhigh");
    expect(autoLevelOf(effort("ultracode"))).toBe("max");
    expect(autoLevelOf(effort("minimal"))).toBe("low");
    expect(autoLevelOf(effort("custom"))).toBeNull();
    expect(autoLevelOf({ ...effort("high"), auto: { level: "max" } })).toBe("max");
  });
});
