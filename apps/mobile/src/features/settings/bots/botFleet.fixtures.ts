import type { BotFleetSource } from "@t3tools/client-runtime/bot-fleet";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BotFleetResult, type BotFleetWindow } from "@t3tools/contracts/botFleet";
import { ScheduledTaskListResult } from "@t3tools/contracts/scheduledTask";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

export const mini = EnvironmentId.make("env-mini");
export const air = EnvironmentId.make("env-air");
export const old = EnvironmentId.make("env-old");
export const AT = "2026-12-20T12:00:00.000Z";
const decodeCatalog = Schema.decodeUnknownSync(ScheduledTaskListResult);
const decodeFleet = Schema.decodeUnknownSync(BotFleetResult);
const labels: Record<string, string> = {
  [mini]: "Mac mini",
  [air]: "MacBook Air",
  [old]: "Old box",
};
export const hostLabel = (id: EnvironmentId) => labels[id] ?? id;

const definition = (id: string, name: string, enabled = true, projectId = "project") => ({
  id,
  name,
  description: "",
  instructions: "Look around",
  enabled,
  projectId,
  modelSelection: { instanceId: "codex", model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
});

export const task = (id: string, botId: string, overrides: Record<string, unknown> = {}) => ({
  botId,
  id,
  title: id,
  prompt: "Look around",
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
  projectId: "project",
  threadId: null,
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: "codex", model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: AT,
  updatedAt: AT,
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
  ...overrides,
});

interface BotSpec {
  readonly id: string;
  readonly name: string;
  readonly logicalBotId?: string;
  readonly enabled?: boolean;
  readonly projectId?: string;
}

export const catalog = (
  bots: readonly BotSpec[],
  tasks: readonly ReturnType<typeof task>[] = [],
  fleetVersion: number | null = 1,
) =>
  decodeCatalog({
    bots: bots.map((bot) => definition(bot.id, bot.name, bot.enabled ?? true, bot.projectId)),
    ...(fleetVersion === null
      ? {}
      : {
          botIdentities: bots.map((bot) => ({
            botId: bot.id,
            logicalBotId: bot.logicalBotId ?? bot.id,
            revision: 1,
            fieldLinks: [],
          })),
          botFeatures: { skills: true, cloud: true, fleetVersion, configPatchVersion: 1 },
        }),
    tasks,
  });

export const counts = (overrides: Record<string, number> = {}) => ({
  completed: 0,
  failed: 0,
  timedOut: 0,
  interrupted: 0,
  cancelled: 0,
  neverStarted: 0,
  refused: 0,
  dispatchFailed: 0,
  ...overrides,
});

const days = (window: BotFleetWindow) =>
  window === "24h"
    ? Array.from({ length: 24 }, (_, hour) => new Date(Date.parse(AT) - (23 - hour) * 3_600_000))
    : Array.from(
        { length: window === "7d" ? 7 : 30 },
        (_, day, all = window === "7d" ? 7 : 30) =>
          new Date(Date.parse("2026-12-20T00:00:00.000Z") - (all - 1 - day) * 86_400_000),
      );

export const fleetRead = (
  window: BotFleetWindow,
  rows: readonly { botId: string; logicalBotId?: string; [key: string]: unknown }[],
) => {
  const starts = days(window).map((date) => date.toISOString());
  return decodeFleet({
    version: 1,
    generatedAt: AT,
    window,
    timeZone: "UTC",
    windowStart: starts[0],
    windowEnd: AT,
    bucketStarts: starts,
    coverage: { complete: true, since: starts[0], pendingRecords: 0, truncatedBots: 0, gaps: [] },
    bots: rows.map(({ botId, logicalBotId, ...row }) => ({
      botId,
      logicalBotId: logicalBotId ?? botId,
      revision: 1,
      enabled: true,
      active: 0,
      queued: 0,
      totals: counts(),
      buckets: [],
      latest: null,
      lastCompleted: null,
      lastProblem: null,
      lastDispatchProblem: null,
      fieldLinks: [],
      ...row,
    })),
  });
};

export const source = (
  overrides: Partial<BotFleetSource> & Pick<BotFleetSource, "environmentId">,
) =>
  ({
    connected: true,
    catalog: AsyncResult.initial(),
    fleet: null,
    canPatch: true,
    ...overrides,
  }) satisfies BotFleetSource;

export const evidence = (outcome: string, occurredAt: string, triggerId: string | null = null) => ({
  executionId: `run-${occurredAt}`,
  outcome,
  occurredAt,
  triggerId,
  origin: "schedule",
  configRevision: 1,
});
