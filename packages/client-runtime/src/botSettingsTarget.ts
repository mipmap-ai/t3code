import { groupBotTasks, needsBotHostUpdate } from "./botEditor.ts";
import type {
  EnvironmentConnectionPhase,
  EnvironmentServerConfig,
} from "./connection/presentation.ts";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ScheduledTask,
  ScheduledTaskListResult,
  UltraBot,
} from "@t3tools/contracts/scheduledTask";

export type BotSettingsTargetRouteParams = {
  readonly environmentId?: EnvironmentId | string | undefined;
  readonly botId?: string | undefined;
  readonly taskId?: string | undefined;
  readonly requestId?: string | undefined;
};

export type ParsedBotSettingsTarget =
  | {
      readonly kind: "target";
      readonly environmentId: EnvironmentId;
      readonly botId: string;
      readonly requestKey: string;
    }
  | {
      readonly kind: "missing-environment";
      readonly botId: string;
      readonly requestKey: string;
    };

export type BotSettingsTargetUnavailableReason =
  | "environment-missing"
  | "environment-disconnected"
  | "host-outdated"
  | "access-denied"
  | "load-error"
  | "bot-missing";

export type BotSettingsTargetResolution =
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly requestKey: string }
  | {
      readonly kind: "ready";
      readonly requestKey: string;
      readonly environmentId: EnvironmentId;
      readonly environmentLabel: string;
      readonly bot: UltraBot;
      readonly triggers: ReadonlyArray<ScheduledTask>;
    }
  | {
      readonly kind: "unavailable";
      readonly requestKey: string;
      readonly reason: BotSettingsTargetUnavailableReason;
      readonly environmentLabel?: string | undefined;
      readonly error?: string | undefined;
    };

export type BotSettingsTargetSettlement = {
  readonly requestKey: string;
  readonly outcome: "opened" | "dismissed";
};

export interface BotSettingsTargetEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly enabled: boolean;
  readonly phase: EnvironmentConnectionPhase;
  readonly serverConfig: EnvironmentServerConfig | null;
}

let botSettingsRequestSeq = 0;

export function nextBotSettingsRequestId(): string {
  botSettingsRequestSeq += 1;
  return `bot-settings:${botSettingsRequestSeq}`;
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseBotSettingsTarget(
  params: BotSettingsTargetRouteParams | Readonly<Record<string, unknown>> | undefined,
  fallbackRouteKey?: string,
): ParsedBotSettingsTarget | null {
  if (!params) return null;
  const taskId = readTrimmedString(params.taskId);
  const botId = readTrimmedString(params.botId);
  // Preserve legacy taskId links: a taskId link never triggers Bot-edit auto-opening.
  if (taskId !== undefined || botId === undefined) return null;
  const environmentId = readTrimmedString(params.environmentId);
  const requestId = readTrimmedString(params.requestId);
  const requestKey =
    requestId ?? JSON.stringify([fallbackRouteKey ?? "", environmentId ?? "", botId]);
  if (environmentId === undefined) {
    return { kind: "missing-environment", botId, requestKey };
  }
  return {
    kind: "target",
    environmentId: EnvironmentId.make(environmentId),
    botId,
    requestKey,
  };
}

export function resolveBotSettingsTarget(input: {
  readonly target: ParsedBotSettingsTarget | null;
  readonly environmentsReady: boolean;
  readonly targetEnvironment: BotSettingsTargetEnvironment | null;
  readonly canOperateBot: boolean;
  readonly accessDenied: boolean;
  readonly queryData: Pick<ScheduledTaskListResult, "bots" | "tasks"> | null;
  readonly queryError: string | null;
}): BotSettingsTargetResolution {
  const { target } = input;
  if (target === null) return { kind: "idle" };
  if (target.kind === "missing-environment") {
    return {
      kind: "unavailable",
      requestKey: target.requestKey,
      reason: "environment-missing",
    };
  }
  if (input.targetEnvironment === null) {
    return input.environmentsReady
      ? {
          kind: "unavailable",
          requestKey: target.requestKey,
          reason: "environment-missing",
        }
      : { kind: "loading", requestKey: target.requestKey };
  }
  if (!input.targetEnvironment.enabled) {
    return {
      kind: "unavailable",
      requestKey: target.requestKey,
      reason: "environment-disconnected",
      environmentLabel: input.targetEnvironment.label,
    };
  }
  if (
    input.targetEnvironment.phase === "connecting" ||
    (input.targetEnvironment.phase === "connected" && input.targetEnvironment.serverConfig === null)
  ) {
    return { kind: "loading", requestKey: target.requestKey };
  }
  if (
    input.targetEnvironment.phase !== "connected" ||
    input.targetEnvironment.serverConfig === null
  ) {
    return {
      kind: "unavailable",
      requestKey: target.requestKey,
      reason: "environment-disconnected",
      environmentLabel: input.targetEnvironment.label,
    };
  }
  if (needsBotHostUpdate(input.targetEnvironment.serverConfig.environment)) {
    return {
      kind: "unavailable",
      requestKey: target.requestKey,
      reason: "host-outdated",
      environmentLabel: input.targetEnvironment.label,
    };
  }
  if (input.accessDenied) {
    return {
      kind: "unavailable",
      requestKey: target.requestKey,
      reason: "access-denied",
      environmentLabel: input.targetEnvironment.label,
    };
  }
  if (input.queryError !== null) {
    return {
      kind: "unavailable",
      requestKey: target.requestKey,
      reason: "load-error",
      environmentLabel: input.targetEnvironment.label,
      error: input.queryError,
    };
  }
  if (input.queryData === null) {
    return { kind: "loading", requestKey: target.requestKey };
  }
  if (!input.canOperateBot) {
    // `accessDenied` is false here, so the host has not rejected the scope yet: stay pending
    // until permission resolves instead of treating an in-flight/unknown check as a denial.
    return { kind: "loading", requestKey: target.requestKey };
  }
  const bot = input.queryData.bots?.find((candidate) => candidate.id === target.botId);
  if (!bot) {
    return {
      kind: "unavailable",
      requestKey: target.requestKey,
      reason: "bot-missing",
      environmentLabel: input.targetEnvironment.label,
    };
  }
  const triggers = groupBotTasks(input.queryData.tasks).triggers.get(bot.id) ?? [];
  return {
    kind: "ready",
    requestKey: target.requestKey,
    environmentId: target.environmentId,
    environmentLabel: input.targetEnvironment.label,
    bot,
    triggers,
  };
}

export function isBotSettingsTargetSettled(
  target: ParsedBotSettingsTarget | null,
  settled: BotSettingsTargetSettlement | null,
): boolean {
  return target !== null && settled !== null && settled.requestKey === target.requestKey;
}

export function shouldOpenBotSettingsTarget(input: {
  readonly resolution: BotSettingsTargetResolution;
  readonly settled: BotSettingsTargetSettlement | null;
  readonly isFocused: boolean;
  readonly hasProtectedDraft?: boolean | undefined;
}): input is {
  readonly resolution: Extract<BotSettingsTargetResolution, { readonly kind: "ready" }>;
  readonly settled: BotSettingsTargetSettlement | null;
  readonly isFocused: true;
  readonly hasProtectedDraft?: false | undefined;
} {
  if (input.resolution.kind !== "ready") return false;
  if (!input.isFocused) return false;
  if (input.hasProtectedDraft === true) return false;
  return input.settled?.requestKey !== input.resolution.requestKey;
}

export function shouldSubscribeBotSettingsInThread(input: {
  readonly isDraft?: boolean | undefined;
  readonly isFocused: boolean;
  readonly isAppActive: boolean;
  readonly inspectorActive?: boolean | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}): boolean {
  return (
    input.isDraft !== true &&
    input.isFocused &&
    input.isAppActive &&
    input.inspectorActive !== false &&
    input.environmentId !== null &&
    input.threadId !== null
  );
}
