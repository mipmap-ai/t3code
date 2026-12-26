import type {
  BotMutationApplied,
  BotMutationResult,
  BotMutationStep,
} from "@t3tools/contracts/botFleet";
import type {
  BotCommand,
  ScheduledTaskDeleteInput,
  ScheduledTaskDeleteResult,
  ScheduledTaskError,
  ScheduledTaskMutationResult,
  ScheduledTaskUpsertInput,
  UltraBot,
} from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import type * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import {
  type BotMutationRequest,
  BotMutationStop,
  findMutationReceipt,
  isBotMutationStop,
  mutationBase,
  readBotRevision,
  recordMutationReceipt,
  type TriggerWriteGuard,
} from "./botMutations.ts";
import {
  isScheduledTaskError,
  type ScheduledTaskService,
  taskError,
} from "./ScheduledTaskService.ts";
import type {
  BotCommandOptions,
  ScheduledTaskDeleteOptions,
  ScheduledTaskUpsertOptions,
  UltraBotStore,
} from "./UltraBots.ts";

interface Host {
  readonly bots: UltraBotStore;
  readonly notifyChanged: Effect.Effect<void>;
  readonly wakeCloudSync: () => Effect.Effect<void>;
  readonly cancelForBot: (botId: string, clearGuards?: boolean) => Effect.Effect<void>;
  readonly resumeTriggers: (
    bot: UltraBot,
  ) => Effect.Effect<void, ScheduledTaskError | SqlError.SqlError | Schema.SchemaError>;
  readonly upsertWith: (
    input: ScheduledTaskUpsertInput,
    creatorBotId: string | undefined,
    options: ScheduledTaskUpsertOptions | undefined,
    guard?: TriggerWriteGuard,
  ) => Effect.Effect<ScheduledTaskMutationResult, ScheduledTaskError>;
  readonly deleteWith: (
    input: ScheduledTaskDeleteInput,
    options: ScheduledTaskDeleteOptions | undefined,
    guard?: TriggerWriteGuard,
  ) => Effect.Effect<ScheduledTaskDeleteResult, ScheduledTaskError>;
}

export const make = Effect.fnUntraced(function* (host: Host) {
  const sql = yield* SqlClient.SqlClient;

  const botCommand: ScheduledTaskService["Service"]["botCommand"] = Effect.fn(
    "ScheduledTaskService.botCommand",
  )(function* (input: BotCommand, options?: BotCommandOptions) {
    const previous =
      input.type === "delete" || input.type === "setEnabled"
        ? yield* host.bots.load(input.id).pipe(Effect.orElseSucceed(() => null))
        : input.type === "save" && !input.create
          ? yield* host.bots.load(input.bot.id).pipe(Effect.orElseSucceed(() => null))
          : null;

    const result = yield* host.bots.command(input, host.resumeTriggers, options);

    if (input.type === "delete") {
      yield* host.cancelForBot(input.id, true);
    } else if (input.type === "setEnabled" && !input.enabled) {
      yield* host.cancelForBot(input.id);
    }

    let cloudRelevant = false;
    if (input.type === "delete" && previous?.bot.cloudMode !== undefined) {
      cloudRelevant = true;
    } else if (input.type === "setEnabled" && previous?.bot.cloudMode !== undefined) {
      cloudRelevant = true;
    } else if (input.type === "save") {
      // Reload the committed Bot so concurrent cloudMode/enabled edits preserved under lock are observed.
      const saved = yield* host.bots.load(input.bot.id).pipe(Effect.orElseSucceed(() => null));
      const unlinkedFromCloud =
        saved?.bot.cloudMode === undefined &&
        (previous?.bot.cloudMode !== undefined ||
          (options?.patchFields?.has("cloudMode") === true && input.bot.cloudMode === undefined));
      if (unlinkedFromCloud) {
        if (saved?.bot.enabled === true) {
          yield* host.resumeTriggers(saved.bot).pipe(Effect.ignore);
        }
        cloudRelevant = true;
      } else if (saved?.bot.cloudMode !== undefined || input.bot.cloudMode !== undefined) {
        cloudRelevant = true;
      }
    }

    if (cloudRelevant) {
      yield* host.wakeCloudSync();
    }
    if (input.type !== "history") yield* host.notifyChanged;
    return result;
  });

  const patchBot: ScheduledTaskService["Service"]["patchBot"] = Effect.fn(
    "ScheduledTaskService.patchBot",
  )(function* (request, resolve) {
    const result = yield* host.bots.patch(request, resolve, host.resumeTriggers);
    if (result.status !== "applied") return result;
    // A replay re-announces the live catalog: the first attempt may have been interrupted
    // after commit but before notifying, and subscribers would otherwise stay stale.
    if (result.revision !== request.expectedRevision) yield* host.notifyChanged;
    if (result.replayed) return result;
    if (result.changedFields.length > 0) {
      const saved = yield* host.bots.load(request.botId).pipe(Effect.orElseSucceed(() => null));
      if (saved?.bot.cloudMode !== undefined) yield* host.wakeCloudSync();
    }
    return result;
  });

  type TriggerStep = Extract<BotMutationStep, { type: "upsertTrigger" | "deleteTrigger" }>;

  /**
   * One trigger step under the Bot's lock. The target is checked before any secret is spent and
   * again inside the write, where the receipt commits with it.
   */
  const mutateTrigger = Effect.fn("ScheduledTaskService.mutateTrigger")(function* (
    request: BotMutationRequest<TriggerStep>,
  ) {
    const { step } = request;
    const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
      Effect.provideService(effect, SqlClient.SqlClient, sql);
    const checkTarget = withSql(
      Effect.gen(function* () {
        const botRevision = yield* readBotRevision(step.botId);
        if (botRevision === undefined)
          return yield* BotMutationStop.rejected(
            request,
            "not_found",
            "Bot no longer exists.",
            "bot",
          );
        if (step.expectedBotRevision !== undefined && botRevision !== step.expectedBotRevision)
          return yield* BotMutationStop.conflict(
            request,
            "bot",
            step.expectedBotRevision,
            botRevision,
          );
        const [task] = yield* sql<{ bot_id: string | null; revision: number | null }>`
          SELECT t.bot_id, r.revision FROM scheduled_tasks t
          LEFT JOIN scheduled_task_revisions r ON r.task_id = t.task_id
          WHERE t.task_id = ${step.triggerId}`;
        const expected = step.expectedTriggerRevision;
        if (task === undefined) {
          if (expected === null) return;
          return yield* BotMutationStop.rejected(
            request,
            "not_found",
            "Trigger no longer exists.",
            "trigger",
          );
        }
        if (task.bot_id !== step.botId)
          return yield* BotMutationStop.rejected(
            request,
            "foreign",
            "That trigger belongs to something else.",
            "trigger",
          );
        const current = task.revision ?? 1;
        if (expected !== current)
          return yield* BotMutationStop.conflict(request, "trigger", expected, current);
      }),
    );
    let applied: BotMutationApplied | undefined;
    const guard: TriggerWriteGuard = {
      beforeWrite: checkTarget,
      afterWrite: withSql(
        Effect.gen(function* () {
          const botRevision = yield* readBotRevision(step.botId);
          const [task] = yield* sql<{ revision: number }>`
            SELECT revision FROM scheduled_task_revisions WHERE task_id = ${step.triggerId}`;
          applied = yield* recordMutationReceipt(request, {
            ...(botRevision === undefined ? {} : { botRevision }),
            ...(step.type === "upsertTrigger" && task !== undefined
              ? { triggerRevision: task.revision }
              : {}),
          });
        }),
      ),
    };

    const run = Effect.gen(function* () {
      const receipt = yield* sql.withTransaction(withSql(findMutationReceipt(request)));
      if (receipt !== undefined) {
        // The first attempt may have committed without announcing it.
        const owner = yield* host.bots.load(step.botId).pipe(Effect.orElseSucceed(() => null));
        if (owner?.bot.cloudMode !== undefined) yield* host.wakeCloudSync();
        yield* host.notifyChanged;
        return receipt;
      }
      yield* checkTarget;
      const options = {
        expectedBotId: step.botId,
        ...(request.grant === undefined ? {} : { grant: request.grant }),
      };
      if (step.type === "deleteTrigger") {
        yield* host.deleteWith({ id: step.triggerId }, options, guard);
      } else {
        const { bot } = yield* host.bots.load(step.botId);
        yield* host.upsertWith(
          {
            botId: step.botId,
            id: step.triggerId,
            requireExisting: step.expectedTriggerRevision !== null,
            ...step.trigger,
            projectId: bot.projectId,
            workspaceStrategy: { type: "root" },
            modelSelection: bot.modelSelection,
            runtimeMode: bot.runtimeMode,
            interactionMode: bot.interactionMode,
          },
          undefined,
          { ...options, requireAbsent: step.expectedTriggerRevision === null },
          guard,
        );
      }
      if (applied === undefined)
        return yield* taskError("The trigger change committed without a receipt.", {
          taskId: step.triggerId,
        });
      return applied;
    });

    return yield* host.bots.withBotLock(step.botId, run).pipe(
      Effect.catch((failure): Effect.Effect<BotMutationResult, ScheduledTaskError> => {
        if (isBotMutationStop(failure)) return Effect.succeed(failure.result);
        if (!isScheduledTaskError(failure))
          return Effect.fail(
            taskError("Could not apply the trigger change.", {
              taskId: step.triggerId,
              cause: failure,
            }),
          );
        if (isBotMutationStop(failure.cause)) return Effect.succeed(failure.cause.result);
        // Refusals carry no cause; anything else leaves the outcome unknown to the caller.
        if (failure.cause !== undefined) return Effect.fail(failure);
        return Effect.succeed({
          status: "rejected" as const,
          ...mutationBase(request),
          reason: "refused" as const,
          message: failure.message,
          target: "trigger" as const,
        });
      }),
    );
  });

  const mutate: ScheduledTaskService["Service"]["mutate"] = Effect.fn(
    "ScheduledTaskService.mutate",
  )(function* (request) {
    const { step } = request;
    if (step.type === "upsertTrigger" || step.type === "deleteTrigger")
      return yield* mutateTrigger({ ...request, step });
    const previous =
      step.type === "deleteBot"
        ? yield* host.bots.load(step.botId).pipe(Effect.orElseSucceed(() => null))
        : null;
    const result = yield* host.bots.mutateBot({ ...request, step });
    if (result.status !== "applied") return result;
    if (step.type === "deleteBot" && !result.replayed) yield* host.cancelForBot(step.botId, true);
    // A replay has no previous row to tell us whether a deletion still needs syncing.
    const cloudRelevant =
      step.type === "createBot"
        ? step.bot.cloudMode !== undefined
        : result.replayed || previous?.bot.cloudMode !== undefined;
    if (cloudRelevant) yield* host.wakeCloudSync();
    yield* host.notifyChanged;
    return result;
  });

  return { botCommand, patchBot, mutate };
});
