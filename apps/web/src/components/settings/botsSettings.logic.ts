import { groupBotTasks, needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import {
  EnvironmentId,
  ScheduledTaskId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type {
  ScheduledTask,
  ScheduledTaskListResult,
  UltraBot,
} from "@t3tools/contracts/scheduledTask";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { EnvironmentPresentation } from "../../state/environments";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeScheduledTaskId = Schema.decodeUnknownOption(ScheduledTaskId);
const decodeBotId = Schema.decodeUnknownOption(TrimmedNonEmptyString);

export interface BotsSettingsSearch {
  environmentId?: EnvironmentId | undefined;
  taskId?: ScheduledTaskId | undefined;
  botId?: string | undefined;
  /** The page under Fleet; absent is the Fleet itself. */
  view?: "manage" | "bot" | "configure" | undefined;
  /** The logical Bot `view: "bot"` shows; it names an identity, never one installation. */
  logicalBotId?: string | undefined;
}

export function validateBotsSettingsSearch(raw: Record<string, unknown>): BotsSettingsSearch {
  // A present but invalid key decodes to explicit undefined so the router's search merge cannot
  // keep the raw value; an absent key stays absent so retainSettingsScope still carries the scope.
  const hasEnvironmentId = Object.hasOwn(raw, "environmentId");
  const hasTaskId = Object.hasOwn(raw, "taskId");
  const hasBotId = Object.hasOwn(raw, "botId");
  const hasView = Object.hasOwn(raw, "view");
  const hasLogicalBotId = Object.hasOwn(raw, "logicalBotId");
  const environmentId = hasEnvironmentId
    ? Option.getOrUndefined(decodeEnvironmentId(raw.environmentId))
    : undefined;
  const taskId = hasTaskId ? Option.getOrUndefined(decodeScheduledTaskId(raw.taskId)) : undefined;
  const decodedBotId = hasBotId ? Option.getOrUndefined(decodeBotId(raw.botId)) : undefined;
  // A Bot deep link requires the exact (environmentId, botId) pair and never competes with taskId.
  const botId = environmentId !== undefined && taskId === undefined ? decodedBotId : undefined;
  const view =
    raw.view === "manage" || raw.view === "bot" || raw.view === "configure" ? raw.view : undefined;
  const logicalBotId = hasLogicalBotId
    ? Option.getOrUndefined(decodeBotId(raw.logicalBotId))
    : undefined;
  return {
    ...(hasEnvironmentId ? { environmentId } : {}),
    ...(hasTaskId ? { taskId } : {}),
    ...(hasBotId ? { botId } : {}),
    ...(hasView ? { view } : {}),
    ...(hasLogicalBotId ? { logicalBotId } : {}),
  };
}

function botDeepLinkKey(environmentId: EnvironmentId, botId: string): string {
  return JSON.stringify(["bot", environmentId, botId]);
}

function triggerDeepLinkKey(
  environmentId: EnvironmentId | undefined,
  taskId: ScheduledTaskId,
): string {
  return JSON.stringify(["trigger", environmentId ?? null, taskId]);
}

export type BotDeepLinkResolution =
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly key: string }
  | {
      readonly kind: "ready";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly bot: UltraBot;
      readonly triggers: ReadonlyArray<ScheduledTask>;
    }
  | {
      readonly kind: "unavailable";
      readonly key: string;
      readonly reason:
        | "environment-missing"
        | "environment-disconnected"
        | "host-outdated"
        | "access-denied"
        | "load-error"
        | "bot-missing";
      readonly environmentLabel?: string | undefined;
      readonly error?: string | undefined;
    };

function isEnvironmentConnecting(
  environment: Pick<EnvironmentPresentation, "connection" | "serverConfig">,
): boolean {
  return (
    environment.connection.phase === "connecting" ||
    (environment.connection.phase === "connected" && environment.serverConfig === null)
  );
}

export function resolveBotDeepLink(input: {
  readonly environmentId: EnvironmentId | undefined;
  readonly botId: string | undefined;
  readonly taskId: ScheduledTaskId | undefined;
  readonly environmentsReady: boolean;
  readonly targetEnvironment: Pick<
    EnvironmentPresentation,
    "environmentId" | "label" | "connection" | "serverConfig"
  > | null;
  readonly canOperateBot: boolean;
  readonly accessDenied: boolean;
  readonly queryData: Pick<ScheduledTaskListResult, "bots" | "tasks"> | null;
  readonly queryError: string | null;
}): BotDeepLinkResolution {
  if (
    input.botId === undefined ||
    input.environmentId === undefined ||
    input.taskId !== undefined
  ) {
    return { kind: "idle" };
  }
  const key = botDeepLinkKey(input.environmentId, input.botId);
  if (input.targetEnvironment === null) {
    return input.environmentsReady
      ? { kind: "unavailable", key, reason: "environment-missing" }
      : { kind: "loading", key };
  }
  if (isEnvironmentConnecting(input.targetEnvironment)) {
    return { kind: "loading", key };
  }
  const connected =
    input.targetEnvironment.connection.phase === "connected" &&
    input.targetEnvironment.serverConfig !== null;
  if (!connected) {
    return {
      kind: "unavailable",
      key,
      reason: "environment-disconnected",
      environmentLabel: input.targetEnvironment.label,
    };
  }
  if (needsBotHostUpdate(input.targetEnvironment.serverConfig?.environment)) {
    return {
      kind: "unavailable",
      key,
      reason: "host-outdated",
      environmentLabel: input.targetEnvironment.label,
    };
  }
  if (input.accessDenied) {
    return {
      kind: "unavailable",
      key,
      reason: "access-denied",
      environmentLabel: input.targetEnvironment.label,
    };
  }
  if (input.queryError !== null) {
    return {
      kind: "unavailable",
      key,
      reason: "load-error",
      environmentLabel: input.targetEnvironment.label,
      error: input.queryError,
    };
  }
  if (input.queryData === null) {
    return { kind: "loading", key };
  }
  if (!input.canOperateBot) {
    // `accessDenied` is false here, so the host has not rejected the scope yet: wait for the
    // session permission check to resolve instead of flashing a false denial on cold load.
    return { kind: "loading", key };
  }
  const bot = input.queryData.bots?.find((candidate) => candidate.id === input.botId);
  if (!bot) {
    return {
      kind: "unavailable",
      key,
      reason: "bot-missing",
      environmentLabel: input.targetEnvironment.label,
    };
  }
  const triggers = groupBotTasks(input.queryData.tasks).triggers.get(bot.id) ?? [];
  return {
    kind: "ready",
    key,
    environmentId: input.environmentId,
    bot,
    triggers,
  };
}

export type BotTriggerDeepLinkResolution =
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly key: string }
  | {
      readonly kind: "trigger-ready";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly bot: UltraBot;
      readonly task: ScheduledTask;
    }
  | {
      readonly kind: "unavailable";
      readonly key: string;
      readonly reason:
        | "environment-missing"
        | "environment-disconnected"
        | "load-error"
        | "trigger-missing";
    };

export type BotSettingsDeepLinkResolution = BotDeepLinkResolution | BotTriggerDeepLinkResolution;

export function resolveTriggerDeepLink(input: {
  readonly environmentId: EnvironmentId | undefined;
  readonly taskId: ScheduledTaskId | undefined;
  readonly environmentsReady: boolean;
  readonly targetEnvironment: Pick<
    EnvironmentPresentation,
    "environmentId" | "connection" | "serverConfig"
  > | null;
  readonly queryData: Pick<ScheduledTaskListResult, "bots" | "tasks"> | null;
  readonly queryError: string | null;
  readonly task: ScheduledTask | undefined;
  readonly owner: UltraBot | undefined;
}): BotTriggerDeepLinkResolution {
  if (input.taskId === undefined) {
    return { kind: "idle" };
  }
  const key = triggerDeepLinkKey(input.environmentId, input.taskId);
  if (input.environmentId === undefined || input.targetEnvironment === null) {
    return input.environmentsReady
      ? { kind: "unavailable", key, reason: "environment-missing" }
      : { kind: "loading", key };
  }
  if (isEnvironmentConnecting(input.targetEnvironment)) {
    return { kind: "loading", key };
  }
  const connected =
    input.targetEnvironment.connection.phase === "connected" &&
    input.targetEnvironment.serverConfig !== null;
  if (!connected) {
    return { kind: "unavailable", key, reason: "environment-disconnected" };
  }
  if (input.queryError !== null) {
    return { kind: "unavailable", key, reason: "load-error" };
  }
  if (input.queryData === null) {
    return { kind: "loading", key };
  }
  if (!input.task || !input.owner) {
    return { kind: "unavailable", key, reason: "trigger-missing" };
  }
  return {
    kind: "trigger-ready",
    key,
    environmentId: input.environmentId,
    bot: input.owner,
    task: input.task,
  };
}

export interface BotDeepLinkModalSnapshot {
  readonly kind: "bot" | "trigger";
  readonly deepLinkKey: string | null;
  readonly snapshotKey: string | null;
  readonly dirty: boolean;
}

export type BotDeepLinkModalAction =
  | { readonly type: "none" }
  | { readonly type: "close" }
  | {
      readonly type: "open-bot";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly bot: UltraBot;
      readonly triggers: ReadonlyArray<ScheduledTask>;
      readonly snapshotKey: string;
    }
  | {
      readonly type: "open-trigger";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly bot: UltraBot;
      readonly task: ScheduledTask;
      readonly snapshotKey: string;
    };

function botDeepLinkSnapshotKey(bot: UltraBot, triggers: ReadonlyArray<ScheduledTask>): string {
  return JSON.stringify([
    bot,
    triggers.map((trigger) => [
      trigger.id,
      trigger.title,
      trigger.prompt,
      trigger.enabled,
      trigger.schedule,
      trigger.webhook?.hasSecret ?? false,
    ]),
  ]);
}

function triggerDeepLinkSnapshotKey(bot: UltraBot, task: ScheduledTask): string {
  return JSON.stringify([
    bot,
    [
      task.id,
      task.botId ?? null,
      task.title,
      task.prompt,
      task.enabled,
      task.schedule,
      task.webhook?.hasSecret ?? false,
    ],
  ]);
}

function openActionForResolution(
  resolution: BotSettingsDeepLinkResolution,
): Extract<BotDeepLinkModalAction, { readonly type: "open-bot" | "open-trigger" }> | null {
  if (resolution.kind === "ready") {
    return {
      type: "open-bot",
      key: resolution.key,
      environmentId: resolution.environmentId,
      bot: resolution.bot,
      triggers: resolution.triggers,
      snapshotKey: botDeepLinkSnapshotKey(resolution.bot, resolution.triggers),
    };
  }
  if (resolution.kind === "trigger-ready") {
    return {
      type: "open-trigger",
      key: resolution.key,
      environmentId: resolution.environmentId,
      bot: resolution.bot,
      task: resolution.task,
      snapshotKey: triggerDeepLinkSnapshotKey(resolution.bot, resolution.task),
    };
  }
  return null;
}

export function reconcileBotDeepLinkModal(input: {
  readonly modal: BotDeepLinkModalSnapshot | null;
  readonly resolution: BotSettingsDeepLinkResolution;
  readonly dismissedKey: string | undefined;
}): BotDeepLinkModalAction {
  const { modal, resolution, dismissedKey } = input;
  const activeKey = resolution.kind === "idle" ? undefined : resolution.key;
  const isProtectedModal = modal !== null && (modal.deepLinkKey === null || modal.dirty);
  if (isProtectedModal) {
    return { type: "none" };
  }

  const isDismissed = activeKey !== undefined && dismissedKey === activeKey;
  if (modal !== null) {
    if (activeKey === undefined || isDismissed) {
      return { type: "close" };
    }
    if (modal.deepLinkKey !== activeKey) {
      return openActionForResolution(resolution) ?? { type: "close" };
    }
    if (resolution.kind === "unavailable") {
      return { type: "close" };
    }
    const nextOpen = openActionForResolution(resolution);
    if (nextOpen !== null && modal.snapshotKey !== nextOpen.snapshotKey) {
      return nextOpen;
    }
    return { type: "none" };
  }

  if (!isDismissed) {
    const nextOpen = openActionForResolution(resolution);
    if (nextOpen !== null) {
      return nextOpen;
    }
  }
  return { type: "none" };
}

interface ConfigurableInstallation {
  readonly writable: boolean;
  readonly health: { readonly environmentId: EnvironmentId };
}

/**
 * Installations the host editor may open. Its legacy save replaces the whole Bot (name, models,
 * MCP), so it edits one installation and never fans out; shared edits go through Configure.
 */
export function configureDestinations<Installation extends ConfigurableInstallation>(
  installations: readonly Installation[],
): readonly Installation[] {
  return installations.filter((entry) => entry.writable);
}

export type ConfigureEntry<Installation> =
  | { readonly kind: "configure" }
  | { readonly kind: "edit"; readonly installation: Installation }
  | null;

/**
 * Where Configure leads. A kept multi-host session (staged, reviewed or saving) always reopens, even
 * when the scope now shows one installation or none the client can edit: its frozen save is only
 * retried or discarded there.
 */
export function configureEntry<Installation extends ConfigurableInstallation>(
  installations: readonly Installation[],
  hasSession: boolean,
): ConfigureEntry<Installation> {
  if (hasSession) return { kind: "configure" };
  const destinations = configureDestinations(installations);
  if (installations.length > 1 && destinations.length > 0) return { kind: "configure" };
  if (destinations.length === 1) return { kind: "edit", installation: destinations[0]! };
  return null;
}
