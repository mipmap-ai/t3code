import { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { BotTriggerDefinition } from "@t3tools/contracts/botFleet";
import type { OrchestrationV2CreationSource } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  DEFAULT_EVENT_COOLDOWN_SECONDS,
  isWebhookDedupeTemplate,
  MAX_EVENT_COOLDOWN_SECONDS,
  MAX_EVENT_DELAY_SECONDS,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MIN_EVENT_COOLDOWN_SECONDS,
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  type ScheduledTask,
  type ScheduledTaskUpsertInput,
  type ScheduledTaskUpsertSchedule,
  type ScheduledTaskWebhookSignature,
  type UltraBot,
  type UltraBotEventType,
} from "@t3tools/contracts/scheduledTask";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { nextScheduledRunAt, parseTimeOfDay } from "@t3tools/shared/scheduledTaskSchedule";
import { mSource, msg, part, plural, type M } from "gt-i18n";

import { nextLocalHour, scheduleTimeZoneLabel } from "./scheduledTaskTimeZone.ts";
import {
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  webhookFilterDrafts,
  webhookFilterDraftsChanged,
  type WebhookFilterDraft,
} from "./scheduledTaskWebhook.ts";

export type BotTriggerMode = "interval" | "fixed" | "once" | "webhook" | "event";
export type BotIntervalUnit = "minutes" | "hours" | "days";
export type BotEventDelayUnit = "seconds" | "minutes" | "hours";

export const BOT_EVENT_DELAY_UNIT_SECONDS: Record<BotEventDelayUnit, number> = {
  seconds: 1,
  minutes: 60,
  hours: 3600,
};

export const BOT_INTERVAL_UNIT_MINUTES: Record<BotIntervalUnit, number> = {
  minutes: 1,
  hours: 60,
  days: 1440,
};

/** 3,650 days (10 years), matching the Bot prototype upper bound. */
const MAX_BOT_INTERVAL_MINUTES = 5_256_000;

export const BOT_INTERVAL_PRESETS: ReadonlyArray<{
  readonly amount: number;
  readonly unit: BotIntervalUnit;
}> = [
  { amount: 15, unit: "minutes" },
  { amount: 30, unit: "minutes" },
  { amount: 1, unit: "hours" },
  { amount: 6, unit: "hours" },
  { amount: 1, unit: "days" },
];

const BOT_WEBHOOK_SIGNATURE_DEFAULTS = {
  signatureHeader: "x-hub-signature-256",
  signatureEncoding: "hex" as const,
  signaturePrefix: "sha256=",
} as const;

export interface BotTriggerDraft {
  /** Stable task ID: existing task.id or UUID minted when the draft trigger is created. */
  readonly id: ScheduledTaskId;
  /** True when the server already has a row for `id` (loaded on Edit or succeeded in an earlier attempt). */
  readonly persisted: boolean;
  /** True when local edits have not yet been saved to the server. */
  readonly dirty: boolean;
  /** Optional user-entered name. Blank falls back to a readable unique generated title. */
  readonly name: string;
  /** Optional per-trigger assignment / context (mapped to ScheduledTask.prompt). */
  readonly assignment: string;
  readonly enabled: boolean;
  readonly mode: BotTriggerMode;
  /** Mode of the row already on the server; absent until the first save. */
  readonly savedMode?: BotTriggerMode | undefined;
  readonly intervalAmount: string;
  readonly intervalUnit: BotIntervalUnit;
  /** True when editing a legacy task whose saved interval was below 1 minute. */
  readonly legacySubMinuteInterval: boolean;
  /** Effective cadence in ms, including the scheduler minimum for legacy intervals. */
  readonly savedEveryMs?: number | null | undefined;
  /**
   * Non-whole-minute persisted interval (>= 1 min, e.g. 90_000 ms) preserved verbatim on rename/edit
   * until the user explicitly enters a new interval.
   */
  readonly preservedEveryMs?: number | null | undefined;
  /** Persisted `task.nextRunAt` ISO timestamp, used for truthful interval previews until changed. */
  readonly savedNextRunAt?: string | null | undefined;
  /** Persisted `task.enabled` state when loaded/saved, so re-enabling a paused interval resets preview. */
  readonly savedEnabled?: boolean | undefined;
  readonly timeOfDay: string;
  readonly weekdays: ReadonlyArray<number>;
  /** Local date and time as a `datetime-local` input value, such as 2026-12-18T09:00. */
  readonly runAt: string;
  /** Stored ISO run time, preserved across DST fall-back hours when unedited or in the same hour. */
  readonly savedRunAt: string;
  readonly signatureEnabled: boolean;
  /** Whether HMAC signature verification was enabled when this draft was loaded/saved. */
  readonly savedSignatureEnabled?: boolean | undefined;
  /** Saved HMAC signature header when loaded/saved; untouched fields are omitted at serialization. */
  readonly savedSignatureHeader?: string | undefined;
  /** Saved HMAC signature encoding when loaded/saved. */
  readonly savedSignatureEncoding?: "hex" | "base64" | undefined;
  /** Saved HMAC signature prefix when loaded/saved. */
  readonly savedSignaturePrefix?: string | undefined;
  /** True once the user explicitly modified signature controls in this draft. */
  readonly signatureTouched?: boolean | undefined;
  readonly signatureHeader: string;
  readonly signatureEncoding: "hex" | "base64";
  readonly signaturePrefix: string;
  /** Write-only; empty keeps the secret already stored on the server. */
  readonly signatureSecret: string;
  readonly hasStoredSecret: boolean;
  readonly maxDeliveryAgeMinutes: string;
  /** Saved max delivery age string when loaded/saved; untouched values are omitted at serialization. */
  readonly savedMaxDeliveryAgeMinutes?: string | undefined;
  readonly replayKey: string;
  readonly savedReplayKey?: string | undefined;
  readonly coalesceKey: string;
  readonly savedCoalesceKey?: string | undefined;
  readonly coalesceWindowSeconds: string;
  readonly savedCoalesceWindowSeconds?: string | undefined;
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  readonly savedFilters: ReadonlyArray<WebhookFilterDraft>;
  readonly eventName?: UltraBotEventType | undefined;
  readonly eventRef?: string | undefined;
  readonly eventCooldownSeconds?: string | undefined;
  readonly eventDelayAmount?: string | undefined;
  readonly eventDelayUnit?: BotEventDelayUnit | undefined;
}

/** Formats a Date as a local `YYYY-MM-DDTHH:MM` value (browser/device time zone). */
export function toLocalDateTimeInput(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function intervalFromEveryMs(everyMs: number): {
  readonly amount: string;
  readonly unit: BotIntervalUnit;
  readonly legacySubMinute: boolean;
} {
  if (everyMs < MIN_SCHEDULED_TASK_INTERVAL_MS) {
    return { amount: "1", unit: "minutes", legacySubMinute: true };
  }
  const minutes = everyMs / 60_000;
  if (Number.isInteger(minutes) && minutes % 1440 === 0) {
    return { amount: String(minutes / 1440), unit: "days", legacySubMinute: false };
  }
  if (Number.isInteger(minutes) && minutes % 60 === 0) {
    return { amount: String(minutes / 60), unit: "hours", legacySubMinute: false };
  }
  if (Number.isInteger(minutes)) {
    return { amount: String(minutes), unit: "minutes", legacySubMinute: false };
  }
  // Preserve non-whole-minute intervals (e.g. 90 seconds) without rounding to whole minutes.
  return { amount: "", unit: "minutes", legacySubMinute: false };
}

export function intervalMinutesFromDraft(
  draft: Pick<BotTriggerDraft, "intervalAmount" | "intervalUnit">,
): number | null {
  const raw = draft.intervalAmount.trim();
  if (!/^\d+$/.test(raw)) return null;
  const amount = Number(raw);
  if (!Number.isSafeInteger(amount) || amount < 1) return null;
  const totalMinutes = amount * BOT_INTERVAL_UNIT_MINUTES[draft.intervalUnit];
  if (!Number.isSafeInteger(totalMinutes) || totalMinutes > MAX_BOT_INTERVAL_MINUTES) return null;
  return totalMinutes;
}

export function hasPreservedInterval(
  draft: Pick<BotTriggerDraft, "mode" | "intervalAmount" | "intervalUnit" | "preservedEveryMs">,
): boolean {
  return (
    draft.mode === "interval" &&
    draft.preservedEveryMs != null &&
    Number.isSafeInteger(draft.preservedEveryMs) &&
    draft.preservedEveryMs >= MIN_SCHEDULED_TASK_INTERVAL_MS &&
    draft.intervalAmount.trim() === "" &&
    draft.intervalUnit === "minutes"
  );
}

export function effectiveIntervalMsFromDraft(
  draft: Pick<BotTriggerDraft, "intervalAmount" | "intervalUnit" | "preservedEveryMs">,
): number | null {
  if (
    draft.preservedEveryMs != null &&
    Number.isSafeInteger(draft.preservedEveryMs) &&
    draft.preservedEveryMs >= MIN_SCHEDULED_TASK_INTERVAL_MS &&
    draft.intervalAmount.trim() === "" &&
    draft.intervalUnit === "minutes"
  ) {
    return draft.preservedEveryMs;
  }
  const minutes = intervalMinutesFromDraft(draft);
  return minutes === null ? null : minutes * 60_000;
}

function eventDelayFromSeconds(delaySeconds: number | undefined): {
  readonly amount: string;
  readonly unit: BotEventDelayUnit;
} {
  if (delaySeconds === undefined || !Number.isSafeInteger(delaySeconds) || delaySeconds <= 0) {
    return { amount: "", unit: "minutes" };
  }
  if (delaySeconds % 3600 === 0) {
    return { amount: String(delaySeconds / 3600), unit: "hours" };
  }
  if (delaySeconds % 60 === 0) {
    return { amount: String(delaySeconds / 60), unit: "minutes" };
  }
  return { amount: String(delaySeconds), unit: "seconds" };
}

function eventDelaySecondsFromDraft(
  draft: Pick<BotTriggerDraft, "eventDelayAmount" | "eventDelayUnit">,
): number | null {
  const raw = (draft.eventDelayAmount ?? "").trim();
  if (!raw) return 0;
  if (!/^\d+$/.test(raw)) return null;
  const amount = Number(raw);
  if (!Number.isSafeInteger(amount) || amount < 0) return null;
  const unit = draft.eventDelayUnit ?? "minutes";
  const totalSeconds = amount * BOT_EVENT_DELAY_UNIT_SECONDS[unit];
  if (
    !Number.isSafeInteger(totalSeconds) ||
    totalSeconds < 0 ||
    totalSeconds > MAX_EVENT_DELAY_SECONDS
  ) {
    return null;
  }
  return totalSeconds;
}

export function formatBotEventDelay(delaySeconds: number, resolve: M = mSource): string {
  if (delaySeconds > 0 && delaySeconds % 3600 === 0) {
    return formatBotIntervalAmount(delaySeconds / 3600, "hours", resolve);
  }
  if (delaySeconds > 0 && delaySeconds % 60 === 0) {
    return formatBotIntervalAmount(delaySeconds / 60, "minutes", resolve);
  }
  const seconds = Math.max(0, Math.round(delaySeconds));
  return resolve(
    msg`${plural({ count: seconds }, { one: part`${{ count: seconds }} second`, other: part`${{ count: seconds }} seconds` })}`,
  );
}

export function createEmptyBotTriggerDraft(
  uuid: () => string,
  options?: { readonly mode?: BotTriggerMode; readonly nowMs?: number },
): BotTriggerDraft {
  const mode = options?.mode ?? "interval";
  // oxlint-disable-next-line effecttsgo/global-date -- default suggestion when caller omits nowMs
  const suggested = nextLocalHour(options?.nowMs ?? Date.now());
  return {
    id: ScheduledTaskId.make(uuid()),
    persisted: false,
    dirty: true,
    name: "",
    assignment: "",
    enabled: true,
    mode,
    intervalAmount: "30",
    intervalUnit: "minutes",
    legacySubMinuteInterval: false,
    savedEveryMs: null,
    preservedEveryMs: null,
    savedNextRunAt: null,
    savedEnabled: false,
    timeOfDay: "10:00",
    weekdays: [1, 2, 3, 4, 5],
    runAt: toLocalDateTimeInput(suggested),
    savedRunAt: "",
    signatureEnabled: false,
    savedSignatureEnabled: false,
    savedSignatureHeader: BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureHeader,
    savedSignatureEncoding: BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureEncoding,
    savedSignaturePrefix: BOT_WEBHOOK_SIGNATURE_DEFAULTS.signaturePrefix,
    signatureTouched: false,
    ...BOT_WEBHOOK_SIGNATURE_DEFAULTS,
    signatureSecret: "",
    hasStoredSecret: false,
    maxDeliveryAgeMinutes: "",
    savedMaxDeliveryAgeMinutes: "",
    replayKey: "",
    savedReplayKey: "",
    coalesceKey: "",
    savedCoalesceKey: "",
    coalesceWindowSeconds: "",
    savedCoalesceWindowSeconds: "",
    filters: [],
    savedFilters: [],
    eventName: "host.disk.low",
    eventRef: "",
    eventCooldownSeconds: String(DEFAULT_EVENT_COOLDOWN_SECONDS),
    eventDelayAmount: "",
    eventDelayUnit: "minutes",
  };
}

/** Keep the stored schedule verbatim. Draft normalization can change weekdays or event defaults.
 * Webhook fields are preserved by omission. Legacy sub-minute intervals cannot be upserted. */
export function botTriggerToggleDefinition(task: ScheduledTask): BotTriggerDefinition | null {
  const { schedule, title, prompt, enabled } = task;
  if (
    !title.trim() ||
    (schedule.type === "interval" && schedule.everyMs < MIN_SCHEDULED_TASK_INTERVAL_MS)
  )
    return null;
  return {
    title,
    prompt,
    enabled: !enabled,
    schedule: schedule.type === "webhook" ? { type: "webhook" } : schedule,
  };
}

export function taskToBotTriggerDraft(task: ScheduledTask): BotTriggerDraft {
  const { schedule } = task;
  const filters = webhookFilterDrafts(schedule.type === "webhook" ? schedule.filters : undefined);
  const interval =
    schedule.type === "interval"
      ? intervalFromEveryMs(schedule.everyMs)
      : { amount: "30", unit: "minutes" as const, legacySubMinute: false };
  const preservedEveryMs =
    schedule.type === "interval" &&
    schedule.everyMs >= MIN_SCHEDULED_TASK_INTERVAL_MS &&
    schedule.everyMs % 60_000 !== 0
      ? schedule.everyMs
      : null;
  const weekdays =
    schedule.type === "fixed_time" && schedule.weekdays && schedule.weekdays.length > 0
      ? [...new Set(schedule.weekdays)].filter((day) => day >= 0 && day <= 6).sort((a, b) => a - b)
      : [0, 1, 2, 3, 4, 5, 6];
  const savedOnce = schedule.type === "once" ? parseIsoDate(schedule.runAt) : null;
  const hasSavedSignature = schedule.type === "webhook" && schedule.signature !== null;
  const signatureHeader =
    schedule.type === "webhook" && schedule.signature !== null
      ? schedule.signature.header
      : BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureHeader;
  const signatureEncoding =
    schedule.type === "webhook" && schedule.signature !== null
      ? schedule.signature.encoding
      : BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureEncoding;
  const signaturePrefix =
    schedule.type === "webhook" && schedule.signature !== null
      ? schedule.signature.prefix
      : BOT_WEBHOOK_SIGNATURE_DEFAULTS.signaturePrefix;
  const maxDeliveryAgeMinutes =
    schedule.type === "webhook" && schedule.maxDeliveryAgeMinutes != null
      ? String(schedule.maxDeliveryAgeMinutes)
      : "";
  const replayKey = schedule.type === "webhook" ? (schedule.dedupe?.replayKey ?? "") : "";
  const coalesceKey = schedule.type === "webhook" ? (schedule.dedupe?.coalesceKey ?? "") : "";
  const coalesceWindowSeconds =
    schedule.type === "webhook" && schedule.dedupe?.coalesceWindowSeconds !== undefined
      ? String(schedule.dedupe.coalesceWindowSeconds)
      : "";
  const eventDelay =
    schedule.type === "event"
      ? eventDelayFromSeconds(schedule.delaySeconds)
      : { amount: "", unit: "minutes" as const };
  const mode = schedule.type === "fixed_time" ? "fixed" : schedule.type;
  return {
    id: task.id,
    persisted: true,
    dirty: false,
    name: task.title,
    assignment: task.prompt,
    enabled: task.enabled,
    mode,
    savedMode: mode,
    intervalAmount: interval.amount,
    intervalUnit: interval.unit,
    legacySubMinuteInterval: interval.legacySubMinute,
    savedEveryMs:
      schedule.type === "interval"
        ? Math.max(schedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS)
        : null,
    preservedEveryMs,
    savedNextRunAt: task.nextRunAt,
    savedEnabled: task.enabled,
    timeOfDay: schedule.type === "fixed_time" ? schedule.timeOfDay.padStart(5, "0") : "10:00",
    weekdays,
    runAt: savedOnce ? toLocalDateTimeInput(savedOnce) : "",
    savedRunAt: schedule.type === "once" ? schedule.runAt : "",
    signatureEnabled: hasSavedSignature,
    signatureHeader,
    signatureEncoding,
    signaturePrefix,
    savedSignatureEnabled: hasSavedSignature,
    savedSignatureHeader: signatureHeader,
    savedSignatureEncoding: signatureEncoding,
    savedSignaturePrefix: signaturePrefix,
    signatureTouched: false,
    signatureSecret: "",
    hasStoredSecret: schedule.type === "webhook" && task.webhook?.hasSecret === true,
    maxDeliveryAgeMinutes,
    savedMaxDeliveryAgeMinutes: maxDeliveryAgeMinutes,
    replayKey,
    savedReplayKey: replayKey,
    coalesceKey,
    savedCoalesceKey: coalesceKey,
    coalesceWindowSeconds,
    savedCoalesceWindowSeconds: coalesceWindowSeconds,
    filters,
    savedFilters: filters,
    eventName: schedule.type === "event" ? schedule.event : "host.disk.low",
    eventRef: schedule.type === "event" ? (schedule.ref ?? "") : "",
    eventCooldownSeconds:
      schedule.type === "event"
        ? String(schedule.cooldownSeconds ?? "")
        : String(DEFAULT_EVENT_COOLDOWN_SECONDS),
    eventDelayAmount: eventDelay.amount,
    eventDelayUnit: eventDelay.unit,
  };
}

export function hasAdvancedWebhookOptions(draft: BotTriggerDraft): boolean {
  return (
    draft.signatureEnabled ||
    draft.maxDeliveryAgeMinutes.trim() !== "" ||
    draft.replayKey.trim() !== "" ||
    draft.coalesceKey.trim() !== "" ||
    draft.coalesceWindowSeconds.trim() !== "" ||
    draft.filters.length > 0
  );
}

function dateFromMs(ms: number): Date {
  return DateTime.toDate(DateTime.makeUnsafe(ms));
}

function parseIsoDate(iso: string): Date | null {
  if (!iso) return null;
  const parsed = DateTime.make(iso);
  return Option.isSome(parsed) ? DateTime.toDateUtc(parsed.value) : null;
}

function parseLocalDateTimeInput(value: string): {
  readonly date: Date | null;
  readonly skippedByDst: boolean;
} {
  const match = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return { date: null, skippedByDst: false };
  const date = dateFromMs(0);
  date.setFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  date.setHours(Number(match[4]), Number(match[5]), 0, 0);
  if (Number.isNaN(date.getTime())) return { date: null, skippedByDst: false };
  if (toLocalDateTimeInput(date) !== value) return { date: null, skippedByDst: true };
  return { date, skippedByDst: false };
}

function resolveOnceInstant(draft: Pick<BotTriggerDraft, "runAt" | "savedRunAt">): Date | null {
  if (!draft.runAt) return null;
  const { date: parsed } = parseLocalDateTimeInput(draft.runAt);
  if (parsed === null) return null;
  const saved = parseIsoDate(draft.savedRunAt);
  if (saved !== null && toLocalDateTimeInput(saved) === draft.runAt) {
    return saved;
  }
  if (saved !== null) {
    const withSavedOffset = dateFromMs(
      Date.parse(`${draft.runAt}Z`) + saved.getTimezoneOffset() * 60_000,
    );
    if (toLocalDateTimeInput(withSavedOffset) === draft.runAt) return withSavedOffset;
  }
  return parsed;
}

export function validateBotTriggerDraft(
  draft: BotTriggerDraft,
  options?: {
    readonly offersOnce?: boolean | undefined;
    readonly webhookDenial?: string | undefined;
    /** The Bot has full access, so its host refuses a webhook without a signature. */
    readonly requiresSignature?: boolean | undefined;
    readonly nowMs?: number | undefined;
    readonly resolve?: M | undefined;
  },
): string | null {
  const resolve = options?.resolve ?? mSource;
  if (draft.mode === "interval") {
    if (effectiveIntervalMsFromDraft(draft) === null) {
      return resolve(msg("Choose a whole interval between 1 minute and 3,650 days."));
    }
    return null;
  }
  if (draft.mode === "fixed") {
    if (parseTimeOfDay(draft.timeOfDay) === null || draft.weekdays.length === 0) {
      return resolve(msg("Choose a time and at least one day."));
    }
    return null;
  }
  if (draft.mode === "once") {
    if (options?.offersOnce === false) {
      return resolve(
        msg("This environment runs an older version that does not support one-time schedules."),
      );
    }
    if (!draft.runAt) return resolve(msg("Pick a date and time."));
    const { date: parsed, skippedByDst } = parseLocalDateTimeInput(draft.runAt);
    if (skippedByDst) {
      return resolve(msg("That time does not exist in your time zone."));
    }
    if (parsed === null) return resolve(msg("Pick a date and time."));
    const instant = resolveOnceInstant(draft);
    if (instant === null) return resolve(msg("Pick a date and time."));
    const saved = parseIsoDate(draft.savedRunAt);
    const unchangedSaved =
      draft.persisted && saved !== null && toLocalDateTimeInput(saved) === draft.runAt;
    if (options?.nowMs !== undefined && !unchangedSaved && instant.getTime() <= options.nowMs) {
      return resolve(msg("Pick a date and time in the future."));
    }
    return null;
  }
  if (draft.mode === "event") {
    if (eventDelaySecondsFromDraft(draft) === null) {
      return resolve(
        msg(
          "Delay offset must be a whole duration up to 24 hours, or leave it blank for no offset.",
        ),
      );
    }
    const cooldownRaw = (draft.eventCooldownSeconds ?? "").trim();
    if (cooldownRaw) {
      const parsed = Number(cooldownRaw);
      if (
        !Number.isInteger(parsed) ||
        parsed < MIN_EVENT_COOLDOWN_SECONDS ||
        parsed > MAX_EVENT_COOLDOWN_SECONDS
      ) {
        return resolve(
          msg`Cooldown must be whole seconds from ${{ min: MIN_EVENT_COOLDOWN_SECONDS }} to ${{ max: MAX_EVENT_COOLDOWN_SECONDS }}.`,
        );
      }
    }
    return null;
  }
  if (draft.enabled && options?.webhookDenial !== undefined) {
    return options.webhookDenial;
  }
  if (parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes) === undefined) {
    return resolve(
      msg`Enter whole minutes from 1 to ${{ max: MAX_WEBHOOK_DELIVERY_AGE_MINUTES }}, or leave it blank.`,
    );
  }
  const parsedFilters = parseWebhookFilterDrafts(draft.filters, resolve);
  if ("error" in parsedFilters) return parsedFilters.error;
  if (draft.replayKey.trim() && !isWebhookDedupeTemplate(draft.replayKey.trim())) {
    return resolve(msg("Duplicate request key must contain a valid request placeholder."));
  }
  if (draft.coalesceKey.trim() && !isWebhookDedupeTemplate(draft.coalesceKey.trim())) {
    return resolve(msg("Coalesce key must contain a valid request placeholder."));
  }
  const windowValue = draft.coalesceWindowSeconds.trim();
  if (
    windowValue &&
    (!Number.isInteger(Number(windowValue)) ||
      Number(windowValue) < 10 ||
      Number(windowValue) > 3600)
  ) {
    return resolve(msg("Coalesce window must be whole seconds from 10 to 3600."));
  }
  if (draft.signatureEnabled) {
    if (
      !draft.signatureHeader.trim() ||
      (!draft.signatureSecret.trim() && !draft.hasStoredSecret)
    ) {
      return resolve(msg("Enter the signature header and secret."));
    }
  } else if (options?.requiresSignature) {
    // Hosts still let a webhook saved before this rule be turned off.
    const pausesUnsigned =
      draft.savedMode === "webhook" && draft.savedSignatureEnabled !== true && !draft.enabled;
    if (!pausesUnsigned) {
      return resolve(msg("Bots with full access need a signed webhook. Turn on the signature."));
    }
  }
  return null;
}

export function validateDirtyBotTriggerDrafts(
  triggers: ReadonlyArray<BotTriggerDraft>,
  options?: {
    readonly offersOnce?: boolean | undefined;
    readonly webhookDenial?: string | undefined;
    /** The Bot has full access, so its host refuses a webhook without a signature. */
    readonly requiresSignature?: boolean | undefined;
    readonly nowMs?: number | undefined;
    readonly resolve?: M | undefined;
  },
): string | null {
  for (const trigger of triggers) {
    if (!trigger.dirty) continue;
    const error = validateBotTriggerDraft(trigger, {
      ...options,
      offersOnce:
        options?.offersOnce === undefined ? undefined : options.offersOnce || trigger.persisted,
    });
    if (error !== null) return error;
  }
  return null;
}

export type BotTriggerWebhookSignatureResolution =
  | { readonly kind: "ok" }
  | { readonly kind: "preserve"; readonly signature: ScheduledTaskWebhookSignature }
  | { readonly kind: "conflict" };

/**
 * Prevents a stale client draft from silently stripping HMAC signature verification that another
 * device enabled after the draft was opened.
 */
export function resolveBotTriggerWebhookSignatureConflict(
  draft: Pick<
    BotTriggerDraft,
    "persisted" | "mode" | "signatureEnabled" | "savedSignatureEnabled" | "signatureTouched"
  >,
  liveTask?: ScheduledTask | null,
): BotTriggerWebhookSignatureResolution {
  if (!draft.persisted || !liveTask) return { kind: "ok" };
  const liveSignature = liveTask.schedule.type === "webhook" ? liveTask.schedule.signature : null;
  if (liveSignature === null) return { kind: "ok" };
  if (draft.mode !== "webhook") {
    return draft.savedSignatureEnabled === true ? { kind: "ok" } : { kind: "conflict" };
  }
  if (!draft.signatureTouched) {
    return { kind: "preserve", signature: liveSignature };
  }
  if (!draft.signatureEnabled && draft.savedSignatureEnabled !== true) {
    return { kind: "conflict" };
  }
  return { kind: "ok" };
}

export function botTriggerScheduleFromDraft(
  draft: BotTriggerDraft,
  options?: { readonly liveTask?: ScheduledTask | null | undefined },
): ScheduledTaskUpsertSchedule | null {
  if (validateBotTriggerDraft(draft) !== null) return null;
  const signatureResolution = resolveBotTriggerWebhookSignatureConflict(draft, options?.liveTask);
  if (signatureResolution.kind === "conflict") return null;
  if (draft.mode === "interval") {
    const everyMs = effectiveIntervalMsFromDraft(draft);
    if (everyMs === null) return null;
    return { type: "interval", everyMs };
  }
  if (draft.mode === "fixed") {
    const uniqueDays = [...new Set(draft.weekdays)]
      .filter((day) => day >= 0 && day <= 6)
      .sort((a, b) => a - b);
    const everyDay = uniqueDays.length === 0 || uniqueDays.length === 7;
    return {
      type: "fixed_time",
      timeOfDay: draft.timeOfDay.trim(),
      ...(everyDay ? {} : { weekdays: uniqueDays }),
    };
  }
  if (draft.mode === "once") {
    const instant = resolveOnceInstant(draft);
    if (instant === null) return null;
    const saved = parseIsoDate(draft.savedRunAt);
    if (saved !== null && toLocalDateTimeInput(saved) === draft.runAt) {
      return { type: "once", runAt: draft.savedRunAt };
    }
    return { type: "once", runAt: instant.toISOString() };
  }
  if (draft.mode === "event") {
    const delaySeconds = eventDelaySecondsFromDraft(draft);
    if (delaySeconds === null) return null;
    const cooldownRaw = (draft.eventCooldownSeconds ?? "").trim();
    const cooldownSeconds = cooldownRaw ? Number(cooldownRaw) : undefined;
    if (
      cooldownSeconds !== undefined &&
      (!Number.isInteger(cooldownSeconds) ||
        cooldownSeconds < MIN_EVENT_COOLDOWN_SECONDS ||
        cooldownSeconds > MAX_EVENT_COOLDOWN_SECONDS)
    ) {
      return null;
    }
    const eventRef =
      draft.eventName === "git.remote_ref.updated" ? (draft.eventRef ?? "").trim() : "";
    return {
      type: "event",
      event: draft.eventName ?? "host.disk.low",
      ...(eventRef ? { ref: eventRef } : {}),
      ...(cooldownSeconds !== undefined ? { cooldownSeconds } : {}),
      ...(delaySeconds > 0 ? { delaySeconds } : {}),
    };
  }
  const maxDeliveryAgeMinutes = parseMaxDeliveryAge(draft.maxDeliveryAgeMinutes);
  if (maxDeliveryAgeMinutes === undefined) return null;
  const parsedFilters = parseWebhookFilterDrafts(draft.filters);
  if (!("filters" in parsedFilters)) return null;
  const replayKey = draft.replayKey.trim();
  const coalesceKey = draft.coalesceKey.trim();
  const coalesceWindowRaw = draft.coalesceWindowSeconds.trim();
  const coalesceWindowSeconds = coalesceWindowRaw ? Number(coalesceWindowRaw) : undefined;
  const signatureHeader = draft.signatureHeader.trim();
  const signatureSecret = draft.signatureSecret.trim();
  const savedSignatureEnabled = draft.savedSignatureEnabled === true;
  const savedSignatureHeader = (
    draft.savedSignatureHeader ?? BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureHeader
  ).trim();
  const savedSignatureEncoding =
    draft.savedSignatureEncoding ?? BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureEncoding;
  const savedSignaturePrefix =
    draft.savedSignaturePrefix ?? BOT_WEBHOOK_SIGNATURE_DEFAULTS.signaturePrefix;
  // Omit untouched webhook fields so server merges atomically against live stored values,
  // even when another device updates signature/filters/dedupe/maxDeliveryAgeMinutes between
  // save and dispatch. Explicitly clear only fields the user actually edited.
  const signatureChanged =
    draft.signatureEnabled !== savedSignatureEnabled ||
    (draft.signatureEnabled &&
      (signatureSecret.length > 0 ||
        signatureHeader !== savedSignatureHeader ||
        draft.signatureEncoding !== savedSignatureEncoding ||
        draft.signaturePrefix !== savedSignaturePrefix));
  const maxDeliveryAgeChanged =
    draft.maxDeliveryAgeMinutes.trim() !== (draft.savedMaxDeliveryAgeMinutes ?? "").trim();
  const dedupeChanged =
    replayKey !== (draft.savedReplayKey ?? "").trim() ||
    coalesceKey !== (draft.savedCoalesceKey ?? "").trim() ||
    coalesceWindowRaw !== (draft.savedCoalesceWindowSeconds ?? "").trim();
  const filtersChanged = webhookFilterDraftsChanged(draft.savedFilters, draft.filters);
  return {
    type: "webhook",
    ...(signatureChanged
      ? {
          signature: draft.signatureEnabled
            ? {
                header: signatureHeader,
                encoding: draft.signatureEncoding,
                prefix: draft.signaturePrefix,
                ...(signatureSecret ? { secret: signatureSecret } : {}),
              }
            : null,
        }
      : {}),
    ...(maxDeliveryAgeChanged ? { maxDeliveryAgeMinutes } : {}),
    ...(dedupeChanged
      ? {
          dedupe:
            replayKey || coalesceKey || coalesceWindowSeconds !== undefined
              ? {
                  ...(replayKey ? { replayKey } : {}),
                  ...(coalesceKey ? { coalesceKey } : {}),
                  ...(coalesceWindowSeconds === undefined ? {} : { coalesceWindowSeconds }),
                }
              : {},
        }
      : {}),
    ...(filtersChanged ? { filters: parsedFilters.filters } : {}),
  };
}

function resolveZone(timeZone: string | undefined): DateTime.TimeZone {
  if (timeZone) {
    const named = DateTime.zoneMakeNamed(timeZone);
    if (Option.isSome(named)) return named.value;
  }
  return DateTime.zoneMakeLocal();
}

function formatClockTime(
  hour: number,
  minute: number,
  locale: string,
  timestampFormat: TimestampFormat,
): string {
  const ref = dateFromMs(Date.UTC(2024, 0, 7, hour, minute, 0, 0));
  return new Intl.DateTimeFormat(locale, {
    hour: timestampFormat === "24-hour" ? "2-digit" : "numeric",
    minute: "2-digit",
    hour12:
      timestampFormat === "24-hour" ? false : timestampFormat === "12-hour" ? true : undefined,
    timeZone: "UTC",
  }).format(ref);
}

function formatDateWithTime(
  date: Date,
  locale: string,
  timestampFormat: TimestampFormat,
  timeZone?: string,
): string {
  const options: Intl.DateTimeFormatOptions = {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: timestampFormat === "24-hour" ? "2-digit" : "numeric",
    minute: "2-digit",
    hour12:
      timestampFormat === "24-hour" ? false : timestampFormat === "12-hour" ? true : undefined,
    ...(timeZone ? { timeZone } : {}),
  };
  try {
    return new Intl.DateTimeFormat(locale, options).format(date);
  } catch {
    return new Intl.DateTimeFormat(locale, { ...options, timeZone: undefined }).format(date);
  }
}

function shortWeekday(day: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    dateFromMs(Date.UTC(2024, 0, 7 + day)),
  );
}

function formatBotIntervalAmount(
  amount: number,
  unit: BotIntervalUnit,
  resolve: M = mSource,
): string {
  if (unit === "minutes") {
    return resolve(
      msg`${plural({ count: amount }, { one: part`${{ count: amount }} minute`, other: part`${{ count: amount }} minutes` })}`,
    );
  }
  if (unit === "hours") {
    return resolve(
      msg`${plural({ count: amount }, { one: part`${{ count: amount }} hour`, other: part`${{ count: amount }} hours` })}`,
    );
  }
  return resolve(
    msg`${plural({ count: amount }, { one: part`${{ count: amount }} day`, other: part`${{ count: amount }} days` })}`,
  );
}

function formatBotIntervalMs(everyMs: number, resolve: M = mSource): string {
  if (everyMs > 0 && everyMs % 86_400_000 === 0) {
    return formatBotIntervalAmount(everyMs / 86_400_000, "days", resolve);
  }
  if (everyMs > 0 && everyMs % 3_600_000 === 0) {
    return formatBotIntervalAmount(everyMs / 3_600_000, "hours", resolve);
  }
  if (everyMs > 0 && everyMs % 60_000 === 0) {
    return formatBotIntervalAmount(everyMs / 60_000, "minutes", resolve);
  }
  const seconds = Math.max(1, Math.round(everyMs / 1_000));
  return resolve(
    msg`${plural({ count: seconds }, { one: part`${{ count: seconds }} second`, other: part`${{ count: seconds }} seconds` })}`,
  );
}

export function formatBotIntervalSummary(everyMs: number, resolve: M = mSource): string {
  const every = formatBotIntervalMs(Math.max(everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS), resolve);
  return resolve(msg`Every ${{ every }}`);
}

export interface BotTriggerForecast {
  readonly runs: ReadonlyArray<Date>;
  readonly summary: string;
  readonly cadenceHint: string;
  readonly error: string | null;
}

export function computeBotTriggerForecast(
  draft: BotTriggerDraft,
  options: {
    readonly nowMs: number;
    readonly timeZone?: string | undefined;
    readonly count?: number | undefined;
    readonly locale?: string | undefined;
    readonly timestampFormat?: TimestampFormat | undefined;
    readonly offersOnce?: boolean | undefined;
    readonly webhookDenial?: string | undefined;
    /** The Bot has full access, so its host refuses a webhook without a signature. */
    readonly requiresSignature?: boolean | undefined;
    readonly persistedNextRunAt?: string | null | undefined;
    readonly resolve?: M | undefined;
  },
): BotTriggerForecast {
  const resolve = options.resolve ?? mSource;
  const locale = options.locale ?? "en-US";
  const timestampFormat = options.timestampFormat ?? "locale";
  const count = options.count ?? 3;
  const error = validateBotTriggerDraft(draft, {
    offersOnce: options.offersOnce,
    webhookDenial: options.webhookDenial,
    requiresSignature: options.requiresSignature,
    nowMs: options.nowMs,
    resolve,
  });

  if (draft.mode === "interval") {
    const everyMs = effectiveIntervalMsFromDraft(draft);
    if (error !== null || everyMs === null) {
      return { runs: [], summary: resolve(msg("Interval")), cadenceHint: "", error };
    }
    const summary = formatBotIntervalSummary(everyMs, resolve);
    const intervalUnchanged =
      draft.persisted &&
      draft.savedEveryMs != null &&
      everyMs === draft.savedEveryMs &&
      draft.enabled &&
      draft.savedEnabled !== false;
    const rawPersistedNext =
      options.persistedNextRunAt !== undefined
        ? (options.persistedNextRunAt ?? "")
        : (draft.savedNextRunAt ?? "");
    const persistedNextRun = intervalUnchanged ? parseIsoDate(rawPersistedNext) : null;
    const runs =
      persistedNextRun !== null && persistedNextRun.getTime() >= options.nowMs
        ? Array.from({ length: count }, (_, index) =>
            dateFromMs(persistedNextRun.getTime() + index * everyMs),
          )
        : Array.from({ length: count }, (_, index) =>
            dateFromMs(options.nowMs + (index + 1) * everyMs),
          );
    const dayMs = 86_400_000;
    const cadenceHint =
      dayMs % everyMs === 0
        ? resolve(msg`${{ count: dayMs / everyMs }} per day`)
        : everyMs > dayMs
          ? summary
          : resolve(msg`≈ ${{ count: (dayMs / everyMs).toFixed(1) }} per day`);
    return { runs, summary, cadenceHint, error: null };
  }

  if (draft.mode === "fixed") {
    const time = parseTimeOfDay(draft.timeOfDay);
    const uniqueDays = [...new Set(draft.weekdays)]
      .filter((day) => day >= 0 && day <= 6)
      .sort((a, b) => a - b);
    if (error !== null || time === null || uniqueDays.length === 0) {
      return { runs: [], summary: resolve(msg("At a time")), cadenceHint: "", error };
    }
    const timeText = formatClockTime(time.hour, time.minute, locale, timestampFormat);
    const isDaily = uniqueDays.length === 7;
    const isWeekdays = uniqueDays.length === 5 && uniqueDays.every((day) => day >= 1 && day <= 5);
    const summary = isDaily
      ? resolve(msg`Daily at ${{ time: timeText }}`)
      : isWeekdays
        ? resolve(msg`Weekdays at ${{ time: timeText }}`)
        : resolve(
            msg`${{ days: uniqueDays.map((day) => shortWeekday(day, locale)).join(", ") }} at ${{ time: timeText }}`,
          );
    const zone = resolveZone(options.timeZone);
    const schedule = {
      type: "fixed_time",
      timeOfDay: draft.timeOfDay,
      weekdays: uniqueDays,
    } as const;
    const runs: Date[] = [];
    let cursor: DateTime.DateTime = DateTime.setZone(DateTime.makeUnsafe(options.nowMs), zone);
    for (let index = 0; index < count; index += 1) {
      const next = nextScheduledRunAt(schedule, cursor);
      if (next === null) break;
      runs.push(DateTime.toDateUtc(next));
      cursor = next;
    }
    const cadenceHint = resolve(msg`${{ count: uniqueDays.length }} per week`);
    return { runs, summary, cadenceHint, error: null };
  }

  if (draft.mode === "once") {
    const instant = resolveOnceInstant(draft);
    if (error !== null || instant === null) {
      return { runs: [], summary: resolve(msg("Once")), cadenceHint: "", error };
    }
    const formatted = formatDateWithTime(instant, locale, timestampFormat);
    return {
      runs: instant.getTime() > options.nowMs ? [instant] : [],
      summary: resolve(msg`Once · ${{ when: formatted }}`),
      cadenceHint: resolve(msg("One run")),
      error: null,
    };
  }

  if (draft.mode === "event") {
    const event = draft.eventName ?? "host.disk.low";
    const delaySeconds = eventDelaySecondsFromDraft(draft);
    if (delaySeconds !== null && delaySeconds > 0) {
      const delay = formatBotEventDelay(delaySeconds, resolve);
      return {
        runs: [],
        summary: resolve(msg`On event · ${{ event }} (+${{ delay }})`),
        cadenceHint: resolve(msg`Runs ${{ delay }} after this Ultra event fires`),
        error,
      };
    }
    return {
      runs: [],
      summary: resolve(msg`On event · ${{ event }}`),
      cadenceHint: resolve(msg("Runs when this Ultra event fires")),
      error,
    };
  }

  return {
    runs: [],
    summary: resolve(msg("On webhook request")),
    cadenceHint: resolve(msg("Runs when a request arrives")),
    error,
  };
}

const DAY_MS = 86_400_000;

function calendarDayKey(date: Date, timeZone?: string): number {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        timeZone,
      }).formatToParts(date);
      const year = Number(parts.find((entry) => entry.type === "year")?.value);
      const month = Number(parts.find((entry) => entry.type === "month")?.value);
      const day = Number(parts.find((entry) => entry.type === "day")?.value);
      if (Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)) {
        return Date.UTC(year, month - 1, day) / DAY_MS;
      }
    } catch {
      // Fall back to device-local calendar day below.
    }
  }
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

export function botTriggerNeedsSecondPrecision(
  draft: Pick<
    BotTriggerDraft,
    | "mode"
    | "intervalAmount"
    | "intervalUnit"
    | "preservedEveryMs"
    | "legacySubMinuteInterval"
    | "savedNextRunAt"
  >,
  persistedNextRunAt?: string | null,
): boolean {
  if (draft.mode !== "interval") return false;
  if (hasPreservedInterval(draft) || draft.legacySubMinuteInterval) return true;
  const rawNext =
    persistedNextRunAt !== undefined ? (persistedNextRunAt ?? "") : (draft.savedNextRunAt ?? "");
  const parsed = parseIsoDate(rawNext);
  return parsed !== null && parsed.getSeconds() !== 0;
}

export function formatBotTriggerForecastSlot(
  date: Date,
  options: {
    readonly nowMs: number;
    readonly locale?: string | undefined;
    readonly timestampFormat?: TimestampFormat | undefined;
    readonly timeZone?: string | undefined;
    readonly showSeconds?: boolean | undefined;
    readonly resolve?: M | undefined;
  },
): { readonly time: string; readonly day: string } {
  const resolve = options.resolve ?? mSource;
  const locale = options.locale ?? "en-US";
  const timestampFormat = options.timestampFormat ?? "locale";
  const timeZone = options.timeZone;
  const showSeconds = options.showSeconds === true;
  const timeOptions: Intl.DateTimeFormatOptions = {
    hour: timestampFormat === "24-hour" ? "2-digit" : "numeric",
    minute: "2-digit",
    ...(showSeconds ? { second: "2-digit" } : {}),
    hour12:
      timestampFormat === "24-hour" ? false : timestampFormat === "12-hour" ? true : undefined,
    ...(timeZone ? { timeZone } : {}),
  };
  let time: string;
  try {
    time = new Intl.DateTimeFormat(locale, timeOptions).format(date);
  } catch {
    time = new Intl.DateTimeFormat(locale, { ...timeOptions, timeZone: undefined }).format(date);
  }

  const deltaDays =
    calendarDayKey(date, timeZone) - calendarDayKey(dateFromMs(options.nowMs), timeZone);
  if (deltaDays === 0) return { time, day: resolve(msg("Today")) };
  if (deltaDays === 1) return { time, day: resolve(msg("Tomorrow")) };
  const dateOptions: Intl.DateTimeFormatOptions = {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(timeZone ? { timeZone } : {}),
  };
  let day: string;
  try {
    day = new Intl.DateTimeFormat(locale, dateOptions).format(date);
  } catch {
    day = new Intl.DateTimeFormat(locale, { ...dateOptions, timeZone: undefined }).format(date);
  }
  return { time, day };
}

export interface BotTriggerPreviewSlot {
  readonly key: string;
  readonly date: Date;
  readonly time: string;
  readonly day: string;
}

export type BotTriggerPreviewKind = "error" | "paused" | "webhook" | "runs" | "elapsed";

export interface BotTriggerActivePreview {
  readonly forecast: BotTriggerForecast;
  readonly kind: BotTriggerPreviewKind;
  readonly displayZone: string | undefined;
  readonly zoneLabel: string | undefined;
  readonly showSeconds: boolean;
  readonly heading: string;
  readonly pausedMessage: string;
  readonly elapsedMessage: string;
  readonly slots: ReadonlyArray<BotTriggerPreviewSlot>;
}

/**
 * Shared full-precision active preview model for Web, Mobile RN, and Mobile Nitro.
 * Preserves seconds on legacy sub-minute / 90s intervals, formats fixed-time runs in the
 * host time zone with its label, and distinguishes elapsed one-time triggers from upcoming runs.
 */
export function computeBotTriggerActivePreview(
  draft: BotTriggerDraft,
  options: {
    readonly nowMs: number;
    readonly botEnabled: boolean;
    readonly timeZone?: string | undefined;
    readonly count?: number;
    readonly locale?: string | undefined;
    readonly timestampFormat?: TimestampFormat | undefined;
    readonly offersOnce?: boolean | undefined;
    readonly webhookDenial?: string | undefined;
    /** The Bot has full access, so its host refuses a webhook without a signature. */
    readonly requiresSignature?: boolean | undefined;
    readonly persistedNextRunAt?: string | null | undefined;
    readonly resolve?: M | undefined;
  },
): BotTriggerActivePreview {
  const resolve = options.resolve ?? mSource;
  const forecast = computeBotTriggerForecast(draft, {
    nowMs: options.nowMs,
    timeZone: options.timeZone,
    count: options.count ?? 3,
    locale: options.locale,
    timestampFormat: options.timestampFormat,
    offersOnce: options.offersOnce,
    webhookDenial: options.webhookDenial,
    requiresSignature: options.requiresSignature,
    persistedNextRunAt: options.persistedNextRunAt,
    resolve,
  });
  const displayZone = draft.mode === "fixed" ? options.timeZone : undefined;
  const zoneLabel =
    draft.mode === "fixed"
      ? scheduleTimeZoneLabel(options.timeZone, forecast.runs[0]?.toISOString())
      : undefined;
  const showSeconds = forecast.runs.some((runDate) => runDate.getSeconds() !== 0);
  const slots: ReadonlyArray<BotTriggerPreviewSlot> = forecast.runs.map((date) => ({
    key: date.toISOString(),
    date,
    ...formatBotTriggerForecastSlot(date, {
      nowMs: options.nowMs,
      locale: options.locale,
      timestampFormat: options.timestampFormat,
      timeZone: displayZone,
      showSeconds,
      resolve,
    }),
  }));
  const kind: BotTriggerPreviewKind =
    forecast.error !== null
      ? "error"
      : !options.botEnabled || !draft.enabled
        ? "paused"
        : draft.mode === "webhook" || draft.mode === "event"
          ? "webhook"
          : slots.length > 0
            ? "runs"
            : "elapsed";
  const heading = slots.length === 1 ? resolve(msg("Next run")) : resolve(msg("Next 3 runs"));
  const pausedMessage = !options.botEnabled
    ? resolve(msg("Bot is paused. This trigger will be saved without starting any runs."))
    : resolve(msg("Trigger is paused. It will stay saved without starting any runs."));
  const elapsedMessage = resolve(
    msg("Scheduled time has passed. Pick a future time to run it again."),
  );
  return {
    forecast,
    kind,
    displayZone,
    zoneLabel,
    showSeconds,
    heading,
    pausedMessage,
    elapsedMessage,
    slots,
  };
}

export function resolveBotTriggerTitle(
  draft: BotTriggerDraft,
  siblings: ReadonlyArray<BotTriggerDraft>,
  options: {
    readonly nowMs: number;
    readonly timeZone?: string | undefined;
    readonly locale?: string;
    readonly timestampFormat?: TimestampFormat;
    readonly resolve?: M;
  },
): string {
  const custom = draft.name.trim();
  if (custom.length > 0) return custom;
  const base =
    computeBotTriggerForecast(draft, { ...options, count: 1 }).summary.trim() || "Trigger";
  // Reserve every explicit sibling title up front so earlier unnamed siblings never collide
  // with an explicit name that appears later in the list.
  const used = new Set<string>();
  for (const sibling of siblings) {
    if (sibling.id === draft.id) continue;
    const siblingCustom = sibling.name.trim();
    if (siblingCustom.length > 0) used.add(siblingCustom.toLowerCase());
  }
  for (const sibling of siblings) {
    if (sibling.id === draft.id) break;
    if (sibling.name.trim().length > 0) continue;
    const siblingBase =
      computeBotTriggerForecast(sibling, { ...options, count: 1 }).summary.trim() || "Trigger";
    let candidate = siblingBase;
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${siblingBase} (${suffix})`;
      suffix += 1;
    }
    used.add(candidate.toLowerCase());
  }
  let resolved = base;
  let suffix = 2;
  while (used.has(resolved.toLowerCase())) {
    resolved = `${base} (${suffix})`;
    suffix += 1;
  }
  return resolved;
}

export function buildBotTriggerUpsertInput(params: {
  readonly bot: UltraBot;
  readonly draft: BotTriggerDraft;
  readonly title: string;
  readonly creationSource: OrchestrationV2CreationSource;
  readonly offersThreadModes?: boolean;
  readonly runtimeMode?: RuntimeMode;
  readonly liveTask?: ScheduledTask | null | undefined;
}): ScheduledTaskUpsertInput | null {
  const schedule = botTriggerScheduleFromDraft(params.draft, { liveTask: params.liveTask });
  if (schedule === null) return null;
  const title = params.title.trim();
  if (title.length === 0) return null;
  return {
    id: params.draft.id,
    ...(params.draft.persisted ? { requireExisting: true } : {}),
    botId: params.bot.id,
    title,
    prompt: params.draft.assignment.trim(),
    enabled: params.draft.enabled,
    schedule,
    projectId: params.bot.projectId,
    threadId: null,
    ...(params.offersThreadModes ? { threadMode: params.bot.threadMode } : {}),
    workspaceStrategy: { type: "root" },
    modelSelection: params.bot.modelSelection,
    runtimeMode: params.runtimeMode ?? params.bot.runtimeMode,
    interactionMode: params.bot.interactionMode,
    creationSource: params.creationSource,
  };
}

/**
 * Reconciles a trigger draft immediately after its upsert succeeds (including during a partial
 * Bot save where a sibling trigger failed), preserving baselines like `savedRunAt` so a retry
 * after the scheduled time never fails validation on already-saved clean triggers.
 */
export function reconcileSavedBotTriggerDraft(
  draft: BotTriggerDraft,
  savedSchedule?: ScheduledTaskUpsertSchedule,
  savedTitle?: string,
): BotTriggerDraft {
  const nextName = savedTitle?.trim() || draft.name;
  const nextSavedRunAt =
    draft.mode === "once"
      ? savedSchedule?.type === "once"
        ? savedSchedule.runAt
        : (resolveOnceInstant(draft)?.toISOString() ?? draft.savedRunAt)
      : "";
  const nextEveryMs =
    draft.mode === "interval"
      ? savedSchedule?.type === "interval"
        ? Math.max(savedSchedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS)
        : effectiveIntervalMsFromDraft(draft)
      : null;
  const intervalChanged =
    draft.mode === "interval" &&
    (nextEveryMs !== draft.savedEveryMs || draft.enabled !== draft.savedEnabled);
  const nextPreservedEveryMs =
    draft.mode === "interval" &&
    nextEveryMs !== null &&
    nextEveryMs >= MIN_SCHEDULED_TASK_INTERVAL_MS &&
    nextEveryMs % 60_000 !== 0
      ? nextEveryMs
      : null;
  const nextWebhookState =
    draft.mode === "webhook" && savedSchedule?.type === "webhook"
      ? savedSchedule.signature === undefined
        ? {
            hasStoredSecret: draft.hasStoredSecret,
            savedSignatureEnabled: draft.savedSignatureEnabled === true,
            savedSignatureHeader:
              draft.savedSignatureHeader ?? BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureHeader,
            savedSignatureEncoding:
              draft.savedSignatureEncoding ?? BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureEncoding,
            savedSignaturePrefix:
              draft.savedSignaturePrefix ?? BOT_WEBHOOK_SIGNATURE_DEFAULTS.signaturePrefix,
          }
        : savedSchedule.signature !== null
          ? {
              signatureEnabled: true,
              signatureHeader: savedSchedule.signature.header,
              signatureEncoding: savedSchedule.signature.encoding,
              signaturePrefix: savedSchedule.signature.prefix,
              hasStoredSecret: true,
              savedSignatureEnabled: true,
              savedSignatureHeader: savedSchedule.signature.header,
              savedSignatureEncoding: savedSchedule.signature.encoding,
              savedSignaturePrefix: savedSchedule.signature.prefix,
            }
          : {
              signatureEnabled: false,
              hasStoredSecret: false,
              savedSignatureEnabled: false,
              savedSignatureHeader: BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureHeader,
              savedSignatureEncoding: BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureEncoding,
              savedSignaturePrefix: BOT_WEBHOOK_SIGNATURE_DEFAULTS.signaturePrefix,
            }
      : {
          hasStoredSecret:
            draft.mode === "webhook" &&
            draft.signatureEnabled &&
            (draft.hasStoredSecret || draft.signatureSecret.trim() !== ""),
          savedSignatureEnabled: draft.mode === "webhook" && draft.signatureEnabled,
          savedSignatureHeader:
            draft.mode === "webhook" && draft.signatureEnabled
              ? draft.signatureHeader.trim()
              : BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureHeader,
          savedSignatureEncoding:
            draft.mode === "webhook" && draft.signatureEnabled
              ? draft.signatureEncoding
              : BOT_WEBHOOK_SIGNATURE_DEFAULTS.signatureEncoding,
          savedSignaturePrefix:
            draft.mode === "webhook" && draft.signatureEnabled
              ? draft.signaturePrefix
              : BOT_WEBHOOK_SIGNATURE_DEFAULTS.signaturePrefix,
        };
  return {
    ...draft,
    name: nextName,
    persisted: true,
    dirty: false,
    savedMode: draft.mode,
    savedEnabled: draft.enabled,
    savedRunAt: nextSavedRunAt,
    savedEveryMs: nextEveryMs,
    preservedEveryMs: nextPreservedEveryMs,
    legacySubMinuteInterval: false,
    savedNextRunAt: intervalChanged ? null : (draft.savedNextRunAt ?? null),
    ...nextWebhookState,
    signatureTouched: false,
    signatureSecret: "",
    savedMaxDeliveryAgeMinutes: draft.mode === "webhook" ? draft.maxDeliveryAgeMinutes.trim() : "",
    savedReplayKey: draft.mode === "webhook" ? draft.replayKey.trim() : "",
    savedCoalesceKey: draft.mode === "webhook" ? draft.coalesceKey.trim() : "",
    savedCoalesceWindowSeconds: draft.mode === "webhook" ? draft.coalesceWindowSeconds.trim() : "",
    savedFilters: draft.filters,
  };
}

export interface BotTriggerSaveFailure {
  readonly triggerId: ScheduledTaskId;
  readonly title: string;
  readonly action: "upsert" | "delete";
  readonly message: string;
}

export interface BotSaveExecutionResult {
  /** True only when `saveBot` ran and succeeded during this attempt. */
  readonly botSaved: boolean;
  /** True when the Bot exists on the server after this attempt (prior existence or newly created). */
  readonly botPersisted?: boolean;
  readonly botError: string | null;
  readonly savedTriggerIds: ReadonlyArray<ScheduledTaskId>;
  readonly deletedTriggerIds: ReadonlyArray<ScheduledTaskId>;
  readonly failures: ReadonlyArray<BotTriggerSaveFailure>;
}

export type BotOperationOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string };

/**
 * Hosts refuse full access while a webhook is unsigned, so `raisesToFullAccess` sends triggers
 * first and keeps the Bot unsaved when one fails; `botError` can then come with saved triggers.
 * Callers must apply the saved and deleted ids so a retry never repeats what already succeeded.
 */
export async function executeBotSave(params: {
  readonly botPersisted: boolean;
  readonly botDirty: boolean;
  readonly raisesToFullAccess?: boolean | undefined;
  readonly saveBot: (create: boolean) => Promise<BotOperationOutcome>;
  readonly triggers: ReadonlyArray<{
    readonly draft: BotTriggerDraft;
    readonly title: string;
    readonly input: ScheduledTaskUpsertInput;
  }>;
  readonly removedTriggers: ReadonlyArray<{
    readonly id: ScheduledTaskId;
    readonly title: string;
  }>;
  readonly upsertTrigger: (input: ScheduledTaskUpsertInput) => Promise<BotOperationOutcome>;
  readonly deleteTrigger: (id: ScheduledTaskId) => Promise<BotOperationOutcome>;
}): Promise<BotSaveExecutionResult> {
  const savedTriggerIds: ScheduledTaskId[] = [];
  const deletedTriggerIds: ScheduledTaskId[] = [];
  const failures: BotTriggerSaveFailure[] = [];

  const saveTriggers = async () => {
    for (const item of params.triggers) {
      if (!item.draft.dirty) continue;
      const outcome = await params.upsertTrigger(item.input);
      if (outcome.ok) savedTriggerIds.push(item.draft.id);
      else {
        failures.push({
          triggerId: item.draft.id,
          title: item.title,
          action: "upsert",
          message: outcome.error,
        });
      }
    }
    for (const removed of params.removedTriggers) {
      const outcome = await params.deleteTrigger(removed.id);
      if (outcome.ok) deletedTriggerIds.push(removed.id);
      else {
        failures.push({
          triggerId: removed.id,
          title: removed.title,
          action: "delete",
          message: outcome.error,
        });
      }
    }
  };
  const result = (botSaved: boolean, botError: string | null): BotSaveExecutionResult => ({
    botSaved,
    botPersisted: params.botPersisted || botSaved,
    botError,
    savedTriggerIds,
    deletedTriggerIds,
    failures,
  });

  const savesBot = !params.botPersisted || params.botDirty;
  const triggersFirst = params.raisesToFullAccess === true && params.botPersisted && savesBot;
  if (triggersFirst) {
    await saveTriggers();
    const [failure] = failures;
    if (failure) return result(false, failure.message);
  }
  if (savesBot) {
    const outcome = await params.saveBot(!params.botPersisted);
    if (!outcome.ok) return result(false, outcome.error);
  }
  if (!triggersFirst) await saveTriggers();
  return result(savesBot, null);
}

/** Whether saving `next` over an existing Bot is what gives it full access. */
export const raisesBotToFullAccess = (
  saved: Pick<UltraBot, "runtimeMode"> | null | undefined,
  next: Pick<UltraBot, "runtimeMode">,
): boolean =>
  saved != null && saved.runtimeMode !== "full-access" && next.runtimeMode === "full-access";
