// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Digest is effectful; identities are hashed inside a pure comparison.
import * as NodeCrypto from "node:crypto";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  UsageLimitEarlyReset,
  UsageLimitSourceAccount,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const Reading = Schema.Struct({ used: Schema.Number, resetAt: Schema.NullOr(Schema.Number) });
const StoredAlert = Schema.Struct({
  account: Schema.String,
  id: Schema.String,
  windowId: Schema.String,
  windowLabel: Schema.String,
  previousUsedPercent: Schema.Number,
  scheduledResetAt: Schema.String,
  detectedAt: Schema.String,
});
export const ResetState = Schema.Struct({
  accounts: Schema.Record(
    Schema.String,
    Schema.Struct({
      driver: Schema.String,
      seenAt: Schema.Number,
      windows: Schema.Record(Schema.String, Reading),
      credits: Schema.optionalKey(Schema.Number),
      redeemedAt: Schema.optionalKey(Schema.Number),
    }),
  ),
  alerts: Schema.Array(StoredAlert),
});
export type ResetState = typeof ResetState.Type;
type Reading = typeof Reading.Type;
type AccountState = ResetState["accounts"][string];

export const emptyResetState: ResetState = { accounts: {}, alerts: [] };

/** A limit worth announcing was mostly spent and now has nearly all of its allowance back. */
const SPENT_PERCENT = 50;
const REFILLED_PERCENT = 10;
/** Hubs round reset times and poll late, so a refill this close to the schedule is the schedule. */
const SCHEDULE_GRACE_MS = 15 * 60_000;
/** A redeemed reset credit can take a hub this long to show. */
const REDEMPTION_MS = 2 * 60 * 60_000;
/** Providers jitter reset times between reads; one refill keeps one id on every host. */
const RESET_BUCKET_MS = 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const ALERT_MS = 7 * DAY_MS;
const FORGET_MS = 30 * DAY_MS;
const MAX_ALERTS = 50;

type WindowVerdict = "baseline" | "steady" | "scheduled" | "redeemed" | "early";

function classifyWindow(
  previous: Reading | undefined,
  current: Reading,
  now: number,
  redeemed: boolean,
): WindowVerdict {
  if (!previous) return "baseline";
  if (previous.used < SPENT_PERCENT || current.used > REFILLED_PERCENT) return "steady";
  if (previous.resetAt === null || now + SCHEDULE_GRACE_MS >= previous.resetAt) return "scheduled";
  return redeemed ? "redeemed" : "early";
}

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const digest = (parts: ReadonlyArray<string>) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/**
 * One login is one account whichever hub or auth file reports it. An auth file that names no login
 * is only itself, so a sign-in swapped inside it reads as the same account.
 */
function accountIdentity(
  source: Pick<UsageLimitSourceSnapshot, "id" | "endpoint">,
  account: UsageLimitSourceAccount,
): string {
  const login = account.email?.toLowerCase();
  const fingerprint = account.usageLimits.credentialFingerprint;
  return digest(
    login !== undefined || account.workspaceId !== undefined
      ? ["login", account.driver, login ?? "", account.workspaceId ?? ""]
      : fingerprint !== undefined
        ? ["credential", account.driver, fingerprint]
        : ["slot", account.driver, source.endpoint ?? source.id, account.id],
  );
}

export interface UsageResetAlert {
  readonly reset: UsageLimitEarlyReset;
  readonly driver: ProviderDriverKind;
  readonly provider: string;
  /** The login or hub label of the account; private, so only previews may show it. */
  readonly account: string;
}

export function watchedDrivers(alerts: Readonly<Record<string, boolean>>): ReadonlySet<string> {
  return new Set(Object.entries(alerts).flatMap(([driver, on]) => (on ? [driver] : [])));
}

const readable = (account: UsageLimitSourceAccount) =>
  account.usageLimits.unavailable === undefined;

/**
 * Compares fresh hub reads with the last readings of each watched account. Pass only what the hubs
 * just returned: a reading lent across a failed read is older than the stored one and would compare
 * backwards. A failed read keeps the stored reading; a provider no longer watched is forgotten.
 */
export function observeResets(
  state: ResetState,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  watched: ReadonlySet<string>,
  now: number,
): {
  readonly state: ResetState;
  readonly alerts: ReadonlyArray<UsageResetAlert>;
} {
  const accounts: Record<string, AccountState> = {};
  for (const [id, entry] of Object.entries(state.accounts)) {
    if (watched.has(entry.driver) && now - entry.seenAt < FORGET_MS) accounts[id] = entry;
  }
  const known = new Set(state.alerts.map((alert) => alert.id));
  const stored = state.alerts.filter(
    (alert) => accounts[alert.account] && now - Date.parse(alert.detectedAt) < ALERT_MS,
  );
  // Hubs can list one login with readings of different ages; the latest one speaks for it.
  const latest = new Map<string, UsageLimitSourceAccount>();
  for (const source of sources) {
    for (const account of source.accounts) {
      if (!watched.has(account.driver) || !readable(account)) continue;
      const identity = accountIdentity(source, account);
      const other = latest.get(identity);
      if (
        !other ||
        Date.parse(account.usageLimits.checkedAt) > Date.parse(other.usageLimits.checkedAt)
      )
        latest.set(identity, account);
    }
  }
  const alerts: UsageResetAlert[] = [];
  const detectedAt = iso(now);
  for (const [identity, account] of latest) {
    const before = accounts[identity];
    const credits = account.usageLimits.resetCredits?.availableCount;
    const spentCredit =
      before?.credits !== undefined && credits !== undefined && credits < before.credits;
    // The credit count is an optional read that can time out; a gap must not forget it.
    const lastCredits = credits ?? before?.credits;
    const redeemedAt = spentCredit ? now : before?.redeemedAt;
    const redeemed = redeemedAt !== undefined && now - redeemedAt < REDEMPTION_MS;
    const windows: Record<string, Reading> = { ...before?.windows };
    for (const window of account.usageLimits.windows) {
      const resetAt = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
      const current = {
        used: window.usedPercent,
        resetAt: Number.isFinite(resetAt) ? resetAt : null,
      };
      const previous = before?.windows[window.id];
      windows[window.id] = current;
      if (classifyWindow(previous, current, now, redeemed) !== "early" || !previous?.resetAt)
        continue;
      const scheduledAt = previous.resetAt;
      const id = digest([
        "early-reset",
        identity,
        window.id,
        String(Math.round(scheduledAt / RESET_BUCKET_MS)),
      ]);
      if (
        known.has(id) ||
        stored.some(
          (alert) =>
            alert.account === identity &&
            alert.windowId === window.id &&
            Math.abs(Date.parse(alert.scheduledResetAt) - scheduledAt) <= SCHEDULE_GRACE_MS,
        )
      )
        continue;
      known.add(id);
      const scheduledResetAt = iso(scheduledAt);
      const reset = {
        id,
        windowId: window.id,
        windowLabel: window.label,
        previousUsedPercent: previous.used,
        scheduledResetAt,
        detectedAt,
      };
      stored.push({ ...reset, account: identity });
      alerts.push({
        reset,
        driver: account.driver,
        provider: PROVIDER_DISPLAY_NAMES[account.driver] ?? account.driver,
        account: account.email ?? account.id,
      });
    }
    accounts[identity] = {
      driver: account.driver,
      // Only a day's precision, so an unchanged reading does not rewrite the stored state.
      seenAt: before && now - before.seenAt < DAY_MS ? before.seenAt : now,
      windows,
      ...(lastCredits === undefined ? {} : { credits: lastCredits }),
      ...(redeemed && redeemedAt !== undefined ? { redeemedAt } : {}),
    };
  }
  return { state: { accounts, alerts: stored.slice(-MAX_ALERTS) }, alerts };
}

/** A reset credit redeemed through this host refills its limits; that refill is expected. */
export function noteRedemption(
  state: ResetState,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  sourceId: string,
  accountId: string,
  now: number,
): ResetState {
  const source = sources.find((candidate) => candidate.id === sourceId);
  const account = source?.accounts.find((candidate) => candidate.id === accountId);
  if (!source || !account) return state;
  const identity = accountIdentity(source, account);
  const entry = state.accounts[identity];
  if (!entry) return state;
  return { ...state, accounts: { ...state.accounts, [identity]: { ...entry, redeemedAt: now } } };
}

/** Lists each watched account's recent early resets on the snapshots clients see. */
export function annotateResets(
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
  { alerts }: ResetState,
  watched: ReadonlySet<string>,
): ReadonlyArray<UsageLimitSourceSnapshot> {
  return sources.map((source) => ({
    ...source,
    accounts: source.accounts.map((account) => {
      const { earlyResets: _previous, ...rest } = account;
      if (!watched.has(account.driver)) return rest;
      const identity = accountIdentity(source, account);
      const earlyResets = alerts.flatMap(({ account: owner, ...reset }) =>
        owner === identity ? [reset] : [],
      );
      return earlyResets.length > 0 ? { ...rest, earlyResets } : rest;
    }),
  }));
}
