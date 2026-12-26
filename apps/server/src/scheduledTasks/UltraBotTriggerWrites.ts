import { type ProjectId, ScheduledTaskId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { managedRuntimeModeDenial } from "@t3tools/contracts/managedPolicy";
import {
  ScheduledTask,
  type ScheduledTaskDeleteInput,
  type ScheduledTaskError,
  type ScheduledTaskUpsertInput,
  type UltraBot,
} from "@t3tools/contracts/scheduledTask";
import { isUnsignedWebhookTrigger } from "@t3tools/shared/botReadiness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import type { TriggerWriteGuard } from "./botMutations.ts";
import { isSameSchedule } from "./Schedule.ts";
import {
  decodeRow,
  decodeScheduleJson,
  isScheduledTaskError,
  iso,
  localNow,
  nextRunAt,
  requireFutureOnce,
  resolveThreadMode,
  scheduledTaskIdForCommand,
  type ScheduledTaskRow,
  type ScheduledTaskWebhookOrigin,
  taskError,
  webhookFilters,
} from "./ScheduledTaskService.ts";
import * as UltraBotCloud from "./UltraBotCloud.ts";
import * as UltraScheduledTaskPlacement from "./UltraScheduledTaskPlacement.ts";
import {
  botGrantDenial,
  canManageTrigger,
  type ScheduledTaskDeleteOptions,
  type ScheduledTaskUpsertOptions,
  taskGrantDenial,
  type UltraBotStore,
} from "./UltraBots.ts";

const UNSIGNED_FULL_ACCESS_WEBHOOK =
  "A Bot with full access needs a signed webhook. Set schedule.signature with a secretRef from request_secret, or lower the Bot's runtimeMode.";

const normalizeWebhookDedupe = (
  dedupe:
    | {
        readonly replayKey?: string | undefined;
        readonly coalesceKey?: string | undefined;
        readonly coalesceWindowSeconds?: number | undefined;
      }
    | undefined,
) =>
  dedupe === undefined ||
  (dedupe.replayKey === undefined &&
    dedupe.coalesceKey === undefined &&
    dedupe.coalesceWindowSeconds === undefined)
    ? {}
    : { dedupe };

/** What both trigger writes need from the scheduled task layer. */
interface TriggerWriteHost {
  readonly bots: UltraBotStore;
  readonly findTask: (
    id: ScheduledTaskId,
  ) => Effect.Effect<ScheduledTask | null, ScheduledTaskError>;
  readonly readWebhookOrigin: (typeof ScheduledTaskWebhookOrigin)["Service"];
  /** Reads on the caller's transaction, unlike `findTask`. */
  readonly getRowInTx: (
    id: ScheduledTaskId,
  ) => Effect.Effect<ReadonlyArray<ScheduledTaskRow>, SqlError.SqlError>;
  readonly notifyChanged: Effect.Effect<void>;
  readonly wakeCloudSync: () => Effect.Effect<void>;
  readonly cancelPendingEventTrigger: (
    taskId: ScheduledTaskId,
    clearGuards?: boolean,
  ) => Effect.Effect<void>;
}

interface UpsertHost extends TriggerWriteHost {
  readonly webhookPolicyBlock: string | undefined;
  readonly requireDestinationThread: (
    threadId: ThreadId,
    projectId: ProjectId,
    taskId: ScheduledTaskId,
  ) => Effect.Effect<void, ScheduledTaskError>;
  readonly resolveWorkspaceStrategy: (
    projectId: ProjectId,
    strategy: ScheduledTask["workspaceStrategy"],
  ) => Effect.Effect<ScheduledTask["workspaceStrategy"]>;
  readonly isNonGitProject: (projectId: ProjectId) => Effect.Effect<boolean>;
  readonly newWebhookToken: Effect.Effect<string, ScheduledTaskError>;
  readonly findWebhookCredentials: (
    id: ScheduledTaskId,
  ) => Effect.Effect<
    { readonly token: string | null; readonly secret: string | null } | null,
    ScheduledTaskError
  >;
  readonly saveTask: (
    task: ScheduledTask,
    requireExisting: boolean,
    sendMode: ScheduledTaskUpsertInput["sendMode"],
    /** The schedule this save read, when it left the schedule unchanged. */
    keptSchedule: ScheduledTask["schedule"] | null,
    /** The thread this save unbinds; any other stored thread is kept. */
    unboundThreadId: ThreadId | null,
    webhook: {
      readonly token: string | null;
      readonly secret: string | null;
      readonly secretChanged: boolean;
    },
    requireAbsent?: boolean,
  ) => Effect.Effect<void, ScheduledTaskError>;
  /** Runs inside the save's transaction. */
  readonly recordSecretChangedInTx: (taskId: string) => Effect.Effect<void, SqlError.SqlError>;
}

interface DeleteHost extends TriggerWriteHost {
  readonly deleteRow: (id: ScheduledTaskId) => Effect.Effect<void, ScheduledTaskError>;
  readonly forgetWebhookTask: (id: ScheduledTaskId) => Effect.Effect<void>;
}

export const makeUpsert = Effect.fnUntraced(function* (host: UpsertHost) {
  const {
    findTask,
    bots,
    webhookPolicyBlock,
    requireDestinationThread,
    resolveWorkspaceStrategy,
    isNonGitProject,
    newWebhookToken,
    findWebhookCredentials,
    readWebhookOrigin,
    getRowInTx,
    saveTask,
    notifyChanged,
    recordSecretChangedInTx,
    wakeCloudSync,
    cancelPendingEventTrigger,
  } = host;
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const secretRequests = yield* SecretRequests.SecretRequests;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const cloud = yield* UltraBotCloud.UltraBotCloud;

  const upsertWith = Effect.fn("ScheduledTaskService.upsert")(function* (
    input: ScheduledTaskUpsertInput,
    creatorBotId: string | undefined,
    options: ScheduledTaskUpsertOptions | undefined,
    guard?: TriggerWriteGuard,
  ) {
    const uuid =
      input.commandId === undefined
        ? yield* random
            .uuidV4()
            .pipe(
              Effect.mapError((cause) =>
                taskError("Could not generate schedule task id.", { cause }),
              ),
            )
        : null;
    const id =
      input.id ??
      (input.commandId
        ? scheduledTaskIdForCommand(input.commandId)
        : ScheduledTaskId.make(`scheduled-task:${uuid}`));

    const initialTask = yield* findTask(id);
    const lockBotId = options?.expectedBotId ?? input.botId ?? initialTask?.botId;
    // An unchanged destination is not validated (it may be archived). Inherit the
    // binding at commit time so a concurrent unbind cannot restore the old thread.
    const requestedThreadId =
      input.threadId === initialTask?.threadId ? null : (input.threadId ?? null);
    // Preserve a concurrent toggle or departure disable on an unrelated edit.
    const keepsEnabled =
      options?.preserveEnabled === true || initialTask?.enabled === input.enabled;

    const executeUpsert = Effect.gen(function* () {
      const now = yield* localNow;
      // Pre-check before any irreversible side effects (like consuming a secretRef) or async IO.
      const preTask = yield* findTask(id);
      if (options?.requireAbsent === true && preTask !== null) {
        return yield* taskError("Schedule task already exists.", { taskId: id });
      }
      if (input.requireExisting === true && preTask === null) {
        return yield* taskError("Schedule task not found.", { taskId: id });
      }
      if (
        preTask &&
        ((input.botId && preTask.botId !== input.botId) ||
          (input.id === undefined &&
            input.commandId !== undefined &&
            preTask.botId !== input.botId))
      ) {
        return yield* taskError("Cannot change a trigger's Bot.");
      }
      const preBotId = preTask?.botId ?? input.botId;
      if (options?.expectedBotId !== undefined && preBotId !== options.expectedBotId) {
        return yield* taskError("Cannot change a trigger's Bot.", { taskId: id });
      }
      const preBot = preBotId ? (yield* bots.load(preBotId)).bot : undefined;
      if (options?.grant !== undefined) {
        if (preBot !== undefined) {
          const denial = botGrantDenial(preBot, options.grant);
          if (denial !== undefined) return yield* taskError(denial, { taskId: id });
        }
        if (preTask !== null) {
          const denial = taskGrantDenial(preTask, options.grant);
          if (denial !== undefined) return yield* taskError(denial, { taskId: id });
        }
      }
      const preserveTitle = options?.preserveTitle === true;
      const preservePrompt = options?.preservePrompt === true;
      const preserveSchedule = options?.preserveSchedule === true;
      const preEnabled = keepsEnabled && preTask !== null ? preTask.enabled : input.enabled;
      const preScheduleType =
        preserveSchedule && preTask !== null ? preTask.schedule.type : input.schedule.type;
      const prePrompt = preservePrompt && preTask !== null ? preTask.prompt : input.prompt;
      if (options?.callingBotId !== undefined) {
        const callingBot = (yield* bots.load(options.callingBotId)).bot;
        if (callingBot.scheduling === "disabled") {
          return yield* taskError("Bot scheduling permission denied.", { taskId: id });
        }
        if (preTask !== null && !canManageTrigger(callingBot, preTask)) {
          return yield* taskError("Bot scheduling permission denied.", { taskId: id });
        }
        if (
          callingBot.scheduling === "self" &&
          (preBotId !== callingBot.id || preScheduleType === "webhook")
        ) {
          return yield* taskError("Bot scheduling permission denied.", { taskId: id });
        }
      }
      if (!preBot && !prePrompt.trim()) {
        return yield* taskError("A scheduled task needs a prompt.");
      }
      if (preBot && input.gateScript) {
        return yield* taskError("Bot triggers cannot run gate scripts.");
      }
      // A webhook task the policy blocks can still be edited while it is off.
      if (preEnabled && preScheduleType === "webhook" && webhookPolicyBlock !== undefined) {
        return yield* taskError(
          webhookPolicyBlock,
          input.id === undefined ? {} : { taskId: input.id },
        );
      }

      const preProjectId = preBot ? preBot.projectId : input.projectId;
      const preRuntimeMode = preBot ? preBot.runtimeMode : input.runtimeMode;
      const preThreadMode = preBot ? ("new_thread" as const) : resolveThreadMode(input, preTask);
      const preKeptThreadId = preBot
        ? null
        : (requestedThreadId ?? (input.unbindThread === true ? null : (preTask?.threadId ?? null)));
      const preMovedOffThread =
        !preBot &&
        preTask !== null &&
        preTask.projectId !== preProjectId &&
        preKeptThreadId === preTask.threadId;
      const preThreadId =
        preThreadMode === "new_thread" || preMovedOffThread ? null : preKeptThreadId;
      if (preThreadId !== null && preThreadId !== preTask?.threadId) {
        yield* requireDestinationThread(preThreadId, preProjectId, id);
      }
      // Refused on save rather than at run time; checked before consuming any webhook secretRef.
      const preModeDenial =
        preEnabled && preThreadId === null
          ? managedRuntimeModeDenial(managedPolicy.summary, preRuntimeMode)
          : undefined;
      if (preModeDenial !== undefined) return yield* taskError(preModeDenial, { taskId: id });

      const resolvedWorkspaceStrategy = preBot
        ? ({ type: "root" } as const)
        : yield* resolveWorkspaceStrategy(preProjectId, input.workspaceStrategy);
      const preNonGitProject =
        !preBot && resolvedWorkspaceStrategy.type === "worktree"
          ? yield* isNonGitProject(preProjectId)
          : false;
      const preGateScript = input.gateScript === undefined ? preTask?.gateScript : input.gateScript;
      const preRunsOn = UltraScheduledTaskPlacement.resolveScheduledTaskRunsOn({
        requested: input.runsOn,
        stored: preTask?.runsOn,
        botId: preBotId,
        threadId: preThreadId,
        threadMode: preThreadMode,
        gateScript: preGateScript,
        workspaceStrategy: resolvedWorkspaceStrategy,
        isNonGitProject: preNonGitProject,
      });
      if (preRunsOn._tag === "refused") {
        return yield* taskError(preRunsOn.message, { taskId: id });
      }

      const generatedWebhookToken =
        preScheduleType === "webhook" || input.schedule.type === "webhook"
          ? yield* newWebhookToken
          : null;

      let consumedSecretFromRef: string | undefined = undefined;
      if (
        !(preserveSchedule && preTask !== null) &&
        input.schedule.type === "webhook" &&
        input.schedule.signature != null &&
        input.schedule.signature.secretRef !== undefined
      ) {
        const existingCreds = preTask === null ? null : yield* findWebhookCredentials(id);
        const replay = input.commandId !== undefined && existingCreds?.secret != null;
        const fromRef = yield* secretRequests
          .consume({ ref: input.schedule.signature.secretRef, projectId: preProjectId })
          .pipe(
            Effect.catch((error) =>
              replay ? Effect.undefined : Effect.fail(taskError(error.message, { taskId: id })),
            ),
          );
        consumedSecretFromRef = fromRef;
      }

      const origin = yield* readWebhookOrigin;

      const commitResult = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (guard !== undefined) yield* guard.beforeWrite;
            const [latestRow] = yield* getRowInTx(id);
            if (options?.requireAbsent === true && latestRow !== undefined) {
              return yield* taskError("Schedule task already exists.", { taskId: id });
            }
            if (input.requireExisting === true && latestRow === undefined) {
              return yield* taskError("Schedule task not found.", { taskId: id });
            }
            const cloudBotIdsInTx =
              latestRow?.bot_id != null
                ? yield* sql<{ id: string }>`
                    SELECT id FROM ultra_bots WHERE json_extract(definition,'$.cloudMode') IS NOT NULL
                  `.pipe(Effect.map((rows) => new Set(rows.map((r) => r.id))))
                : null;
            const latestTask =
              latestRow === undefined
                ? null
                : yield* decodeRow(latestRow, origin, cloudBotIdsInTx, cloud?.origin ?? null);
            if (
              latestTask &&
              ((input.botId && latestTask.botId !== input.botId) ||
                (input.id === undefined &&
                  input.commandId !== undefined &&
                  latestTask.botId !== input.botId))
            ) {
              return yield* taskError("Cannot change a trigger's Bot.");
            }
            const botId = latestTask?.botId ?? input.botId;
            if (options?.expectedBotId !== undefined && botId !== options.expectedBotId) {
              return yield* taskError("Cannot change a trigger's Bot.", { taskId: id });
            }
            const bot = botId ? (yield* bots.load(botId)).bot : undefined;
            if (options?.grant !== undefined) {
              if (bot !== undefined) {
                const denial = botGrantDenial(bot, options.grant);
                if (denial !== undefined) return yield* taskError(denial, { taskId: id });
              }
              if (latestTask !== null) {
                const denial = taskGrantDenial(latestTask, options.grant);
                if (denial !== undefined) return yield* taskError(denial, { taskId: id });
              }
            }
            const preserveLiveSchedule = preserveSchedule && latestTask !== null;
            const effectiveScheduleType = preserveLiveSchedule
              ? latestTask.schedule.type
              : input.schedule.type;
            const effectiveTitle =
              preserveTitle && latestTask !== null ? latestTask.title : input.title;
            const effectivePrompt =
              preservePrompt && latestTask !== null ? latestTask.prompt : input.prompt;
            const effectiveEnabled =
              keepsEnabled && latestTask !== null ? latestTask.enabled : input.enabled;

            if (options?.callingBotId !== undefined) {
              const callingBot = (yield* bots.load(options.callingBotId)).bot;
              if (callingBot.scheduling === "disabled") {
                return yield* taskError("Bot scheduling permission denied.", { taskId: id });
              }
              if (latestTask !== null && !canManageTrigger(callingBot, latestTask)) {
                return yield* taskError("Bot scheduling permission denied.", { taskId: id });
              }
              if (
                callingBot.scheduling === "self" &&
                (botId !== callingBot.id || effectiveScheduleType === "webhook")
              ) {
                return yield* taskError("Bot scheduling permission denied.", { taskId: id });
              }
            }
            if (!bot && !effectivePrompt.trim()) {
              return yield* taskError("A scheduled task needs a prompt.");
            }
            if (bot && input.gateScript) {
              return yield* taskError("Bot triggers cannot run gate scripts.");
            }

            const effectiveInput = bot
              ? {
                  ...input,
                  title: effectiveTitle,
                  prompt: effectivePrompt,
                  enabled: effectiveEnabled,
                  projectId: bot.projectId,
                  modelSelection: bot.modelSelection,
                  runtimeMode: bot.runtimeMode,
                  interactionMode: bot.interactionMode,
                  threadId: null,
                  threadMode: "new_thread" as const,
                  // A Bot queues its own runs, so its triggers never steer.
                  sendMode: "queue" as const,
                  workspaceStrategy: { type: "root" as const },
                }
              : {
                  ...input,
                  title: effectiveTitle,
                  prompt: effectivePrompt,
                  enabled: effectiveEnabled,
                  threadId: requestedThreadId,
                };

            if (
              effectiveInput.enabled &&
              effectiveScheduleType === "webhook" &&
              webhookPolicyBlock !== undefined
            ) {
              return yield* taskError(
                webhookPolicyBlock,
                input.id === undefined ? {} : { taskId: input.id },
              );
            }

            const threadMode = resolveThreadMode(effectiveInput, latestTask);
            const keptThreadId =
              effectiveInput.threadId ??
              (effectiveInput.unbindThread === true ? null : (latestTask?.threadId ?? null));
            const movedOffThread =
              latestTask !== null &&
              latestTask.projectId !== effectiveInput.projectId &&
              keptThreadId === latestTask.threadId;
            const threadId = threadMode === "new_thread" || movedOffThread ? null : keptThreadId;

            const modeDenial =
              effectiveInput.enabled && threadId === null
                ? managedRuntimeModeDenial(managedPolicy.summary, effectiveInput.runtimeMode)
                : undefined;
            if (modeDenial !== undefined) return yield* taskError(modeDenial, { taskId: id });

            // Preserve live schedule (when caller omitted schedule via preserveSchedule) or
            // omitted advanced webhook fields against the LIVE row inside the write lock,
            // while explicit null/[]/{} clear the corresponding field.
            const latestWebhook =
              latestTask?.schedule.type === "webhook" ? latestTask.schedule : null;
            const schedule: ScheduledTask["schedule"] = preserveLiveSchedule
              ? latestTask.schedule
              : effectiveInput.schedule.type === "webhook"
                ? {
                    type: "webhook",
                    signature:
                      effectiveInput.schedule.signature === undefined
                        ? (latestWebhook?.signature ?? null)
                        : effectiveInput.schedule.signature === null
                          ? null
                          : {
                              header: effectiveInput.schedule.signature.header.toLowerCase(),
                              encoding: effectiveInput.schedule.signature.encoding,
                              prefix: effectiveInput.schedule.signature.prefix,
                            },
                    maxDeliveryAgeMinutes:
                      effectiveInput.schedule.maxDeliveryAgeMinutes === undefined
                        ? (latestWebhook?.maxDeliveryAgeMinutes ?? null)
                        : effectiveInput.schedule.maxDeliveryAgeMinutes,
                    ...(effectiveInput.schedule.dedupe === undefined
                      ? normalizeWebhookDedupe(latestWebhook?.dedupe)
                      : normalizeWebhookDedupe(effectiveInput.schedule.dedupe)),
                    ...webhookFilters(
                      effectiveInput.schedule.filters === undefined
                        ? latestWebhook?.filters
                        : effectiveInput.schedule.filters,
                    ),
                  }
                : effectiveInput.schedule.type === "once"
                  ? {
                      type: "once",
                      runAt: iso(DateTime.makeUnsafe(effectiveInput.schedule.runAt)),
                    }
                  : effectiveInput.schedule;

            let webhook: {
              readonly token: string | null;
              readonly secret: string | null;
              readonly secretChanged: boolean;
            };
            if (preserveLiveSchedule) {
              if (schedule.type === "webhook") {
                const token = latestRow?.webhook_token ?? generatedWebhookToken;
                const secret =
                  schedule.signature == null ? null : (latestRow?.webhook_secret ?? null);
                if (schedule.signature != null && secret === null) {
                  return yield* taskError("A webhook signature check needs a signing secret.", {
                    taskId: id,
                  });
                }
                webhook = { token, secret, secretChanged: false };
              } else {
                webhook = { token: null, secret: null, secretChanged: false };
              }
            } else if (effectiveInput.schedule.type === "webhook") {
              const token = latestRow?.webhook_token ?? generatedWebhookToken;
              const signatureInput = effectiveInput.schedule.signature;
              const effectiveSignature = schedule.type === "webhook" ? schedule.signature : null;
              const provided =
                signatureInput?.secretRef === undefined
                  ? signatureInput?.secret
                  : consumedSecretFromRef;
              const secret =
                effectiveSignature == null ? null : (provided ?? latestRow?.webhook_secret ?? null);
              const secretChanged =
                signatureInput === null || provided !== undefined || latestRow === undefined;
              if (effectiveSignature != null && secret === null) {
                return yield* taskError("A webhook signature check needs a signing secret.", {
                  taskId: id,
                });
              }
              webhook = { token, secret, secretChanged };
            } else {
              webhook = { token: null, secret: null, secretChanged: true };
            }

            // An unsigned webhook saved before this rule can still be edited while it is off.
            const pausesUnsignedWebhook =
              !effectiveInput.enabled &&
              latestTask !== null &&
              isUnsignedWebhookTrigger(latestTask);
            if (
              bot?.runtimeMode === "full-access" &&
              schedule.type === "webhook" &&
              webhook.secret === null &&
              !pausesUnsignedWebhook
            ) {
              return yield* taskError(UNSIGNED_FULL_ACCESS_WEBHOOK, { taskId: id });
            }

            if (bot?.cloudMode !== undefined && (effectiveInput.enabled || latestTask === null)) {
              const localTz = DateTime.zoneToString(DateTime.zoneMakeLocal());
              const cloudValidationError = UltraBotCloud.validateCloudSyncTrigger({
                taskId: id,
                botId: bot.id,
                title: effectiveInput.title,
                timeZone: UltraBotCloud.isValidCloudTimeZone(localTz) ? localTz : "UTC",
                schedule,
                webhookToken: webhook.token,
                webhookSecret: webhook.secret,
              });
              if (cloudValidationError !== null) {
                return yield* taskError(cloudValidationError, { taskId: id });
              }
            }

            const scheduleUnchanged =
              latestTask !== null &&
              latestTask.enabled === effectiveInput.enabled &&
              isSameSchedule(latestTask.schedule, schedule);
            if (!scheduleUnchanged) {
              yield* requireFutureOnce({ enabled: effectiveInput.enabled, schedule }, now, id);
            }
            const gateScript =
              effectiveInput.gateScript === undefined
                ? latestTask?.gateScript
                : effectiveInput.gateScript;
            const resolvedRunsOn = UltraScheduledTaskPlacement.resolveScheduledTaskRunsOn({
              requested: effectiveInput.runsOn,
              stored: latestTask?.runsOn,
              botId,
              threadId,
              threadMode,
              gateScript,
              workspaceStrategy: bot ? { type: "root" } : resolvedWorkspaceStrategy,
              isNonGitProject: bot ? false : preNonGitProject,
            });
            if (resolvedRunsOn._tag === "refused") {
              return yield* taskError(resolvedRunsOn.message, { taskId: id });
            }
            const creator = latestTask ? latestTask.creatorBotId : creatorBotId;
            const { createdFrom } = latestTask ?? initialTask ?? effectiveInput;
            const task: ScheduledTask = {
              id,
              ...(botId ? { botId } : {}),
              ...(creator ? { creatorBotId: creator } : {}),
              title: effectiveInput.title,
              prompt: effectiveInput.prompt,
              enabled: effectiveInput.enabled,
              schedule,
              projectId: effectiveInput.projectId,
              threadId,
              threadMode,
              // Omitted keeps the stored mode, so clients and tools that predate it keep it on re-save.
              sendMode: effectiveInput.sendMode ?? latestTask?.sendMode ?? "queue",
              runsOn: resolvedRunsOn.runsOn,
              workspaceStrategy: bot ? { type: "root" } : resolvedWorkspaceStrategy,
              modelSelection: effectiveInput.modelSelection,
              runtimeMode: effectiveInput.runtimeMode,
              interactionMode: effectiveInput.interactionMode,
              createdBy:
                latestTask?.createdBy ??
                initialTask?.createdBy ??
                effectiveInput.createdBy ??
                "user",
              creationSource: latestTask?.creationSource ?? effectiveInput.creationSource ?? "web",
              ...(createdFrom === undefined ? {} : { createdFrom }),
              createdAt: latestTask?.createdAt ?? iso(now),
              updatedAt: iso(now),
              nextRunAt: scheduleUnchanged
                ? latestTask.nextRunAt
                : nextRunAt({ enabled: effectiveInput.enabled, schedule }, now),
              lastRunAt: latestTask?.lastRunAt ?? null,
              lastRunStatus: latestTask?.lastRunStatus ?? "never",
              lastRunError: latestTask?.lastRunError ?? null,
              ...(latestTask?.lastRunQueued === true ? { lastRunQueued: true } : {}),
              ...(latestTask?.lastRunInProgress === true ? { lastRunInProgress: true } : {}),
              ...(latestTask?.lastRunElsewhere === undefined
                ? {}
                : { lastRunElsewhere: latestTask.lastRunElsewhere }),
              runCount: latestTask?.runCount ?? 0,
              ...(gateScript == null ? {} : { gateScript }),
            };
            yield* saveTask(
              task,
              input.requireExisting === true,
              effectiveInput.sendMode,
              scheduleUnchanged ? latestTask.schedule : null,
              threadId === null && effectiveInput.unbindThread === true
                ? (latestTask?.threadId ?? null)
                : null,
              webhook,
              options?.requireAbsent === true,
            );
            if (
              bot?.cloudMode !== undefined &&
              webhook.secretChanged &&
              latestRow !== undefined &&
              latestRow.webhook_secret === webhook.secret
            ) {
              yield* recordSecretChangedInTx(id);
            }
            const scheduleChanged =
              latestTask !== null && !isSameSchedule(latestTask.schedule, schedule);
            if (guard !== undefined) yield* guard.afterWrite;
            return {
              task,
              isCloudBot: bot?.cloudMode !== undefined,
              cancelPendingEvent:
                latestTask !== null && (!effectiveInput.enabled || scheduleChanged),
              clearEventGuards: scheduleChanged,
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not save schedule task.", { taskId: id, cause }),
          ),
        );

      if (commitResult.cancelPendingEvent) {
        yield* cancelPendingEventTrigger(id, commitResult.clearEventGuards);
      }
      if (commitResult.isCloudBot) {
        yield* wakeCloudSync();
      }
      yield* notifyChanged;
      return { task: (yield* findTask(id)) ?? commitResult.task };
    });

    // A guarded write runs inside the caller's hold of the Bot lock.
    return guard === undefined && options !== undefined && lockBotId !== undefined
      ? yield* bots.withBotLock(lockBotId, executeUpsert)
      : yield* executeUpsert;
  });

  const checkEnable = Effect.fn("ScheduledTaskService.checkEnable")(function* (
    existing: Pick<ScheduledTask, "id" | "schedule" | "runtimeMode" | "threadId"> & {
      readonly webhook: { readonly hasSecret: boolean } | undefined;
    },
    owner: Pick<UltraBot, "runtimeMode"> | null,
  ) {
    if (existing.schedule.type === "webhook" && webhookPolicyBlock !== undefined) {
      return yield* taskError(webhookPolicyBlock, { taskId: existing.id });
    }
    if (owner?.runtimeMode === "full-access" && isUnsignedWebhookTrigger(existing)) {
      return yield* taskError(UNSIGNED_FULL_ACCESS_WEBHOOK, { taskId: existing.id });
    }
    const modeDenial =
      existing.threadId === null
        ? managedRuntimeModeDenial(managedPolicy.summary, existing.runtimeMode)
        : undefined;
    if (modeDenial !== undefined) {
      return yield* taskError(modeDenial, { taskId: existing.id });
    }
  });

  const resumeTriggers = Effect.fn("ScheduledTaskService.resumeTriggers")(function* (
    bot: UltraBot,
  ) {
    const now = yield* localNow;
    // Webhooks go last: one caller ignores refusals, and a refused webhook must not leave the
    // Bot's timers unscheduled.
    const rows = yield* sql<
      Pick<ScheduledTaskRow, "task_id" | "schedule_json" | "next_run_at" | "webhook_secret">
    >`SELECT task_id,schedule_json,next_run_at,webhook_secret FROM scheduled_tasks WHERE bot_id=${bot.id} AND enabled=1
      ORDER BY json_extract(schedule_json,'$.type')='webhook', created_at, task_id`;
    for (const row of rows) {
      const id = ScheduledTaskId.make(row.task_id);
      const schedule = yield* decodeScheduleJson(row.schedule_json);
      if (schedule.type === "once" && row.next_run_at === null) continue;
      yield* checkEnable(
        {
          id,
          schedule,
          runtimeMode: bot.runtimeMode,
          threadId: null,
          webhook: { hasSecret: row.webhook_secret !== null },
        },
        bot,
      );
      const task = { enabled: true, schedule };
      yield* requireFutureOnce(task, now, id);
      yield* sql`UPDATE scheduled_tasks SET next_run_at=${nextRunAt(task, now)}, updated_at=${iso(now)} WHERE task_id=${id}`;
    }
  });

  return { upsertWith, checkEnable, resumeTriggers };
});

export const makeDelete = Effect.fnUntraced(function* (host: DeleteHost) {
  const {
    findTask,
    bots,
    deleteRow,
    forgetWebhookTask,
    readWebhookOrigin,
    getRowInTx,
    notifyChanged,
    wakeCloudSync,
    cancelPendingEventTrigger,
  } = host;
  const sql = yield* SqlClient.SqlClient;
  const cloud = yield* UltraBotCloud.UltraBotCloud;

  const deleteWith = Effect.fn("ScheduledTaskService.delete")(function* (
    input: ScheduledTaskDeleteInput,
    options: ScheduledTaskDeleteOptions | undefined,
    guard?: TriggerWriteGuard,
  ) {
    const initial = yield* findTask(input.id).pipe(Effect.orElseSucceed(() => null));
    const lockBotId = options?.expectedBotId ?? initial?.botId;

    const executeDelete = Effect.gen(function* () {
      if (options === undefined) {
        const owner =
          initial?.botId !== undefined
            ? yield* bots.load(initial.botId).pipe(Effect.orElseSucceed(() => null))
            : null;
        yield* deleteRow(input.id);
        yield* cancelPendingEventTrigger(input.id, true);
        yield* forgetWebhookTask(input.id);
        if (owner?.bot.cloudMode !== undefined) {
          yield* wakeCloudSync();
        }
        yield* notifyChanged;
        return { id: input.id };
      }

      const origin = yield* readWebhookOrigin;
      const wasCloudBot = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (guard !== undefined) yield* guard.beforeWrite;
            const [latestRow] = yield* getRowInTx(input.id);
            if (latestRow === undefined) return false;
            const cloudBotIdsInTx =
              latestRow.bot_id != null
                ? yield* sql<{ id: string }>`
                    SELECT id FROM ultra_bots WHERE json_extract(definition,'$.cloudMode') IS NOT NULL
                  `.pipe(Effect.map((rows) => new Set(rows.map((r) => r.id))))
                : null;
            const latestTask = yield* decodeRow(
              latestRow,
              origin,
              cloudBotIdsInTx,
              cloud?.origin ?? null,
            );
            if (options.expectedBotId !== undefined && latestTask.botId !== options.expectedBotId) {
              return yield* taskError("Task does not belong to that Bot.", { taskId: input.id });
            }
            const ownerBot =
              latestTask.botId !== undefined ? (yield* bots.load(latestTask.botId)).bot : undefined;
            if (options.grant !== undefined) {
              const taskDenial = taskGrantDenial(latestTask, options.grant);
              if (taskDenial !== undefined) {
                return yield* taskError(taskDenial, { taskId: input.id });
              }
              if (ownerBot !== undefined) {
                const botDenial = botGrantDenial(ownerBot, options.grant);
                if (botDenial !== undefined) {
                  return yield* taskError(botDenial, { taskId: input.id });
                }
              }
            }
            if (options.callingBotId !== undefined) {
              const callingBot = (yield* bots.load(options.callingBotId)).bot;
              if (
                callingBot.scheduling === "disabled" ||
                !canManageTrigger(callingBot, latestTask)
              ) {
                return yield* taskError("Bot scheduling permission denied.", {
                  taskId: input.id,
                });
              }
            }
            yield* sql`DELETE FROM scheduled_task_webhook_deliveries WHERE task_id = ${input.id}`;
            yield* sql`DELETE FROM scheduled_tasks WHERE task_id = ${input.id}`;
            if (guard !== undefined) yield* guard.afterWrite;
            return ownerBot?.cloudMode !== undefined;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isScheduledTaskError(cause)
              ? cause
              : taskError("Could not delete schedule task.", { taskId: input.id, cause }),
          ),
        );

      yield* cancelPendingEventTrigger(input.id, true);
      yield* forgetWebhookTask(input.id);
      if (wasCloudBot) yield* wakeCloudSync();
      yield* notifyChanged;
      return { id: input.id };
    });

    return guard === undefined && options !== undefined && lockBotId !== undefined
      ? yield* bots.withBotLock(lockBotId, executeDelete)
      : yield* executeDelete;
  });

  return deleteWith;
});
