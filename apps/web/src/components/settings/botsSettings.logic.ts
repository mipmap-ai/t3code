import { groupBotTasks, needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import {
  EnvironmentId,
  ScheduledTaskId,
  TrimmedNonEmptyString,
  type ScheduledTask,
  type ScheduledTaskListResult,
  type UltraBot,
} from "@t3tools/contracts";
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
}

export function validateBotsSettingsSearch(raw: Record<string, unknown>): BotsSettingsSearch {
  // A present but invalid key decodes to explicit undefined so the router's search merge cannot
  // keep the raw value; an absent key stays absent so retainSettingsScope still carries the scope.
  const hasEnvironmentId = Object.hasOwn(raw, "environmentId");
  const hasTaskId = Object.hasOwn(raw, "taskId");
  const hasBotId = Object.hasOwn(raw, "botId");
  const environmentId = hasEnvironmentId
    ? Option.getOrUndefined(decodeEnvironmentId(raw.environmentId))
    : undefined;
  const taskId = hasTaskId ? Option.getOrUndefined(decodeScheduledTaskId(raw.taskId)) : undefined;
  const decodedBotId = hasBotId ? Option.getOrUndefined(decodeBotId(raw.botId)) : undefined;
  // A Bot deep link requires the exact (environmentId, botId) pair and never competes with taskId.
  const botId = environmentId !== undefined && taskId === undefined ? decodedBotId : undefined;
  return {
    ...(hasEnvironmentId ? { environmentId } : {}),
    ...(hasTaskId ? { taskId } : {}),
    ...(hasBotId ? { botId } : {}),
  };
}

export function botDeepLinkKey(environmentId: EnvironmentId, botId: string): string {
  return JSON.stringify([environmentId, botId]);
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
  if (needsBotHostUpdate(input.targetEnvironment.serverConfig?.environment.databaseMigration)) {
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
      readonly type: "open";
      readonly key: string;
      readonly environmentId: EnvironmentId;
      readonly bot: UltraBot;
      readonly triggers: ReadonlyArray<ScheduledTask>;
      readonly snapshotKey: string;
    };

export function botDeepLinkSnapshotKey(
  bot: UltraBot,
  triggers: ReadonlyArray<ScheduledTask>,
): string {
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

export function reconcileBotDeepLinkModal(input: {
  readonly modal: BotDeepLinkModalSnapshot | null;
  readonly resolution: BotDeepLinkResolution;
  readonly dismissedKey: string | undefined;
}): BotDeepLinkModalAction {
  const { modal, resolution, dismissedKey } = input;
  const activeKey = resolution.kind === "idle" ? undefined : resolution.key;
  const isProtectedModal =
    modal !== null && (modal.kind !== "bot" || modal.deepLinkKey === null || modal.dirty);
  if (isProtectedModal) {
    return { type: "none" };
  }

  const isDismissed = activeKey !== undefined && dismissedKey === activeKey;
  if (modal !== null) {
    if (activeKey === undefined || isDismissed) {
      return { type: "close" };
    }
    if (modal.deepLinkKey !== activeKey) {
      if (resolution.kind === "ready") {
        return {
          type: "open",
          key: resolution.key,
          environmentId: resolution.environmentId,
          bot: resolution.bot,
          triggers: resolution.triggers,
          snapshotKey: botDeepLinkSnapshotKey(resolution.bot, resolution.triggers),
        };
      }
      return { type: "close" };
    }
    if (resolution.kind === "unavailable") {
      return { type: "close" };
    }
    if (resolution.kind === "ready") {
      const nextSnapshotKey = botDeepLinkSnapshotKey(resolution.bot, resolution.triggers);
      if (modal.snapshotKey !== nextSnapshotKey) {
        return {
          type: "open",
          key: resolution.key,
          environmentId: resolution.environmentId,
          bot: resolution.bot,
          triggers: resolution.triggers,
          snapshotKey: nextSnapshotKey,
        };
      }
    }
    return { type: "none" };
  }

  if (!isDismissed && resolution.kind === "ready") {
    return {
      type: "open",
      key: resolution.key,
      environmentId: resolution.environmentId,
      bot: resolution.bot,
      triggers: resolution.triggers,
      snapshotKey: botDeepLinkSnapshotKey(resolution.bot, resolution.triggers),
    };
  }
  return { type: "none" };
}
