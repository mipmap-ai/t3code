import {
  AUTO_PROVIDER_INSTANCE_ID,
  AUTO_PROVIDER_MODEL,
  isProviderAvailable,
  ProviderDriverKind,
  type AutoProviderLevel,
  type ModelCapabilities,
  type ModelSelection,
  type ModelSelectionAuto,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";

import { draftModelPickMatchesThread, REASONING_EFFORT_OPTION_IDS } from "./model.ts";
import { billingOf } from "./providerBilling.ts";
import {
  accountKeyResolver,
  exhaustedUsageWindow,
  hubRoutes,
  instanceHubs,
  isProxied,
  nativeReport,
  planUsageWindows,
} from "./usageLimits.ts";

const MINUTE = 60_000;
const WEEK_MINS = 7 * 24 * 60;

/** Providers whose weekly allowance can be read and balanced. */
export const AUTO_PROVIDER_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "codex",
  "antigravity",
]);

/** Below this an account is used only when no other has more. */
const LOW_SESSION_PERCENT = 15;
const LOW_WEEKLY_PERCENT = 3;
const SESSION_RESETS_SOON_MS = 10 * MINUTE;
const MIN_WEEK_LEFT = 0.02;
const MAX_READING_AGE_MS = 30 * MINUTE;
/** Reading Antigravity's usage starts its CLI for up to 30 s, so an older reading is used instead. */
const MAX_ANTIGRAVITY_READING_AGE_MS = 2 * 60 * MINUTE;

const maxReadingAge = ({ driver }: ServerProvider) =>
  driver === "antigravity" ? MAX_ANTIGRAVITY_READING_AGE_MS : MAX_READING_AGE_MS;

export const AUTO_PROVIDER_LEVELS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies ReadonlyArray<AutoProviderLevel>;

export const isAutoSelection = (selection: { readonly instanceId: string } | null | undefined) =>
  selection?.instanceId === AUTO_PROVIDER_INSTANCE_ID;

export const autoModelSelection = (
  level: AutoProviderLevel,
  without?: ModelSelectionAuto["without"],
): ModelSelection => ({
  instanceId: AUTO_PROVIDER_INSTANCE_ID,
  model: AUTO_PROVIDER_MODEL,
  options: [{ id: "effort", value: level }],
  ...(without ? { auto: { level, without } } : {}),
});

/**
 * Auto for a linked workflow step that names no model. The machine it starts on takes the level
 * from its own project, and the model id tells it apart from a step that names Auto.
 */
export const AUTO_BY_DEFAULT: ModelSelection = {
  instanceId: AUTO_PROVIDER_INSTANCE_ID,
  model: "default",
};

/** What an agent's work sends to another machine when it names no model, so that one picks. */
export const agentAutoSelection = (level: AutoProviderLevel): ModelSelection => ({
  ...autoModelSelection(level),
  auto: { level, request: "default" },
});

/** Every effort name a provider uses, lightest first. */
const EFFORT_ORDER: ReadonlyArray<string> = [
  "none",
  "minimal",
  ...AUTO_PROVIDER_LEVELS,
  "ultra",
  "ultracode",
];
const HEAVIEST_LEVEL = EFFORT_ORDER.indexOf("max");

function effortControl(capabilities: ModelCapabilities | null | undefined) {
  const selects = (capabilities?.optionDescriptors ?? []).filter(
    (descriptor): descriptor is Extract<ProviderOptionDescriptor, { type: "select" }> =>
      descriptor.type === "select",
  );
  return (
    selects.find(({ role }) => role === "reasoning") ??
    REASONING_EFFORT_OPTION_IDS.flatMap((id) =>
      selects.filter((descriptor) => descriptor.id === id),
    )[0]
  );
}

/** The level nearest to a selection's own effort, or null when it names none. */
export function autoLevelOf(
  selection: Pick<ModelSelection, "options" | "auto"> | null | undefined,
): AutoProviderLevel | null {
  if (selection?.auto) return selection.auto.level;
  const value = REASONING_EFFORT_OPTION_IDS.flatMap(
    (id) => selection?.options?.filter((option) => option.id === id) ?? [],
  )[0]?.value;
  const rank = typeof value === "string" ? EFFORT_ORDER.indexOf(value) : -1;
  if (rank < 0) return null;
  const nearest = EFFORT_ORDER[Math.min(rank, HEAVIEST_LEVEL)];
  return AUTO_PROVIDER_LEVELS.find((level) => level === nearest) ?? "low";
}

/** A model's own option for a level: the same name, else the nearest one below it. */
export function autoLevelOption(
  capabilities: ModelCapabilities | null | undefined,
  level: AutoProviderLevel,
): ProviderOptionSelection | null {
  const control = effortControl(capabilities);
  if (!control) return null;
  const wanted = EFFORT_ORDER.indexOf(level);
  const ranked = control.options
    .map(({ id }) => ({ id, rank: EFFORT_ORDER.indexOf(id) }))
    .filter(({ rank }) => rank >= 0)
    .sort((left, right) => left.rank - right.rank);
  const choice = ranked.findLast(({ rank }) => rank <= wanted) ?? ranked[0];
  return choice ? { id: control.id, value: choice.id } : null;
}

/** An older client sends the thread's own model without saying that Auto chose it. */
export const keepAuto = (sent: ModelSelection, current: ModelSelection): ModelSelection =>
  !sent.auto &&
  current.auto &&
  draftModelPickMatchesThread({ ...sent, auto: current.auto }, current)
    ? current
    : sent;

/** A selection at a level, with its other options kept. */
export function withAutoLevel(
  selection: ModelSelection,
  capabilities: ModelCapabilities | null | undefined,
  level: AutoProviderLevel,
): ReadonlyArray<ProviderOptionSelection> {
  const option = autoLevelOption(capabilities, level);
  const others = (selection.options ?? []).filter(
    ({ id }) => id !== option?.id && !REASONING_EFFORT_OPTION_IDS.includes(id),
  );
  return option ? [...others, option] : others;
}

export type AutoAccountState = "open" | "low" | "spent" | "unread" | "stale";

/** What one account has left for a model. Percentages are null when it was not read. */
export interface AutoAccount {
  readonly state: AutoAccountState;
  readonly weeklyLeft: number | null;
  /** Percent of the week still to go. */
  readonly weekLeft: number | null;
  readonly sessionLeft: number | null;
  readonly sessionResetsAt: number | null;
  /** When a spent account has room again; null when its limits do not say. */
  readonly reopensAt: number | null;
  readonly readAt: number | null;
}

const UNREAD: AutoAccount = {
  state: "unread",
  weeklyLeft: null,
  weekLeft: null,
  sessionLeft: null,
  sessionResetsAt: null,
  reopensAt: null,
  readAt: null,
};

const resetOf = (window: ServerProviderUsageWindow) => {
  const at = Date.parse(window.resetsAt ?? "");
  return Number.isFinite(at) ? at : null;
};

/** The windows that can stop this model, by the same rules that say a spent one does. */
export function windowsLimiting(
  provider: ServerProvider,
  limits: ServerProviderUsageLimits,
  model: string,
  now: number,
) {
  return planUsageWindows(provider.driver, limits.windows).filter((window) => {
    const windows = limits.windows.map(({ resetsAt: _, ...other }) => ({
      ...other,
      usedPercent: other.id === window.id ? 100 : 0,
    }));
    const filled = { ...provider, usageLimits: { ...limits, windows } };
    return exhaustedUsageWindow(filled, now, model) !== undefined;
  });
}

/**
 * Reads one account for a model. `provider` carries the account's driver and limits, and `readAt`
 * is when they were measured, which a token tick does not move.
 */
function readAutoAccount(
  provider: ServerProvider,
  model: string,
  readAt: number | null,
  now: number,
): AutoAccount {
  const limits = provider.usageLimits;
  if (!limits || readAt === null) return UNREAD;
  const windows = windowsLimiting(provider, limits, model, now);
  const isAntigravity = provider.driver === "antigravity";
  const spent = windows.filter(
    (window) => window.usedPercent >= 100 && (resetOf(window) ?? Infinity) > now,
  );
  const weekly = windows.filter(({ kind }) => kind === "weekly");
  const shares = weekly.map((window) => {
    const reset = resetOf(window);
    if (reset !== null && reset <= now) return { left: 100, time: 100 };
    const length = (window.windowDurationMins || WEEK_MINS) * MINUTE;
    return {
      left: 100 - window.usedPercent,
      time: reset === null ? 100 : Math.min(100, ((reset - now) / length) * 100),
    };
  });
  const tightest = [...shares].sort(
    (left, right) =>
      left.left / Math.max(left.time, MIN_WEEK_LEFT * 100) -
      right.left / Math.max(right.time, MIN_WEEK_LEFT * 100),
  )[0];
  const session = windows
    .filter((window) => window.kind === "session" && (resetOf(window) ?? Infinity) > now)
    .sort((left, right) => right.usedPercent - left.usedPercent)[0];
  const sessionLeft = session ? 100 - session.usedPercent : null;
  const sessionResetsAt = session ? resetOf(session) : null;
  const measured = {
    weeklyLeft: tightest?.left ?? null,
    weekLeft: tightest?.time ?? null,
    sessionLeft,
    sessionResetsAt,
    reopensAt: null,
    readAt,
  };
  const weekEnded = weekly.some((window) => (resetOf(window) ?? Infinity) <= now);
  if (spent.length > 0) {
    const resets = spent.map(resetOf);
    const reopensAt = resets.some((reset) => reset === null)
      ? null
      : Math.max(...resets.map((reset) => reset ?? 0));
    return { ...measured, state: "spent", reopensAt };
  }
  // After a failed read only the limits a running session mentioned are known.
  if (!tightest || limits.unavailable) return { ...measured, state: "unread" };
  if (now - readAt > maxReadingAge(provider) || (weekEnded && !isAntigravity)) {
    return { ...measured, state: "stale" };
  }
  const sessionIsLow =
    sessionLeft !== null &&
    sessionLeft < LOW_SESSION_PERCENT &&
    (sessionResetsAt === null || sessionResetsAt - now > SESSION_RESETS_SOON_MS);
  const isLow = sessionIsLow || shares.some(({ left }) => left < LOW_WEEKLY_PERCENT);
  return { ...measured, state: isLow ? "low" : "open" };
}

export type AutoExclusion =
  | "signed_out"
  | "no_model"
  | "pay_per_use"
  | "unknown_billing"
  | "unread"
  | "stale"
  | "spent"
  | "refused";

/** One way to run a new thread: an instance and the accounts that would serve the model there. */
export interface AutoRoute {
  readonly provider: ServerProvider;
  readonly model: string;
  /** Names the login or hub, and is the same for two instances that share it. */
  readonly key: string;
  readonly source: "own" | "hub";
  readonly isStarred: boolean;
  readonly accounts: ReadonlyArray<AutoAccount>;
  /** Threads Auto started here lately, whose use no reading shows yet. */
  readonly recentPicks: number;
  readonly excluded: AutoExclusion | null;
  /** When a route that is out has room again. */
  readonly reopensAt: number | null;
}

/** Names the login or hub behind each instance. */
export function autoRouteKeys(
  providers: ReadonlyArray<ServerProvider>,
): (provider: ServerProvider) => string {
  const resolveKey = accountKeyResolver(
    providers.filter((provider) => provider.enabled).map(nativeReport),
  );
  return (provider) =>
    isProxied(provider)
      ? `hub:${provider.driver}:${provider.auth.endpoint ?? provider.instanceId}`
      : `login:${resolveKey(nativeReport(provider)) ?? provider.instanceId}`;
}

export const canRunAuto = (provider: ServerProvider) =>
  AUTO_PROVIDER_DRIVERS.has(provider.driver) &&
  provider.enabled &&
  provider.installed &&
  provider.auth.status !== "unauthenticated" &&
  isProviderAvailable(provider) &&
  provider.status !== "error" &&
  provider.status !== "disabled";

export interface AutoRouteInput {
  readonly provider: ServerProvider;
  readonly model: string;
  readonly key: string;
  readonly isStarred: boolean;
  readonly sources: UsageLimitSourceSnapshots;
  /** When the instance's own weekly limit was measured. */
  readonly readAt: number | null;
  readonly recentPicks: number;
  /** When the last usage-limit refusal of this model here ends, if it has not. */
  readonly refusedUntil: number | null;
}

export function readAutoRoute(input: AutoRouteInput, now: number): AutoRoute {
  const { provider, model, sources } = input;
  const hubs = instanceHubs(provider, sources);
  const serves = hubRoutes(hubs, provider.driver, model);
  const proxied = isProxied(provider);
  const accounts = proxied
    ? hubs
        .flatMap((hub) => hub.accounts)
        .filter((account) => account.driver === provider.driver && serves(account))
        .map(({ usageLimits }) =>
          readAutoAccount(
            { ...provider, usageLimits },
            model,
            Date.parse(usageLimits.checkedAt) || null,
            now,
          ),
        )
    : [readAutoAccount(provider, model, input.readAt, now)];
  const billing = billingOf(provider, sources, model);
  const has = (state: AutoAccountState) => accounts.some((account) => account.state === state);
  const reopens = accounts.flatMap(({ reopensAt }) => (reopensAt === null ? [] : [reopensAt]));
  let excluded: AutoExclusion | null = null;
  let reopensAt: number | null = null;
  if (!canRunAuto(provider)) excluded = "signed_out";
  else if (billing === "pay-per-use") excluded = "pay_per_use";
  else if (billing === null) {
    // A hub that did not answer may hold a subscription with room, so nothing counts as spent yet.
    excluded = hubs.some(({ error }) => error !== undefined) ? "unread" : "unknown_billing";
  } else if (input.refusedUntil !== null) {
    excluded = "refused";
    reopensAt = input.refusedUntil;
  } else if (!has("open") && !has("low")) {
    if (has("stale")) excluded = "stale";
    else if (has("unread") || accounts.length === 0) excluded = "unread";
    else {
      excluded = "spent";
      reopensAt = reopens.length > 0 ? Math.min(...reopens) : null;
    }
  }
  return {
    provider,
    model,
    key: input.key,
    source: proxied ? "hub" : "own",
    isStarred: input.isStarred,
    accounts,
    recentPicks: input.recentPicks,
    excluded,
    reopensAt,
  };
}

/** Whether a thread that runs here has to go elsewhere. A missing or old reading never says so. */
export const isAutoRouteSpent = ({ accounts, provider }: AutoRoute, now: number) =>
  accounts.length > 0 &&
  accounts.every(
    ({ state, readAt }) =>
      state === "spent" && readAt !== null && now - readAt <= maxReadingAge(provider),
  );

/** The accounts a route is judged by: those with room, else those that are low, else all. */
export function scoredAutoAccounts({ accounts }: AutoRoute): ReadonlyArray<AutoAccount> {
  for (const state of ["open", "low"] as const) {
    const scored = accounts.filter((account) => account.state === state);
    if (scored.length > 0) return scored;
  }
  return accounts;
}

/** Weekly allowance left for each share of the week left. Above 1 it would go unused. */
function autoRouteScore(route: AutoRoute, state: "open" | "low"): number | null {
  const ratios = route.accounts
    .filter((account) => account.state === state)
    .map(
      ({ weeklyLeft, weekLeft }) =>
        Math.max(0, (weeklyLeft ?? 0) - route.recentPicks) /
        Math.max(weekLeft ?? 100, MIN_WEEK_LEFT * 100),
    );
  return ratios.length === 0 ? null : ratios.reduce((sum, ratio) => sum + ratio, 0) / ratios.length;
}

export type AutoChoice =
  | {
      readonly outcome: "picked";
      readonly reason: "best_pace" | "only_candidate" | "best_low";
      readonly route: AutoRoute;
      readonly score: number;
    }
  | { readonly outcome: "spent"; readonly reopensAt: number | null }
  | { readonly outcome: "unreadable" };

/** Two instances on one account are one choice; the one with a starred model stands for both. */
export function distinctAutoRoutes(routes: ReadonlyArray<AutoRoute>): ReadonlyArray<AutoRoute> {
  return [...new Set(routes.map(({ key }) => key))].flatMap((key) => {
    const same = routes.filter((route) => route.key === key);
    const usable = same.filter(({ excluded }) => excluded === null);
    const from = usable.length > 0 ? usable : same;
    return from.find(({ isStarred }) => isStarred) ?? from[0] ?? [];
  });
}

/** Picks the route furthest behind pace. `routes` come in the user's provider order, which breaks ties. */
export function chooseAutoRoute(routes: ReadonlyArray<AutoRoute>): AutoChoice {
  const distinct = distinctAutoRoutes(routes);
  const usable = distinct.filter(({ excluded }) => excluded === null);
  for (const state of ["open", "low"] as const) {
    const scored = usable.flatMap((route) => {
      const score = autoRouteScore(route, state);
      return score === null ? [] : [{ route, score }];
    });
    const best = scored.sort((left, right) => right.score - left.score)[0];
    if (!best) continue;
    const reason =
      state === "low" ? "best_low" : scored.length === 1 ? "only_candidate" : "best_pace";
    return { outcome: "picked", reason, ...best };
  }
  const spent = distinct.filter(({ excluded }) => excluded === "spent" || excluded === "refused");
  const isUnread = distinct.some(({ excluded }) => excluded === "unread" || excluded === "stale");
  if (spent.length === 0 || isUnread) return { outcome: "unreadable" };
  const reopens = spent.flatMap(({ reopensAt }) => (reopensAt === null ? [] : [reopensAt]));
  return { outcome: "spent", reopensAt: reopens.length > 0 ? Math.min(...reopens) : null };
}

/**
 * The providers Auto balances between, one for each account. The server decides again, with fresher
 * readings, when a thread starts.
 */
export function autoBalancedProviders(
  providers: ReadonlyArray<ServerProvider>,
  sources: UsageLimitSourceSnapshots,
): ReadonlyArray<ServerProvider> {
  const keyOf = autoRouteKeys(providers);
  const byKey = new Map<string, ServerProvider>();
  for (const provider of providers) {
    const model = provider.models.find(({ isDefault }) => isDefault) ?? provider.models[0];
    if (!model || !canRunAuto(provider)) continue;
    if (billingOf(provider, sources, model.slug) !== "subscription") continue;
    const limits = isProxied(provider)
      ? instanceHubs(provider, sources)
          .flatMap((hub) => hub.accounts)
          .filter((account) => account.driver === provider.driver)
          .map((account) => account.usageLimits)
      : [provider.usageLimits];
    if (!limits.some((limit) => limit?.windows.some(({ kind }) => kind === "weekly"))) continue;
    const key = keyOf(provider);
    if (!byKey.has(key)) byKey.set(key, provider);
  }
  return [...byKey.values()];
}

/** Auto needs two accounts to choose between. */
export const offersAuto = (
  providers: ReadonlyArray<ServerProvider>,
  sources: UsageLimitSourceSnapshots,
) => autoBalancedProviders(providers, sources).length > 1;

/** The level a selection asks Auto for, or null when it names a model itself. */
export const requestedAutoLevel = (
  selection: ModelSelection | null | undefined,
): AutoProviderLevel | null =>
  selection?.auto?.level ??
  (isAutoSelection(selection) ? (autoLevelOf(selection) ?? "medium") : null);

/**
 * Auto as model pickers list it, so they need no second kind of row. It is never part of a
 * server's providers. `balances` names the providers it chooses between, and `running` the model a
 * thread on Auto has now.
 */
export const autoPickerProvider = (input: {
  readonly balances: ReadonlyArray<string>;
  readonly running?: string | undefined;
}): ServerProvider => ({
  instanceId: AUTO_PROVIDER_INSTANCE_ID,
  driver: ProviderDriverKind.make(AUTO_PROVIDER_INSTANCE_ID),
  displayName: "Auto",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "1970-01-01T00:00:00.000Z",
  models: [
    {
      slug: AUTO_PROVIDER_MODEL,
      name: "Auto",
      shortName: input.running ? `Auto - ${input.running}` : "Auto",
      ...(input.balances.length > 0 ? { subProvider: input.balances.join(", ") } : {}),
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            role: "reasoning",
            options: AUTO_PROVIDER_LEVELS.map((level) => ({
              id: level,
              label: level === "xhigh" ? "Extra High" : level[0]!.toUpperCase() + level.slice(1),
              ...(level === "medium" ? { isDefault: true } : {}),
            })),
          },
        ],
      },
    },
  ],
  slashCommands: [],
  skills: [],
});
