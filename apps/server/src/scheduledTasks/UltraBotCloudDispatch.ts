import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { managedRuntimeModeDenial } from "@t3tools/contracts/managedPolicy";
import type { ScheduledTask, ScheduledTaskError, UltraBot } from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { routineSpan } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  decodeRow,
  decodeScheduleJson,
  decodeTaskId,
  dispatchErrorMessage,
  isScheduledTaskError,
  localNow,
  PROMPT_TOO_LONG,
  ScheduledTaskWebhookOrigin,
  type ScheduledTaskRow,
  type WebhookDeliverySkipped,
  type WebhookTriggerRequest,
} from "./ScheduledTaskService.ts";
import * as UltraBotCloud from "./UltraBotCloud.ts";
import {
  CloudDispatchFenced,
  type CloudDispatchFence,
  type CloudWebhookTriggerResult,
  isCloudDispatchFenced,
} from "./UltraBotCloudFence.ts";
import {
  CLOUD_SYNC_REJECTED_ERROR,
  CLOUD_SYNC_SKIPPED_PREFIX,
  type CloudSyncIntentRow,
  type CloudSyncMetaRow,
  currentCloudTimeZone,
  isCloudSyncClean,
  isIntentQuarantined,
  type UltraBotCloudSync,
} from "./UltraBotCloudSync.ts";
import type { UltraBotStore } from "./UltraBots.ts";
import { formatEventDetails } from "./UltraEventTriggers.ts";

const CLOUD_RECONCILE_INTERVAL_MS = 60_000;
const CLOUD_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

interface PolledCloudTaskSnapshot {
  readonly taskId: string;
  readonly botId: string;
  readonly createdAt: string;
  readonly scheduleJson: string;
  readonly title: string;
  readonly webhookToken: string | null;
  readonly webhookSecret: string | null;
  readonly botCloudMode: "pinned" | "any";
}

interface CloudDispatchContext {
  readonly pollServerTimeMs: number;
  readonly pollReceivedAtMs: number;
  readonly polledCloudMode: "pinned" | "any" | undefined;
  readonly polledRevision: number;
  readonly polledTimeZone: string;
  readonly polledTaskSnapshot: PolledCloudTaskSnapshot | undefined;
}

interface Host {
  readonly bots: UltraBotStore;
  readonly cloudSync: UltraBotCloudSync;
  readonly webhookPolicyBlock: string | undefined;
  readonly getRowInTx: (
    id: ScheduledTaskId,
  ) => Effect.Effect<ReadonlyArray<ScheduledTaskRow>, SqlError.SqlError>;
  readonly findWebhookCredentials: (
    id: ScheduledTaskId,
  ) => Effect.Effect<{ readonly token: string | null } | null, ScheduledTaskError>;
  readonly runTask: (
    task: ScheduledTask,
    trigger: "cloud_scheduled",
    webhook: undefined,
    slot: undefined,
    cloudDispatch: CloudDispatchFence,
    eventDetails: string | undefined,
  ) => Effect.Effect<
    {
      readonly task: ScheduledTask;
      readonly dispatchFailed: boolean;
      readonly skippedReason?: string;
    },
    ScheduledTaskError | CloudDispatchFenced | WebhookDeliverySkipped
  >;
  readonly triggerCloudWebhook: (
    request: WebhookTriggerRequest,
    dispatchId: string,
    fence: CloudDispatchFence,
  ) => Effect.Effect<CloudWebhookTriggerResult, ScheduledTaskError>;
}

/** Polls the control plane for this host's Bot runs; does nothing when no cloud is configured. */
export const register = Effect.fnUntraced(function* (host: Host) {
  const { active, wake: wakeCloudSync } = host.cloudSync;
  if (active === null) return;
  const {
    cloud,
    cloudRuntime,
    readCloudSyncMetaAndIntents,
    readCloudSyncSnapshot,
    syncCloudState,
  } = active;
  const {
    bots,
    webhookPolicyBlock,
    getRowInTx,
    findWebhookCredentials,
    runTask,
    triggerCloudWebhook,
  } = host;
  const sql = yield* SqlClient.SqlClient;
  const scheduler = yield* Scheduler.Scheduler;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const resources = yield* Effect.serviceOption(HostResources);
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const readWebhookOrigin = yield* ScheduledTaskWebhookOrigin;
  const serviceScope = yield* Effect.scope;

  const revalidateCloudDispatchInTx = Effect.fnUntraced(function* (
    dispatch: UltraBotCloud.CloudPollDispatch,
    ctx: CloudDispatchContext,
  ) {
    const taskIdOption = decodeTaskId(dispatch.taskId);
    if (Option.isNone(taskIdOption)) {
      return {
        status: "ineligible" as const,
        shouldFailoverNack: ctx.polledCloudMode !== "pinned",
        ackOutcome: "skipped" as const,
        reason: "Invalid task ID.",
      };
    }
    const currentTimeZone = currentCloudTimeZone();
    const runtime = yield* Ref.get(cloudRuntime);
    const [metaRow] = yield* sql<CloudSyncMetaRow>`
        SELECT revision, synced_revision, last_synced_time_zone
        FROM ultra_bot_cloud_sync_meta
        WHERE singleton = 1
      `;
    const intents = yield* sql<CloudSyncIntentRow>`
        SELECT entity_type, entity_id, intent, revision
        FROM ultra_bot_cloud_sync_intents
        ORDER BY revision ASC, entity_type ASC, entity_id ASC, intent ASC
      `;
    const [row] = yield* getRowInTx(taskIdOption.value);
    const binding =
      row?.bot_id === dispatch.botId
        ? yield* bots.load(dispatch.botId).pipe(Effect.orElseSucceed(() => null))
        : null;
    const meta: CloudSyncMetaRow = metaRow ?? {
      revision: 0,
      synced_revision: 0,
      last_synced_time_zone: null,
    };

    const effectiveCloudMode = binding?.bot.cloudMode ?? ctx.polledCloudMode;
    const shouldFailoverNack = effectiveCloudMode !== "pinned";

    const runtimeDenial =
      binding === null
        ? "Bot not found locally."
        : managedRuntimeModeDenial(managedPolicy.summary, binding.bot.runtimeMode);

    if (
      row === undefined ||
      binding === null ||
      binding.bot.cloudMode === undefined ||
      !binding.bot.enabled ||
      row.enabled !== 1 ||
      runtimeDenial !== undefined
    ) {
      return {
        status: "ineligible" as const,
        shouldFailoverNack,
        ackOutcome: "disabled" as const,
        reason: runtimeDenial ?? "Host no longer eligible for this dispatch.",
      };
    }

    const botInvalid = UltraBotCloud.validateCloudSyncBot({
      botId: binding.bot.id,
      name: binding.bot.name,
      cloudMode: binding.bot.cloudMode,
    });
    if (botInvalid !== null) {
      return {
        status: "ineligible" as const,
        shouldFailoverNack,
        ackOutcome: "disabled" as const,
        reason: botInvalid,
      };
    }

    const schedule = yield* decodeScheduleJson(row.schedule_json).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (schedule === null) {
      return {
        status: "ineligible" as const,
        shouldFailoverNack,
        ackOutcome: "skipped" as const,
        reason: "Trigger schedule could not be decoded.",
      };
    }

    if (dispatch.kind === "webhook" && webhookPolicyBlock !== undefined) {
      return {
        status: "ineligible" as const,
        shouldFailoverNack,
        ackOutcome: "skipped" as const,
        reason: "Webhook blocked by local host policy.",
      };
    }

    const triggerInvalid = UltraBotCloud.validateCloudSyncTrigger({
      taskId: row.task_id,
      botId: binding.bot.id,
      title: row.title,
      timeZone: currentTimeZone,
      schedule,
      webhookToken: row.webhook_token,
      webhookSecret: row.webhook_secret,
    });
    if (triggerInvalid !== null) {
      return {
        status: "ineligible" as const,
        shouldFailoverNack,
        ackOutcome: "skipped" as const,
        reason: triggerInvalid,
      };
    }

    const polledTask = ctx.polledTaskSnapshot;
    const taskChanged =
      polledTask === undefined ||
      row.bot_id !== polledTask.botId ||
      row.created_at !== polledTask.createdAt ||
      row.schedule_json !== polledTask.scheduleJson ||
      row.title !== polledTask.title ||
      row.webhook_token !== polledTask.webhookToken ||
      row.webhook_secret !== polledTask.webhookSecret ||
      binding.bot.cloudMode !== polledTask.botCloudMode;

    if (
      !taskChanged &&
      ((dispatch.kind === "scheduled" &&
        (schedule.type === "webhook" || schedule.type === "event")) ||
        (dispatch.kind === "event" &&
          (schedule.type !== "event" ||
            dispatch.event?.type !== schedule.event ||
            (dispatch.event.type === "git.remote_ref.updated" &&
              dispatch.event.ref !== (schedule.ref ?? "HEAD")))) ||
        (dispatch.kind === "webhook" && schedule.type !== "webhook"))
    ) {
      return {
        status: "ineligible" as const,
        shouldFailoverNack: false,
        ackOutcome: "skipped" as const,
        reason:
          dispatch.kind === "webhook"
            ? "Malformed webhook dispatch."
            : "Trigger schedule type mismatch.",
      };
    }

    if (polledTask === undefined) {
      return {
        status: "ineligible" as const,
        shouldFailoverNack,
        ackOutcome: "skipped" as const,
        reason: "Trigger was not eligible in this poll.",
      };
    }

    if (
      !isCloudSyncClean(runtime, meta, intents, currentTimeZone) ||
      currentTimeZone !== ctx.polledTimeZone ||
      meta.revision !== ctx.polledRevision ||
      taskChanged
    ) {
      return {
        status: "stale_sync" as const,
        shouldFailoverNack,
        reason: "Cloud sync state or trigger definition changed since poll.",
      };
    }

    if (dispatch.kind === "scheduled" && schedule.type === "once") {
      const scheduledForMs = Date.parse(dispatch.scheduledFor);
      const runAtMs = Date.parse(schedule.runAt);
      if (Number.isFinite(scheduledForMs) && Number.isFinite(runAtMs) && scheduledForMs < runAtMs) {
        return {
          status: "stale_sync" as const,
          shouldFailoverNack,
          reason: "Dispatch predates the trigger's updated one-time schedule.",
        };
      }
    }

    return {
      status: "ok" as const,
      row,
      binding,
      schedule,
      shouldFailoverNack,
    };
  });

  const revalidateCloudDispatch = Effect.fn("ScheduledTaskService.revalidateCloudDispatch")(
    function* (dispatch: UltraBotCloud.CloudPollDispatch, ctx: CloudDispatchContext) {
      const origin = yield* readWebhookOrigin;
      const result = yield* sql
        .withTransaction(revalidateCloudDispatchInTx(dispatch, ctx))
        .pipe(NodeSqliteClient.readOnly);
      if (result.status !== "ok") return result;
      const task = yield* decodeRow(
        result.row,
        origin,
        new Set([result.binding.bot.id]),
        cloud.origin,
      );
      return {
        status: "ok" as const,
        task,
        binding: result.binding,
        schedule: result.schedule,
        shouldFailoverNack: result.shouldFailoverNack,
      };
    },
  );

  const executeCloudDispatch = Effect.fn("ScheduledTaskService.executeCloudDispatch")(function* (
    dispatch: UltraBotCloud.CloudPollDispatch,
    ctx: CloudDispatchContext,
  ) {
    const initialLeaseExpiresMs = Date.parse(dispatch.leaseExpiresAt);
    const estimatedServerNowMs = () =>
      localNow.pipe(
        Effect.map(
          (now) =>
            ctx.pollServerTimeMs + Math.max(0, DateTime.toEpochMillis(now) - ctx.pollReceivedAtMs),
        ),
      );

    interface CloudLeaseState {
      readonly expiresAtServerMs: number;
      readonly lost: boolean;
      readonly lostReason: string | null;
      readonly consecutiveRenewFailures: number;
    }

    const leaseStateRef = yield* Ref.make<CloudLeaseState>({
      expiresAtServerMs: initialLeaseExpiresMs,
      lost: !Number.isFinite(initialLeaseExpiresMs),
      lostReason: Number.isFinite(initialLeaseExpiresMs) ? null : "Invalid cloud lease expiry.",
      consecutiveRenewFailures: 0,
    });
    const leaseLostDeferred = yield* Deferred.make<string>();
    const renewPermit = yield* Semaphore.make(1);

    const markLeaseLost = (reason: string) =>
      Ref.update(leaseStateRef, (state) =>
        state.lost ? state : { ...state, lost: true, lostReason: reason },
      ).pipe(Effect.andThen(Deferred.succeed(leaseLostDeferred, reason)), Effect.asVoid);

    const checkLeaseLocally = Effect.gen(function* () {
      const serverNowMs = yield* estimatedServerNowMs();
      const state = yield* Ref.get(leaseStateRef);
      if (state.lost) {
        return {
          valid: false as const,
          reason: state.lostReason ?? "Cloud dispatch lease lost.",
        };
      }
      if (!Number.isFinite(state.expiresAtServerMs) || serverNowMs >= state.expiresAtServerMs) {
        const reason = "Cloud dispatch lease expired.";
        yield* markLeaseLost(reason);
        return { valid: false as const, reason };
      }
      return {
        valid: true as const,
        state,
        serverNowMs,
        remainingMs: state.expiresAtServerMs - serverNowMs,
      };
    });

    const renewLease = (commit: boolean) =>
      renewPermit.withPermits(1)(
        Effect.gen(function* () {
          const local = yield* checkLeaseLocally;
          if (!local.valid) return false;
          const renewStartedAtServerMs = local.serverNowMs;
          const renewResult = yield* Effect.raceFirst(
            Effect.result(
              cloud.renew({
                ...(commit ? { commit: true } : {}),
                dispatchId: dispatch.dispatchId,
                leaseToken: dispatch.leaseToken,
                leaseMs: cloud.leaseMs,
              }),
            ),
            Effect.sleep(Duration.millis(Math.max(1, local.remainingMs))).pipe(
              Effect.as("expired" as const),
            ),
          );
          if (renewResult === "expired") {
            yield* Effect.logWarning("Cloud dispatch lease expired while renewing", {
              dispatchId: dispatch.dispatchId,
              taskId: dispatch.taskId,
            });
            yield* markLeaseLost("Cloud dispatch lease expired.");
            return false;
          }
          if (Result.isSuccess(renewResult)) {
            const renewedExpiresAt = renewStartedAtServerMs + cloud.leaseMs;
            yield* Ref.update(leaseStateRef, (state) =>
              state.lost
                ? state
                : {
                    ...state,
                    expiresAtServerMs: renewedExpiresAt,
                    consecutiveRenewFailures: 0,
                  },
            );
            return !(yield* Ref.get(leaseStateRef)).lost;
          }
          const cause = renewResult.failure;
          yield* Effect.logWarning("Cloud dispatch lease renewal failed", {
            dispatchId: dispatch.dispatchId,
            taskId: dispatch.taskId,
            status: cause.status,
          });
          const afterNowMs = yield* estimatedServerNowMs();
          if (UltraBotCloud.isAuthoritativeLeaseRejection(cause)) {
            yield* markLeaseLost("Cloud dispatch lease rejected by Worker.");
          } else if (afterNowMs >= local.state.expiresAtServerMs) {
            yield* markLeaseLost("Cloud dispatch lease expired during renewal.");
          } else {
            yield* Ref.update(leaseStateRef, (state) =>
              state.lost
                ? state
                : {
                    ...state,
                    consecutiveRenewFailures: state.consecutiveRenewFailures + 1,
                  },
            );
          }
          return false;
        }),
      );

    const renewLeaseNow = renewLease(false);
    const ensureLeaseValidForAck = Effect.gen(function* () {
      const local = yield* checkLeaseLocally;
      if (!local.valid) return false;
      if (local.state.consecutiveRenewFailures > 0) {
        return yield* renewLeaseNow;
      }
      return true;
    });

    const nackForFailover = Effect.fnUntraced(function* (error: string, retryAfterMs = 5_000) {
      const lease = yield* checkLeaseLocally;
      if (!lease.valid) {
        yield* Effect.logWarning("Skipping cloud dispatch NACK after lease loss or expiry", {
          dispatchId: dispatch.dispatchId,
          taskId: dispatch.taskId,
          reason: lease.reason,
        });
        return;
      }
      yield* cloud
        .nack({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          retryable: true,
          retryAfterMs,
          error,
        })
        .pipe(Effect.ignore);
    });

    const sendAckIfLeaseValid = Effect.fnUntraced(function* (
      ackPayload: UltraBotCloud.CloudAckRequest,
    ) {
      const valid = yield* ensureLeaseValidForAck;
      if (!valid) {
        yield* Effect.logWarning("Refusing cloud dispatch ACK after lease loss or expiry", {
          dispatchId: dispatch.dispatchId,
          taskId: dispatch.taskId,
          outcome: ackPayload.outcome,
        });
        return;
      }
      const first = yield* Effect.result(cloud.ack(ackPayload));
      if (Result.isSuccess(first) || UltraBotCloud.isAuthoritativeLeaseRejection(first.failure))
        return;
      if (yield* ensureLeaseValidForAck) {
        yield* cloud.ack(ackPayload).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Cloud Bot acknowledgement failed after retry", {
              dispatchId: dispatch.dispatchId,
              status: cause.status,
            }),
          ),
        );
      }
    });

    const handleFencedDispatch = Effect.fnUntraced(function* (fence: CloudDispatchFenced) {
      if (fence.kind === "lease_lost") {
        yield* Effect.logWarning("Fenced cloud dispatch after lease loss or expiry", {
          dispatchId: dispatch.dispatchId,
          taskId: dispatch.taskId,
          reason: fence.reason,
        });
        return;
      }
      const lease = yield* checkLeaseLocally;
      if (!lease.valid) {
        yield* Effect.logWarning("Skipping fenced cloud dispatch response after lease loss", {
          dispatchId: dispatch.dispatchId,
          taskId: dispatch.taskId,
          reason: lease.reason,
        });
        return;
      }
      if (fence.kind === "stale_sync") {
        yield* Effect.logWarning("Fenced cloud dispatch due to stale sync or local mutation", {
          dispatchId: dispatch.dispatchId,
          taskId: dispatch.taskId,
          reason: fence.reason,
        });
        yield* nackForFailover(UltraBotCloud.sanitizeCloudErrorMessage(fence.reason));
        yield* wakeCloudSync();
        return;
      }
      if (fence.shouldFailoverNack) {
        yield* nackForFailover(UltraBotCloud.sanitizeCloudErrorMessage(fence.reason));
      } else {
        const outcome = fence.ackOutcome ?? "disabled";
        yield* sendAckIfLeaseValid({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          outcome,
          ...(outcome === "skipped"
            ? { error: UltraBotCloud.sanitizeCloudErrorMessage(fence.reason) }
            : {}),
        });
      }
    });

    // Fail closed immediately on already-expired leases without contacting the Worker.
    const initialLease = yield* checkLeaseLocally;
    if (!initialLease.valid) {
      yield* Effect.logWarning("Refusing cloud dispatch with expired lease", {
        dispatchId: dispatch.dispatchId,
        taskId: dispatch.taskId,
      });
      return;
    }

    // Revalidate monotonic cloud journal revision, sync eligibility, live task, and Bot
    // authority immediately after poll returns.
    const claimCheck = yield* revalidateCloudDispatch(dispatch, ctx);
    if (claimCheck.status === "stale_sync") {
      yield* handleFencedDispatch(
        new CloudDispatchFenced({
          kind: "stale_sync",
          reason: claimCheck.reason,
          shouldFailoverNack: claimCheck.shouldFailoverNack,
        }),
      );
      return;
    }
    if (claimCheck.status === "ineligible") {
      yield* handleFencedDispatch(
        new CloudDispatchFenced({
          kind: "ineligible",
          reason: claimCheck.reason,
          shouldFailoverNack: claimCheck.shouldFailoverNack,
          ackOutcome: claimCheck.ackOutcome,
        }),
      );
      return;
    }

    const { task, shouldFailoverNack } = claimCheck;

    // Validate a fresh lease locally AND with the Worker immediately before launching
    // so expired or revoked grants always fail closed.
    const validateAndRenewLease = renewLeaseNow;

    const withLeaseHeartbeat = <A, E, R>(work: Effect.Effect<A, E, R>) => {
      const renewIntervalMs = Math.max(5_000, Math.floor(cloud.leaseMs / 3));
      const heartbeatLoop = Effect.gen(function* () {
        while (true) {
          const local = yield* checkLeaseLocally;
          if (!local.valid) return;
          const sleepMs = Math.min(renewIntervalMs, Math.max(1, local.remainingMs));
          yield* Effect.sleep(Duration.millis(sleepMs));
          const afterSleep = yield* checkLeaseLocally;
          if (!afterSleep.valid) return;
          yield* renewLeaseNow;
        }
      });
      return Effect.acquireUseRelease(
        Effect.forkIn(heartbeatLoop, serviceScope),
        () => work,
        (fiber) => Fiber.interrupt(fiber),
      );
    };

    // The heartbeat can reject the lease while host configuration or SQLite is
    // being read. Check again after those awaits, without doing I/O in the transaction.
    const ensureCurrentLease = Effect.gen(function* () {
      const lease = yield* checkLeaseLocally;
      if (!lease.valid) {
        return yield* new CloudDispatchFenced({
          kind: "lease_lost",
          reason: lease.reason,
        });
      }
      if (lease.state.consecutiveRenewFailures > 0) {
        return yield* new CloudDispatchFenced({
          kind: "lease_lost",
          reason: "Cloud dispatch lease renewal failed before dispatch commitment.",
        });
      }
    });

    let committed = false;
    const cloudDispatchFence: CloudDispatchFence = {
      dispatchId: dispatch.dispatchId,
      guardPreLaunch: <A, E, R>(
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | CloudDispatchFenced, R> =>
        Effect.raceFirst(
          effect,
          Deferred.await(leaseLostDeferred).pipe(
            Effect.flatMap((reason) =>
              Effect.fail(new CloudDispatchFenced({ kind: "lease_lost", reason })),
            ),
          ),
        ),
      confirmExecutor: Effect.gen(function* () {
        // A retry after a lost ACK must reach the host that owns the durable message receipt.
        if (ctx.polledCloudMode === "any" && !committed) {
          if (!(yield* renewLease(true))) {
            return yield* new CloudDispatchFenced({
              kind: "lease_lost",
              reason: "Could not confirm the executing host.",
            });
          }
          committed = true;
        }
        yield* ensureCurrentLease;
      }),
      verifyBeforeCommit: Effect.gen(function* () {
        const lease = yield* checkLeaseLocally;
        if (!lease.valid) {
          return yield* new CloudDispatchFenced({
            kind: "lease_lost",
            reason: lease.reason,
          });
        }
        if (lease.state.consecutiveRenewFailures > 0) {
          const renewed = yield* renewLeaseNow;
          if (!renewed) {
            const after = yield* Ref.get(leaseStateRef);
            return yield* new CloudDispatchFenced({
              kind: "lease_lost",
              reason: after.lostReason ?? "Cloud dispatch lease renewal failed before launch.",
            });
          }
        }
        const recheck = yield* revalidateCloudDispatch(dispatch, ctx).pipe(
          Effect.mapError(
            (cause) =>
              new CloudDispatchFenced({
                kind: "stale_sync",
                reason: "Could not revalidate cloud dispatch state before launch.",
                shouldFailoverNack,
                cause,
              }),
          ),
        );
        if (recheck.status === "stale_sync") {
          return yield* new CloudDispatchFenced({
            kind: "stale_sync",
            reason: recheck.reason,
            shouldFailoverNack: recheck.shouldFailoverNack,
          });
        }
        if (recheck.status === "ineligible") {
          return yield* new CloudDispatchFenced({
            kind: "ineligible",
            reason: recheck.reason,
            shouldFailoverNack: recheck.shouldFailoverNack,
            ackOutcome: recheck.ackOutcome,
          });
        }
        yield* ensureCurrentLease;
      }),
      verifyInsideAdmissionTx: Effect.gen(function* () {
        yield* ensureCurrentLease;
        const recheck = yield* revalidateCloudDispatchInTx(dispatch, ctx).pipe(
          Effect.mapError(
            (cause) =>
              new CloudDispatchFenced({
                kind: "stale_sync",
                reason: "Could not revalidate cloud dispatch state during webhook admission.",
                shouldFailoverNack,
                cause,
              }),
          ),
        );
        if (recheck.status === "stale_sync") {
          return yield* new CloudDispatchFenced({
            kind: "stale_sync",
            reason: recheck.reason,
            shouldFailoverNack: recheck.shouldFailoverNack,
          });
        }
        if (recheck.status === "ineligible") {
          return yield* new CloudDispatchFenced({
            kind: "ineligible",
            reason: recheck.reason,
            shouldFailoverNack: recheck.shouldFailoverNack,
            ackOutcome: recheck.ackOutcome,
          });
        }
        yield* ensureCurrentLease;
      }),
    };

    if (dispatch.kind === "scheduled" || dispatch.kind === "event") {
      if (!(yield* validateAndRenewLease)) return;
      const runExit = yield* Effect.exit(
        withLeaseHeartbeat(
          runTask(
            task,
            "cloud_scheduled",
            undefined,
            undefined,
            cloudDispatchFence,
            dispatch.kind === "event" && dispatch.event
              ? formatEventDetails(dispatch.event)
              : undefined,
          ),
        ),
      );
      if (Exit.isFailure(runExit)) {
        const failure = Cause.squash(runExit.cause);
        if (isCloudDispatchFenced(failure)) {
          yield* handleFencedDispatch(failure);
          return;
        }
        const busy =
          isScheduledTaskError(failure) && failure.message === "Schedule task is already running.";
        if (busy) {
          yield* nackForFailover("Task already running on host.", 10_000);
          return;
        }
        const eligibilityLost =
          isScheduledTaskError(failure) &&
          (failure.message === "Cloud Bot trigger is not enabled locally." ||
            failure.message === "Bot is paused." ||
            failure.message === "Schedule task not found." ||
            failure.message === "Bot no longer exists." ||
            failure.message === "Bot trigger no longer exists.");
        if (eligibilityLost) {
          if (shouldFailoverNack) {
            yield* nackForFailover("Host no longer eligible for this dispatch.");
          } else {
            yield* sendAckIfLeaseValid({
              dispatchId: dispatch.dispatchId,
              leaseToken: dispatch.leaseToken,
              outcome: "disabled",
            });
          }
          return;
        }
        yield* sendAckIfLeaseValid({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          outcome: "failed",
          error: UltraBotCloud.sanitizeCloudErrorMessage(dispatchErrorMessage(runExit.cause)),
        });
        return;
      }
      if ("skippedReason" in runExit.value && runExit.value.skippedReason !== undefined) {
        yield* sendAckIfLeaseValid({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          outcome: "skipped",
          error: UltraBotCloud.sanitizeCloudErrorMessage(runExit.value.skippedReason),
        });
        return;
      }
      if (runExit.value.dispatchFailed) {
        yield* sendAckIfLeaseValid({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          outcome: "failed",
          error: UltraBotCloud.sanitizeCloudErrorMessage(
            runExit.value.task.lastRunError ?? "Bot run failed.",
          ),
        });
      } else {
        yield* sendAckIfLeaseValid({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          outcome: "succeeded",
        });
      }
      return;
    }

    // Webhook dispatch: untrusted body stays strictly data framed by triggerCloudWebhook + renderWebhookPrompt.
    const payload = dispatch.webhook;
    if (payload === undefined || task.schedule.type !== "webhook") {
      yield* sendAckIfLeaseValid({
        dispatchId: dispatch.dispatchId,
        leaseToken: dispatch.leaseToken,
        outcome: "skipped",
        error: "Malformed webhook dispatch.",
      });
      return;
    }
    const creds = yield* findWebhookCredentials(task.id).pipe(Effect.orElseSucceed(() => null));
    if (creds?.token == null) {
      if (shouldFailoverNack) {
        yield* nackForFailover("Webhook trigger not configured locally.");
      } else {
        yield* sendAckIfLeaseValid({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          outcome: "skipped",
          error: "Webhook trigger not configured locally.",
        });
      }
      return;
    }
    if (Buffer.byteLength(payload.bodyBase64, "base64") > CLOUD_WEBHOOK_MAX_BODY_BYTES) {
      yield* sendAckIfLeaseValid({
        dispatchId: dispatch.dispatchId,
        leaseToken: dispatch.leaseToken,
        outcome: "failed",
        error: "Webhook body exceeds host size cap.",
      });
      return;
    }
    if (!(yield* validateAndRenewLease)) return;
    const bodyBytes = new Uint8Array(Buffer.from(payload.bodyBase64, "base64"));
    const webhookResult = yield* withLeaseHeartbeat(
      triggerCloudWebhook(
        {
          hookId: task.id,
          token: creds.token,
          method: payload.method,
          path: payload.path,
          query: payload.query,
          headers: payload.headers,
          body: bodyBytes,
          bodyText: new TextDecoder().decode(bodyBytes),
          receivedAt: payload.receivedAt,
        },
        dispatch.dispatchId,
        cloudDispatchFence,
      ),
    ).pipe(Effect.exit);

    if (Exit.isFailure(webhookResult)) {
      yield* nackForFailover("Local webhook dispatch error.", 15_000);
      return;
    }
    switch (webhookResult.value._tag) {
      case "fenced":
        yield* handleFencedDispatch(webhookResult.value.fence);
        break;
      case "accepted": {
        const outcome: UltraBotCloud.CloudAckOutcome =
          webhookResult.value.outcome === "filtered"
            ? "filtered"
            : webhookResult.value.outcome === "duplicate"
              ? "duplicate"
              : webhookResult.value.outcome === "prompt_too_long"
                ? "failed"
                : "succeeded";
        yield* sendAckIfLeaseValid({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          outcome,
          ...(outcome === "failed" ? { error: PROMPT_TOO_LONG } : {}),
        });
        break;
      }
      case "busy":
        yield* nackForFailover("Task already running on host.", 10_000);
        break;
      case "dispatch_skipped":
        if (shouldFailoverNack) {
          yield* nackForFailover("Host no longer eligible for this dispatch.");
        } else {
          yield* sendAckIfLeaseValid({
            dispatchId: dispatch.dispatchId,
            leaseToken: dispatch.leaseToken,
            outcome: "disabled",
            error: UltraBotCloud.sanitizeCloudErrorMessage(webhookResult.value.reason),
          });
        }
        break;
      case "dispatch_failed":
        yield* sendAckIfLeaseValid({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          outcome: "failed",
          error: UltraBotCloud.sanitizeCloudErrorMessage(webhookResult.value.error),
        });
        break;
      case "rate_limited":
        yield* nackForFailover("Host webhook rate limited.", 30_000);
        break;
      case "disabled":
        if (shouldFailoverNack) {
          yield* nackForFailover("Host no longer eligible for this dispatch.");
        } else {
          yield* sendAckIfLeaseValid({
            dispatchId: dispatch.dispatchId,
            leaseToken: dispatch.leaseToken,
            outcome: "disabled",
          });
        }
        break;
      case "expired":
        yield* sendAckIfLeaseValid({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          outcome: "expired",
        });
        break;
      case "rejected_signature":
        yield* sendAckIfLeaseValid({
          dispatchId: dispatch.dispatchId,
          leaseToken: dispatch.leaseToken,
          outcome: "failed",
          error: "Host webhook signature verification failed.",
        });
        break;
      case "blocked_by_policy":
      case "not_found":
        if (shouldFailoverNack) {
          yield* nackForFailover("Host no longer eligible for this dispatch.");
        } else {
          yield* sendAckIfLeaseValid({
            dispatchId: dispatch.dispatchId,
            leaseToken: dispatch.leaseToken,
            outcome: "skipped",
          });
        }
        break;
    }
  });

  let nextReportIndex = 0;
  const runCloudTick = Effect.fn("ScheduledTaskService.runCloudTick", {
    attributes: routineSpan,
  })(function* () {
    const nowMs = DateTime.toEpochMillis(yield* localNow);
    const runtime = yield* Ref.get(cloudRuntime);
    const { meta, intents } = yield* readCloudSyncMetaAndIntents();
    const allBots: ReadonlyArray<UltraBot> = yield* bots
      .list()
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<UltraBot>));
    const cloudBots = allBots.filter(
      (bot): bot is Omit<UltraBot, "cloudMode"> & { readonly cloudMode: "pinned" | "any" } =>
        bot.cloudMode !== undefined,
    );
    const hasPendingIntents =
      cloudBots.length === 0
        ? intents.length > 0
        : intents.some((intent) => !isIntentQuarantined(intent, runtime));
    const isDirty = meta.synced_revision < meta.revision;

    const currentTimeZone = currentCloudTimeZone();
    const timeZoneChanged =
      cloudBots.length > 0 &&
      runtime.lastSyncedTimeZone !== null &&
      runtime.lastSyncedTimeZone !== currentTimeZone;

    if (cloudBots.length === 0 && !isDirty && !hasPendingIntents) return;

    if (
      !runtime.lastSyncOk ||
      isDirty ||
      hasPendingIntents ||
      timeZoneChanged ||
      (cloudBots.length > 0 && nowMs - runtime.lastSyncAtMs >= CLOUD_RECONCILE_INTERVAL_MS)
    ) {
      yield* syncCloudState();
    }

    // Never poll obsolete jobs after a failed sync or while local state remains dirty.
    const pollTimeZone = currentCloudTimeZone();
    const afterRuntime = yield* Ref.get(cloudRuntime);
    const afterSnapshot = yield* readCloudSyncSnapshot();
    const cleanToPoll = isCloudSyncClean(
      afterRuntime,
      afterSnapshot.meta,
      afterSnapshot.intents,
      pollTimeZone,
    );
    if (!cleanToPoll) return;

    const afterCloudBots = afterSnapshot.allBots.filter(
      (bot): bot is Omit<UltraBot, "cloudMode"> & { readonly cloudMode: "pinned" | "any" } =>
        bot.cloudMode !== undefined,
    );
    if (afterCloudBots.length === 0) return;

    const pollNowMs = DateTime.toEpochMillis(yield* localNow);
    if (
      afterRuntime.lastPollAtMs > 0 &&
      pollNowMs - afterRuntime.lastPollAtMs < cloud.pollIntervalMs
    ) {
      return;
    }
    yield* Ref.update(cloudRuntime, (state) => ({ ...state, lastPollAtMs: pollNowMs }));

    const polledRevision = afterSnapshot.meta.revision;
    const eligibleBots = afterCloudBots
      .filter(
        (bot) =>
          bot.enabled &&
          managedRuntimeModeDenial(managedPolicy.summary, bot.runtimeMode) === undefined &&
          UltraBotCloud.validateCloudSyncBot({
            botId: bot.id,
            name: bot.name,
            cloudMode: bot.cloudMode,
          }) === null,
      )
      .slice(0, UltraBotCloud.CLOUD_MAX_BOTS_PER_SYNC);
    if (eligibleBots.length === 0) return;

    const eligibleBotSet = new Set(eligibleBots.map((bot) => bot.id));
    const polledBotModes = new Map(eligibleBots.map((bot) => [bot.id, bot.cloudMode]));
    const eligibleTaskIds: string[] = [];
    const polledTaskSnapshots = new Map<string, PolledCloudTaskSnapshot>();
    for (const row of afterSnapshot.allRows) {
      if (row.bot_id === null || !eligibleBotSet.has(row.bot_id) || row.enabled !== 1) continue;
      const schedule = yield* decodeScheduleJson(row.schedule_json).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (schedule === null) continue;
      if (schedule.type === "webhook" && webhookPolicyBlock !== undefined) continue;
      if (
        UltraBotCloud.validateCloudSyncTrigger({
          taskId: row.task_id,
          botId: row.bot_id,
          title: row.title,
          timeZone: pollTimeZone,
          schedule,
          webhookToken: row.webhook_token,
          webhookSecret: row.webhook_secret,
        }) !== null
      ) {
        continue;
      }
      const botCloudMode = polledBotModes.get(row.bot_id);
      if (botCloudMode === undefined) continue;
      eligibleTaskIds.push(row.task_id);
      polledTaskSnapshots.set(row.task_id, {
        taskId: row.task_id,
        botId: row.bot_id,
        createdAt: row.created_at,
        scheduleJson: row.schedule_json,
        title: row.title,
        webhookToken: row.webhook_token,
        webhookSecret: row.webhook_secret,
        botCloudMode,
      });
      if (eligibleTaskIds.length >= UltraBotCloud.CLOUD_MAX_TRIGGERS_PER_SYNC) break;
    }
    if (eligibleTaskIds.length === 0) return;

    const reports: Array<{ raw: string; report: UltraBotCloud.CloudEventReport }> = [];
    // Rotate through the inventory so deferred observations cannot starve later triggers.
    const rows = afterSnapshot.allRows;
    for (let offset = 0; offset < rows.length; offset++) {
      const index = (nextReportIndex + offset) % rows.length;
      const row = rows[index]!;
      if (
        !row.pending_cloud_event ||
        !row.bot_id ||
        !polledTaskSnapshots.has(row.task_id) ||
        row.last_run_error === CLOUD_SYNC_REJECTED_ERROR ||
        row.last_run_error?.startsWith(CLOUD_SYNC_SKIPPED_PREFIX)
      )
        continue;
      const pending = UltraBotCloud.decodePendingEvent(row.pending_cloud_event);
      if (Option.isNone(pending) || nowMs - pending.value.observedAt > 86_400_000) {
        yield* sql`UPDATE scheduled_tasks SET pending_cloud_event = NULL
          WHERE task_id = ${row.task_id} AND pending_cloud_event = ${row.pending_cloud_event}`.pipe(
          Effect.ignore,
        );
        continue;
      }
      reports.push({
        raw: row.pending_cloud_event,
        report: { taskId: row.task_id, botId: row.bot_id, event: pending.value.event },
      });
      if (reports.length === 32) {
        nextReportIndex = index + 1;
        break;
      }
    }
    const pressure = Option.isSome(resources) ? yield* resources.value.readPressure : undefined;
    const neverAuto = Option.isSome(serverSettings)
      ? yield* serverSettings.value.getSettings.pipe(
          Effect.map((current) => current.neverAuto === true),
          Effect.orElseSucceed(() => false),
        )
      : false;
    const holdBack =
      neverAuto ||
      (pressure !== undefined &&
        [pressure.cpu, pressure.memory, pressure.io, pressure.disk].some(
          (level) => level !== "none",
        ));
    const polled = yield* cloud
      .poll({
        environmentId: cloud.environmentId,
        timeZone: pollTimeZone,
        eligibleBotIds: [...eligibleBotSet],
        ...(holdBack ? { underPressure: true } : {}),
        eventReports: reports.map(({ report }) => report),
        eligibleTaskIds,
        maxClaims: 1,
        leaseMs: cloud.leaseMs,
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning(
            cause.status === 400
              ? "Cloud Bot poll rejected. Check the control plane version."
              : "Ultra Bot cloud poll unavailable",
            {
              operation: "poll",
              status: cause.status,
            },
          ).pipe(Effect.as(null)),
        ),
      );
    if (polled === null) return;
    for (const [index, { raw, report }] of reports.entries()) {
      if (polled.deferredReports?.includes(index)) continue;
      yield* sql`UPDATE scheduled_tasks SET pending_cloud_event = NULL
        WHERE task_id = ${report.taskId} AND pending_cloud_event = ${raw}`.pipe(Effect.ignore);
    }
    if (polled.dispatches.length === 0) return;

    const pollReceivedAtMs = DateTime.toEpochMillis(yield* localNow);
    yield* Effect.forEach(
      polled.dispatches,
      (dispatch) =>
        executeCloudDispatch(dispatch, {
          pollServerTimeMs: polled.serverTimeMs,
          pollReceivedAtMs,
          polledCloudMode: polledBotModes.get(dispatch.botId),
          polledRevision,
          polledTimeZone: pollTimeZone,
          polledTaskSnapshot: polledTaskSnapshots.get(dispatch.taskId),
        }),
      {
        concurrency: 1,
        discard: true,
      },
    );
  });

  yield* scheduler.register("ultra-bot-cloud", runCloudTick());
});
