import {
  normalizeBotSkills,
  readBotCloudMode,
  readBotSkills,
  type UltraBotWithFeatures,
} from "@t3tools/client-runtime/bot-editor";
import {
  computeBotTriggerForecast,
  intervalFromEveryMs,
  intervalMinutesFromDraft,
  reconcileSavedBotTriggerDraft,
  type BotSaveExecutionResult,
  type BotTriggerDraft,
  type BotTriggerForecast,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  dedupeProviderSkillsByName,
  isProviderSkillUserInvocable,
  resolveProviderSkillsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import type {
  ModelSelection,
  ScheduledTask,
  ScheduledTaskId,
  ScheduledTaskUpsertSchedule,
  ServerConfig,
  ServerProviderSkill,
  UltraBot,
} from "@t3tools/contracts";
import { mFallback, msg, part, plural } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

const DAY_MS = 24 * 60 * 60_000;

export interface RemovedBotTrigger {
  readonly id: ScheduledTaskId;
  readonly title: string;
}

export function botTriggerDraftSignature(trigger: BotTriggerDraft): string {
  return JSON.stringify([
    trigger.id,
    trigger.persisted,
    trigger.name,
    trigger.assignment,
    trigger.enabled,
    trigger.mode,
    trigger.intervalAmount,
    trigger.intervalUnit,
    trigger.timeOfDay,
    [...trigger.weekdays].sort((a, b) => a - b),
    trigger.runAt,
    trigger.savedRunAt,
    trigger.signatureEnabled,
    trigger.signatureHeader,
    trigger.signatureEncoding,
    trigger.signaturePrefix,
    trigger.signatureSecret,
    trigger.hasStoredSecret,
    trigger.maxDeliveryAgeMinutes,
    trigger.replayKey,
    trigger.coalesceKey,
    trigger.coalesceWindowSeconds,
    trigger.filters.map(({ path, op, value }) => [path, op, value]),
  ]);
}

function normalizedBotSignature(bot: UltraBotWithFeatures): string {
  return JSON.stringify([
    bot.id,
    bot.name,
    bot.instructions,
    bot.description,
    bot.enabled,
    bot.projectId,
    bot.modelSelection.instanceId,
    bot.modelSelection.model,
    [...(bot.modelSelection.options ?? [])]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((option) => [option.id, option.value]),
    bot.runtimeMode,
    bot.interactionMode,
    bot.threadMode,
    bot.scheduling,
    bot.limitMinutes,
    normalizeBotSkills(readBotSkills(bot)),
    readBotCloudMode(bot) ?? null,
  ]);
}

export function isBotFieldsDirty(
  baseline: UltraBot | null | undefined,
  candidate: UltraBotWithFeatures,
): boolean {
  if (!baseline) return true;
  return normalizedBotSignature(baseline) !== normalizedBotSignature(candidate);
}

function calendarDayIndex(date: Date, timeZone?: string): number {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(date);
      const year = Number(parts.find((p) => p.type === "year")?.value);
      const month = Number(parts.find((p) => p.type === "month")?.value);
      const day = Number(parts.find((p) => p.type === "day")?.value);
      if (Number.isInteger(year) && Number.isInteger(month) && Number.isInteger(day)) {
        return Date.UTC(year, month - 1, day) / DAY_MS;
      }
    } catch {
      // Fall back to local calendar day below.
    }
  }
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

export function formatBotForecastSlot(
  date: Date,
  nowMs: number,
  locale: string,
  timeZone?: string,
  resolve: MessageResolver = mFallback,
): { readonly time: string; readonly day: string } {
  const timeOptions: Intl.DateTimeFormatOptions = {
    hour: "numeric",
    minute: "2-digit",
    ...(timeZone ? { timeZone } : {}),
  };
  const dateOptions: Intl.DateTimeFormatOptions = {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(timeZone ? { timeZone } : {}),
  };
  let time: string;
  let formattedDate: string;
  try {
    time = new Intl.DateTimeFormat(locale, timeOptions).format(date);
    formattedDate = new Intl.DateTimeFormat(locale, dateOptions).format(date);
  } catch {
    time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(date);
    formattedDate = new Intl.DateTimeFormat(locale, {
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(date);
  }
  const deltaDays = calendarDayIndex(date, timeZone) - calendarDayIndex(new Date(nowMs), timeZone);
  const day =
    deltaDays === 0
      ? resolve(msg("Today"))
      : deltaDays === 1
        ? resolve(msg("Tomorrow"))
        : formattedDate;
  return { time, day };
}

export function formatBotTriggerDetail(params: {
  readonly trigger: BotTriggerDraft;
  readonly forecast: BotTriggerForecast;
  readonly botEnabled: boolean;
  readonly nowMs: number;
  readonly locale: string;
  readonly timeZone?: string | undefined;
  readonly resolve?: MessageResolver;
}): string {
  const resolve = params.resolve ?? mFallback;
  const active = params.botEnabled && params.trigger.enabled;
  if (params.forecast.error) return params.forecast.error;
  if (params.trigger.mode === "webhook") {
    return active
      ? resolve(msg("Webhook · When a request arrives"))
      : resolve(msg("Webhook · Paused"));
  }
  const hasCustomName = params.trigger.name.trim().length > 0;
  const firstRun = params.forecast.runs[0];
  let status: string;
  if (!active) {
    status = resolve(msg("Paused"));
  } else if (firstRun) {
    const slot = formatBotForecastSlot(
      firstRun,
      params.nowMs,
      params.locale,
      params.trigger.mode === "fixed" ? params.timeZone : undefined,
      resolve,
    );
    status = resolve(msg`Next run ${{ day: slot.day }} at ${{ time: slot.time }}`);
  } else {
    status = params.forecast.cadenceHint || resolve(msg("Scheduled"));
  }
  return hasCustomName
    ? resolve(msg`${{ summary: params.forecast.summary }} · ${{ status }}`)
    : status;
}

export function normalizeFriendlyBotTrigger(trigger: BotTriggerDraft): BotTriggerDraft {
  if (trigger.mode !== "interval") return trigger;
  const minutes = intervalMinutesFromDraft(trigger);
  if (minutes === null) return trigger;
  const friendly = intervalFromEveryMs(minutes * 60_000);
  if (friendly.amount === trigger.intervalAmount && friendly.unit === trigger.intervalUnit) {
    return trigger;
  }
  return {
    ...trigger,
    intervalAmount: friendly.amount,
    intervalUnit: friendly.unit,
  };
}

/**
 * Mobile has no webhook signing editor, so a stale draft must always inherit the server's
 * current signature (preventing silent downgrade to `signature: null`) and any untouched
 * advanced webhook fields updated on another client.
 */
export function mergeLiveWebhookFields(
  trigger: BotTriggerDraft,
  liveTask: ScheduledTask | undefined,
  baseline?: BotTriggerDraft | undefined,
): BotTriggerDraft {
  if (trigger.mode !== "webhook" || liveTask?.schedule.type !== "webhook") return trigger;
  const liveSchedule = liveTask.schedule;
  const liveMaxAge =
    liveSchedule.maxDeliveryAgeMinutes == null ? "" : String(liveSchedule.maxDeliveryAgeMinutes);
  const liveReplayKey = liveSchedule.dedupe?.replayKey ?? "";
  const liveCoalesceKey = liveSchedule.dedupe?.coalesceKey ?? "";
  const liveCoalesceWindow =
    liveSchedule.dedupe?.coalesceWindowSeconds === undefined
      ? ""
      : String(liveSchedule.dedupe.coalesceWindowSeconds);
  return {
    ...trigger,
    ...(liveSchedule.signature !== null
      ? {
          signatureEnabled: true,
          signatureHeader: liveSchedule.signature.header,
          signatureEncoding: liveSchedule.signature.encoding,
          signaturePrefix: liveSchedule.signature.prefix,
          signatureSecret: "",
          hasStoredSecret: true,
        }
      : {
          signatureEnabled: false,
          signatureSecret: "",
          hasStoredSecret: false,
        }),
    ...(baseline && trigger.maxDeliveryAgeMinutes === baseline.maxDeliveryAgeMinutes
      ? { maxDeliveryAgeMinutes: liveMaxAge }
      : {}),
    ...(baseline && trigger.replayKey === baseline.replayKey ? { replayKey: liveReplayKey } : {}),
    ...(baseline && trigger.coalesceKey === baseline.coalesceKey
      ? { coalesceKey: liveCoalesceKey }
      : {}),
    ...(baseline && trigger.coalesceWindowSeconds === baseline.coalesceWindowSeconds
      ? { coalesceWindowSeconds: liveCoalesceWindow }
      : {}),
  };
}

export function commitBotTriggerList(
  triggers: ReadonlyArray<BotTriggerDraft>,
  index: number,
  updated: BotTriggerDraft,
): ReadonlyArray<BotTriggerDraft> {
  const normalized = normalizeFriendlyBotTrigger(updated);
  if (index < 0 || index >= triggers.length) {
    return [...triggers, { ...normalized, dirty: true }];
  }
  const previous = triggers[index]!;
  const changed = botTriggerDraftSignature(previous) !== botTriggerDraftSignature(normalized);
  const nextTrigger: BotTriggerDraft = {
    ...normalized,
    dirty: previous.dirty || changed,
  };
  return triggers.map((entry, idx) => (idx === index ? nextTrigger : entry));
}

export function removeBotTriggerFromList(
  triggers: ReadonlyArray<BotTriggerDraft>,
  removed: ReadonlyArray<RemovedBotTrigger>,
  index: number,
  fallbackTitle: string,
): {
  readonly triggers: ReadonlyArray<BotTriggerDraft>;
  readonly removed: ReadonlyArray<RemovedBotTrigger>;
} {
  const target = triggers[index];
  if (!target) return { triggers, removed };
  const nextTriggers = triggers.filter((_, idx) => idx !== index);
  const nextRemoved =
    target.persisted && !removed.some((entry) => entry.id === target.id)
      ? [...removed, { id: target.id, title: target.name.trim() || fallbackTitle }]
      : removed;
  return { triggers: nextTriggers, removed: nextRemoved };
}

export interface SavedBotTriggerMeta {
  readonly savedRunAt?: string | undefined;
  readonly savedSchedule?: ScheduledTaskUpsertSchedule | undefined;
  readonly trigger?: BotTriggerDraft | undefined;
}

export function applyBotSaveResult<
  T extends {
    readonly bot?: UltraBot | null | undefined;
    readonly botBaseline?: UltraBot | null | undefined;
    readonly botDraftId?: string | undefined;
    readonly botTriggers?: ReadonlyArray<BotTriggerDraft> | undefined;
    readonly botTriggerBaselines?: Readonly<Record<string, BotTriggerDraft>> | undefined;
    readonly removedBotTriggerIds?: ReadonlyArray<RemovedBotTrigger> | undefined;
    readonly botSaveFailure?: string | null | undefined;
    readonly botTriggerErrors?: Readonly<Record<string, string>> | undefined;
  },
>(
  draft: T,
  savedBot: UltraBotWithFeatures,
  result: BotSaveExecutionResult,
  resolve: MessageResolver = mFallback,
  savedTriggerMeta?: Readonly<Record<string, SavedBotTriggerMeta>>,
): T {
  const savedSet = new Set(result.savedTriggerIds);
  const deletedSet = new Set(result.deletedTriggerIds);
  const nextBaselines: Record<string, BotTriggerDraft> = {
    ...draft.botTriggerBaselines,
  };
  const nextTriggers = (draft.botTriggers ?? []).map((trigger) => {
    if (!savedSet.has(trigger.id)) return trigger;
    const meta = savedTriggerMeta?.[trigger.id];
    const base = meta?.trigger ?? trigger;
    const reconciled = reconcileSavedBotTriggerDraft(base, meta?.savedSchedule);
    const persistedTrigger: BotTriggerDraft =
      meta?.savedRunAt && !meta.savedSchedule
        ? { ...reconciled, savedRunAt: meta.savedRunAt }
        : reconciled;
    nextBaselines[trigger.id] = persistedTrigger;
    return persistedTrigger;
  });
  for (const deletedId of deletedSet) {
    delete nextBaselines[deletedId];
  }
  const nextRemoved = (draft.removedBotTriggerIds ?? []).filter(
    (entry) => !deletedSet.has(entry.id),
  );
  const nextErrors: Record<string, string> = {};
  for (const failure of result.failures) {
    nextErrors[failure.triggerId] = failure.message;
  }
  const hasFailures = result.botError !== null || result.failures.length > 0;
  const botPersisted = result.botPersisted ?? result.botSaved;
  return {
    ...draft,
    ...(botPersisted
      ? {
          bot: savedBot,
          botBaseline: savedBot,
          botDraftId: savedBot.id,
        }
      : {}),
    botTriggers: nextTriggers,
    botTriggerBaselines: nextBaselines,
    removedBotTriggerIds: nextRemoved,
    botTriggerErrors: Object.keys(nextErrors).length > 0 ? nextErrors : undefined,
    botSaveFailure: hasFailures ? formatBotPartialSaveError(result, resolve) : null,
  };
}

export function formatBotPartialSaveError(
  result: BotSaveExecutionResult,
  resolve: MessageResolver = mFallback,
): string {
  if (result.botError !== null) return result.botError;
  const count = result.failures.length;
  if (count === 0) return "";
  if (count === 1) {
    const first = result.failures[0]!;
    return first.action === "delete"
      ? resolve(
          msg`Bot saved, but trigger “${{ title: first.title }}” could not be removed (${{ reason: first.message }}). Tap Save Bot to retry without duplicating the Bot.`,
        )
      : resolve(
          msg`Bot saved, but trigger “${{ title: first.title }}” could not be saved (${{ reason: first.message }}). Fix it or tap Save Bot to retry without duplicating the Bot.`,
        );
  }
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`Bot saved, but ${{ count }} trigger change failed. Tap Save Bot to retry without duplicating the Bot.`,
        other: part`Bot saved, but ${{ count }} trigger changes failed. Tap Save Bot to retry without duplicating the Bot.`,
      },
    )}`,
  );
}

export function availableBotSkills(
  config: ServerConfig | null,
  workspaceRoot: string | null | undefined,
  modelSelection: ModelSelection | null,
): ReadonlyArray<ServerProviderSkill> {
  if (!config || !modelSelection) return [];
  const provider = config.providers?.find(
    (candidate) => candidate.instanceId === modelSelection.instanceId,
  );
  if (!provider) return [];
  const skills = resolveProviderSkillsForCwd(provider, workspaceRoot) ?? [];
  return dedupeProviderSkillsByName(skills.filter(isProviderSkillUserInvocable));
}

export function toggleBotSkill(
  current: readonly string[] | undefined,
  skillName: string,
): readonly string[] {
  const normalized = normalizeBotSkills(current);
  const key = skillName.trim().toLowerCase();
  if (!key) return normalized;
  if (normalized.some((item) => item.toLowerCase() === key)) {
    return normalized.filter((item) => item.toLowerCase() !== key);
  }
  return normalizeBotSkills([...normalized, skillName]);
}

export function addBotSkill(
  current: readonly string[] | undefined,
  rawSkillName: string,
): readonly string[] {
  return normalizeBotSkills([...(current ?? []), rawSkillName]);
}

export function botRecapText(
  params: {
    readonly botBlocked: boolean;
    readonly environmentUnavailable: boolean;
    readonly missingRequired: boolean;
    readonly invalidLimit: boolean;
    readonly cloudBlocked: boolean;
    readonly invalidTriggersCount: number;
    readonly enabled: boolean;
    readonly triggerCount: number;
    readonly hasPartialFailure: boolean;
  },
  resolve: MessageResolver = mFallback,
): string {
  if (params.environmentUnavailable) return resolve(msg("Reconnect environment to save"));
  if (params.botBlocked) return resolve(msg("Choose a compatible host"));
  if (params.missingRequired) {
    return resolve(msg("Enter a name, standing instructions, project, and model"));
  }
  if (params.invalidLimit) return resolve(msg("Enter a positive whole run time"));
  if (params.cloudBlocked) return resolve(msg("Switch to Local or pause to save"));
  if (params.invalidTriggersCount > 0) {
    return resolve(
      msg`${plural(
        { count: params.invalidTriggersCount },
        {
          one: part`Fix ${{ count: params.invalidTriggersCount }} invalid trigger before saving`,
          other: part`Fix ${{ count: params.invalidTriggersCount }} invalid triggers before saving`,
        },
      )}`,
    );
  }
  if (params.hasPartialFailure) {
    return resolve(msg("Retry saving failed triggers without duplicating this Bot"));
  }
  if (!params.enabled) return resolve(msg("Save as paused"));
  if (params.triggerCount === 0) return resolve(msg("On demand only"));
  return resolve(
    msg`${plural(
      { count: params.triggerCount },
      {
        one: part`Save Bot with ${{ count: params.triggerCount }} trigger`,
        other: part`Save Bot with ${{ count: params.triggerCount }} triggers`,
      },
    )}`,
  );
}

export function countInvalidBotTriggers(
  triggers: ReadonlyArray<BotTriggerDraft>,
  options: {
    readonly nowMs: number;
    readonly timeZone?: string | undefined;
    readonly offersOnce?: boolean;
    readonly webhookDenial?: string | undefined;
  },
): number {
  let invalid = 0;
  for (const trigger of triggers) {
    // Only dirty triggers will be upserted; clean persisted triggers (e.g. a saved `once`
    // trigger whose time has since elapsed) must not block retrying another failed trigger.
    if (!trigger.dirty) continue;
    if (
      computeBotTriggerForecast(trigger, {
        nowMs: options.nowMs,
        timeZone: options.timeZone,
        offersOnce: options.offersOnce,
        webhookDenial: options.webhookDenial,
        count: 1,
      }).error !== null
    ) {
      invalid += 1;
    }
  }
  return invalid;
}
