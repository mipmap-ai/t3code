import {
  botMcpToolSignature,
  normalizeBotSkills,
  readBotCloudMode,
  readBotSkills,
  type UltraBotWithFeatures,
} from "@t3tools/client-runtime/bot-editor";
import {
  computeBotTriggerForecast,
  formatBotTriggerForecastSlot,
  intervalFromEveryMs,
  intervalMinutesFromDraft,
  reconcileSavedBotTriggerDraft,
  taskToBotTriggerDraft,
  type BotSaveExecutionResult,
  type BotTriggerDraft,
  type BotTriggerForecast,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  dedupeProviderSkillsByName,
  isProviderSkillUserInvocable,
  resolveProviderSkillsForCwd,
} from "@t3tools/client-runtime/providerSkills";
import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  botAutoSettle,
  type ScheduledTask,
  type ScheduledTaskUpsertSchedule,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import type { ServerConfig, ServerProviderSkill } from "@t3tools/contracts/server";
import { mSource, msg, part, plural } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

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
    trigger.preservedEveryMs ?? null,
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
    trigger.eventName ?? null,
    trigger.eventRef ?? null,
    trigger.eventDelayAmount ?? null,
    trigger.eventDelayUnit ?? null,
    trigger.eventCooldownSeconds ?? null,
  ]);
}

export const modelSignature = (selection: ModelSelection | null | undefined) =>
  selection
    ? [
        selection.instanceId,
        selection.model,
        [...(selection.options ?? [])]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((option) => [option.id, option.value]),
      ]
    : null;

function normalizedBotSignature(bot: UltraBotWithFeatures): string {
  return JSON.stringify([
    bot.id,
    bot.name,
    bot.instructions,
    bot.enabled,
    bot.projectId,
    modelSignature(bot.modelSelection),
    modelSignature(bot.fallbackModelSelection),
    bot.runtimeMode,
    bot.interactionMode,
    bot.threadMode,
    botAutoSettle(bot),
    bot.scheduling,
    bot.limitMinutes,
    normalizeBotSkills(readBotSkills(bot)),
    readBotCloudMode(bot) ?? null,
    botMcpToolSignature(bot.mcpTool),
  ]);
}

export function isBotFieldsDirty(
  baseline: UltraBot | null | undefined,
  candidate: UltraBotWithFeatures,
): boolean {
  if (!baseline) return true;
  return normalizedBotSignature(baseline) !== normalizedBotSignature(candidate);
}

export function formatBotForecastSlot(
  date: Date,
  nowMs: number,
  locale: string,
  timeZone?: string,
  resolve: MessageResolver = mSource,
  showSeconds = false,
): { readonly time: string; readonly day: string } {
  return formatBotTriggerForecastSlot(date, {
    nowMs,
    locale,
    timeZone,
    showSeconds,
    resolve,
  });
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
  const resolve = params.resolve ?? mSource;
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
      firstRun.getSeconds() !== 0,
    );
    status = resolve(msg`Next run ${{ day: slot.day }} at ${{ time: slot.time }}`);
  } else {
    status = resolve(msg("Not scheduled"));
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

/** What an open trigger editor was showing, so its write lands on that trigger or nowhere. */
export interface BotTriggerEditTarget {
  readonly id: ScheduledTaskId;
  /** `botTriggerDraftSignature` when the editor opened; null for a trigger being added. */
  readonly originalSignature: string | null;
}

export type BotTriggerEditConflict = "removed" | "changed";

export function botTriggerEditTarget(
  trigger: BotTriggerDraft,
  isNew: boolean,
): BotTriggerEditTarget {
  return { id: trigger.id, originalSignature: isNew ? null : botTriggerDraftSignature(trigger) };
}

function locateBotTriggerEdit(
  triggers: ReadonlyArray<BotTriggerDraft>,
  target: BotTriggerEditTarget,
): { readonly index: number } | { readonly conflict: BotTriggerEditConflict } {
  const index = triggers.findIndex((entry) => entry.id === target.id);
  if (target.originalSignature === null) {
    return index < 0 ? { index: -1 } : { conflict: "changed" };
  }
  if (index < 0) return { conflict: "removed" };
  return botTriggerDraftSignature(triggers[index]!) === target.originalSignature
    ? { index }
    : { conflict: "changed" };
}

export function commitBotTriggerEdit(
  triggers: ReadonlyArray<BotTriggerDraft>,
  target: BotTriggerEditTarget,
  updated: BotTriggerDraft,
):
  | { readonly triggers: ReadonlyArray<BotTriggerDraft> }
  | { readonly conflict: BotTriggerEditConflict } {
  if (updated.id !== target.id) return { conflict: "changed" };
  const located = locateBotTriggerEdit(triggers, target);
  if ("conflict" in located) return located;
  return { triggers: commitBotTriggerList(triggers, located.index, updated) };
}

export function removeBotTriggerEdit(
  triggers: ReadonlyArray<BotTriggerDraft>,
  removed: ReadonlyArray<RemovedBotTrigger>,
  target: BotTriggerEditTarget,
  fallbackTitle: string,
):
  | {
      readonly triggers: ReadonlyArray<BotTriggerDraft>;
      readonly removed: ReadonlyArray<RemovedBotTrigger>;
    }
  | { readonly conflict: BotTriggerEditConflict } {
  const located = locateBotTriggerEdit(triggers, target);
  if ("conflict" in located) return located;
  if (located.index < 0) return { triggers, removed };
  return removeBotTriggerFromList(triggers, removed, located.index, fallbackTitle);
}

/** A saved trigger edited straight against its host: refuse when the host copy moved on. */
export function liveBotTriggerConflict(
  opened: BotTriggerDraft,
  tasks: ReadonlyArray<ScheduledTask> | null | undefined,
): BotTriggerEditConflict | null {
  if (!opened.persisted || !tasks) return null;
  const live = tasks.find((entry) => entry.id === opened.id);
  if (!live) return "removed";
  return botTriggerDraftSignature(taskToBotTriggerDraft(live)) === botTriggerDraftSignature(opened)
    ? null
    : "changed";
}

export function botTriggerConflictMessage(
  conflict: BotTriggerEditConflict,
  resolve: MessageResolver = mSource,
): string {
  return conflict === "removed"
    ? resolve(
        msg("This trigger was removed while you were editing it. Your changes were not saved."),
      )
    : resolve(
        msg(
          "This trigger changed while you were editing it. Your changes were not saved. Reopen it to review the latest version.",
        ),
      );
}

export interface SavedBotTriggerMeta {
  readonly savedRunAt?: string | undefined;
  readonly savedSchedule?: ScheduledTaskUpsertSchedule | undefined;
  readonly savedTitle?: string | undefined;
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
  resolve: MessageResolver = mSource,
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
    const reconciled = reconcileSavedBotTriggerDraft(base, meta?.savedSchedule, meta?.savedTitle);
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
  return {
    ...draft,
    ...(result.botSaved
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
  resolve: MessageResolver = mSource,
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
  resolve: MessageResolver = mSource,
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
