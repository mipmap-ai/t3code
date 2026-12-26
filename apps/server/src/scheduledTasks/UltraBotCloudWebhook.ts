import { MessageId, type ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  type ScheduledTask,
  type ScheduledTaskError,
  ScheduledTaskWebhookDeliveryId,
} from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { withLocalTracing } from "@t3tools/shared/relayTracing";
import * as Cause from "effect/Cause";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as Metrics from "../observability/Metrics.ts";
import {
  dispatchErrorMessage,
  isScheduledTaskError,
  taskError,
  type WebhookDeliverySkipped,
  type WebhookTriggerRequest,
} from "./ScheduledTaskService.ts";
import type {
  CloudDispatchFence,
  CloudDispatchFenced,
  CloudWebhookTriggerResult,
} from "./UltraBotCloudFence.ts";

type FencedResult = Extract<CloudWebhookTriggerResult, { readonly _tag: "fenced" }>;

/** How a delivery dispatched by the cloud differs from an HTTP one while it is admitted. */
export interface CloudWebhookIngress {
  readonly claimKey: string;
  readonly deliveryId: ScheduledTaskWebhookDeliveryId;
  readonly beforeClaim: Effect.Effect<FencedResult | undefined>;
  readonly beforeDedupe: Effect.Effect<FencedResult | undefined>;
  /** Runs first in the admission transaction. */
  readonly insideAdmissionTx: Effect.Effect<FencedResult | undefined>;
  /** Settles a claim an earlier attempt left; "reclaimed" means this attempt now holds it. */
  readonly resolveClaim: (
    taskId: ScheduledTaskId,
    seenAt: string,
  ) => Effect.Effect<"busy" | "filtered" | "duplicate" | "reclaimed", ScheduledTaskError>;
}

/** Fences one webhook run and records what the cloud must be told about it. */
export interface CloudWebhookRun {
  readonly fence: CloudDispatchFence;
  readonly observe: <A extends { readonly task: ScheduledTask; readonly dispatchFailed: boolean }>(
    run: Effect.Effect<A, ScheduledTaskError | WebhookDeliverySkipped | CloudDispatchFenced>,
  ) => Effect.Effect<A, ScheduledTaskError | WebhookDeliverySkipped | CloudDispatchFenced>;
  readonly recordFailure: (cause: Cause.Cause<unknown>, started: boolean) => Effect.Effect<void>;
}

interface CloudImmediateRun {
  readonly _tag: "run_cloud_immediate";
  readonly task: ScheduledTask;
  readonly prompt: string;
  /** Gives back the queue slot the admission reserved. */
  readonly release: Effect.Effect<void>;
}

interface CloudWebhookHost {
  readonly triggerWebhook: (
    request: WebhookTriggerRequest,
    cloudIngress: CloudWebhookIngress,
  ) => Effect.Effect<CloudWebhookTriggerResult | CloudImmediateRun, ScheduledTaskError>;
  readonly observeDelivery: (
    request: WebhookTriggerRequest,
    outcome: "error",
    receivedAt: DateTime.DateTime | undefined,
    now: DateTime.DateTime | undefined,
  ) => Effect.Effect<void>;
  readonly runWebhookDelivery: (
    task: ScheduledTask,
    deliveryId: string,
    prompt: string,
    cloudRun: CloudWebhookRun,
  ) => Effect.Effect<boolean, ScheduledTaskError>;
  readonly releaseReplay: (deliveryId: string) => Effect.Effect<void, ScheduledTaskError>;
  readonly webhookPermit: (id: ScheduledTaskId) => Effect.Effect<Semaphore.Semaphore>;
  readonly invalidatePending: Effect.Effect<void>;
}

const DELIVERY_PREFIX = "delivery:cloud:";

/** Forgets the claims of a failed delivery and of the cloud deliveries coalesced into it. */
export const releaseClaims = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  deliveryId: string,
) {
  yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id IN (
    SELECT 'cloud:' || substr(value, ${DELIVERY_PREFIX.length + 1}) FROM scheduled_task_webhook_pending, json_each(delivery_ids_json)
    WHERE delivery_id = ${deliveryId} AND value LIKE 'delivery:cloud:%'
  )`;
  if (deliveryId.startsWith(DELIVERY_PREFIX)) {
    yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${`cloud:${deliveryId.slice(DELIVERY_PREFIX.length)}`}`;
  }
});

const fencedResult = (check: Effect.Effect<unknown, CloudDispatchFenced>) =>
  check.pipe(
    Effect.as(undefined),
    Effect.catchTags({
      CloudDispatchFenced: (fence) => Effect.succeed({ _tag: "fenced" as const, fence }),
    }),
  );

/** Delivers webhooks the cloud dispatches, and awaits their runs so the cloud can be answered. */
export const make = Effect.fnUntraced(function* (host: CloudWebhookHost) {
  const sql = yield* SqlClient.SqlClient;
  const activeDeliveries = yield* Ref.make<ReadonlySet<string>>(new Set());

  const resolveClaim = Effect.fnUntraced(function* (
    claimKey: string,
    deliveryId: string,
    taskId: ScheduledTaskId,
    seenAt: string,
  ) {
    if ((yield* Ref.get(activeDeliveries)).has(deliveryId)) return "busy" as const;
    const messageId = MessageId.make(`scheduled-task-message:${taskId}:webhook:${deliveryId}`);
    const [launched] = yield* sql<{ run_id: string }>`
      SELECT run_id FROM ultra_bot_runs
      WHERE message_id = ${messageId} AND run_id <> ''
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) =>
        taskError("Could not inspect cloud webhook run.", { taskId, cause }),
      ),
    );
    const [pendingRow] = yield* sql<{ delivery_id: string }>`
      SELECT delivery_id FROM scheduled_task_webhook_pending
      WHERE delivery_id = ${deliveryId}
         OR EXISTS (
           SELECT 1 FROM json_each(delivery_ids_json) WHERE value = ${deliveryId}
         )
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) =>
        taskError("Could not inspect pending cloud webhook.", { taskId, cause }),
      ),
    );
    const [resolvedRow] = yield* sql<{ outcome: string }>`
      SELECT outcome FROM scheduled_task_webhook_deliveries
      WHERE delivery_id = ${deliveryId}
        AND outcome IN ('filtered', 'duplicate', 'coalesced', 'disabled', 'expired', 'rejected_signature')
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError((cause) =>
        taskError("Could not inspect cloud webhook delivery log.", { taskId, cause }),
      ),
    );
    if (launched !== undefined || pendingRow !== undefined || resolvedRow !== undefined) {
      return resolvedRow?.outcome === "filtered" ? ("filtered" as const) : ("duplicate" as const);
    }
    // Prior attempt crashed after claiming but before durably launching or queuing.
    // Clear orphaned claim + replay key and resume cleanly with deterministic ids.
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM scheduled_task_webhook_relay_deliveries WHERE relay_delivery_id = ${claimKey}`;
          yield* sql`DELETE FROM scheduled_task_webhook_replay_keys WHERE delivery_id = ${deliveryId}`;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          taskError("Could not recover orphaned cloud webhook claim.", { taskId, cause }),
        ),
      );
    const reclaimed = yield* sql<{ relay_delivery_id: string }>`
      INSERT INTO scheduled_task_webhook_relay_deliveries
        (relay_delivery_id, task_id, seen_at)
      VALUES (${claimKey}, ${taskId}, ${seenAt})
      ON CONFLICT (relay_delivery_id) DO NOTHING
      RETURNING relay_delivery_id
    `.pipe(
      Effect.mapError((cause) =>
        taskError("Could not record webhook delivery.", { taskId, cause }),
      ),
    );
    return reclaimed.length === 0 ? ("busy" as const) : ("reclaimed" as const);
  });

  const cleanupFenced = (claimKey: string, deliveryId: string) =>
    Effect.uninterruptible(
      sql
        .withTransaction(
          Effect.gen(function* () {
            yield* host.releaseReplay(deliveryId);
            yield* sql`
              DELETE FROM scheduled_task_webhook_relay_deliveries
              WHERE relay_delivery_id = ${claimKey}
            `;
            yield* sql`
              DELETE FROM scheduled_task_webhook_deliveries
              WHERE delivery_id = ${deliveryId}
            `;
          }),
        )
        .pipe(Effect.ignore),
    );

  const runImmediate = Effect.fnUntraced(function* (
    { task, prompt, release }: CloudImmediateRun,
    { claimKey, deliveryId }: CloudWebhookIngress,
    fence: CloudDispatchFence,
  ) {
    const outcome = yield* Ref.make<CloudWebhookTriggerResult>({
      _tag: "dispatch_failed",
      error: "The run failed to start.",
    });
    const started = { _tag: "accepted", deliveryId, outcome: "accepted" } as const;
    const cloudRun: CloudWebhookRun = {
      fence,
      observe: (run) =>
        run.pipe(
          Effect.tap(({ dispatchFailed, task: recorded }) =>
            Ref.set(
              outcome,
              dispatchFailed
                ? {
                    _tag: "dispatch_failed",
                    error: recorded.lastRunError || "The run failed to start.",
                  }
                : started,
            ),
          ),
          Effect.tapErrorTag("CloudDispatchFenced", (fence) =>
            Ref.set(outcome, { _tag: "fenced", fence }),
          ),
          Effect.tapErrorTag("WebhookDeliverySkipped", ({ reason }) =>
            Ref.set(outcome, { _tag: "dispatch_skipped", reason }),
          ),
        ),
      recordFailure: (cause, runStarted) => {
        const failure = Cause.squash(cause);
        return Ref.set(
          outcome,
          runStarted
            ? started
            : isScheduledTaskError(failure) &&
                failure.message === "Schedule task is already running."
              ? { _tag: "busy" }
              : { _tag: "dispatch_failed", error: dispatchErrorMessage(cause) },
        );
      },
    };

    const permit = yield* host.webhookPermit(task.id);
    yield* Effect.acquireUseRelease(
      Ref.update(activeDeliveries, (active) => new Set(active).add(deliveryId)),
      () =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const fenced = yield* restore(fencedResult(fence.guardPreLaunch(permit.take(1))));
            if (fenced !== undefined) return yield* Ref.set(outcome, fenced);
            yield* restore(
              host.runWebhookDelivery(task, deliveryId, prompt, cloudRun).pipe(withLocalTracing),
            ).pipe(Effect.ensuring(permit.release(1)));
          }),
        ),
      () =>
        Ref.update(activeDeliveries, (active) => {
          const next = new Set(active);
          next.delete(deliveryId);
          return next;
        }).pipe(Effect.andThen(release)),
    );
    const result = yield* Ref.get(outcome);
    if (result._tag === "fenced") yield* cleanupFenced(claimKey, deliveryId);
    return result;
  });

  const triggerCloudWebhook = (
    request: WebhookTriggerRequest,
    dispatchId: string,
    fence: CloudDispatchFence,
  ): Effect.Effect<CloudWebhookTriggerResult, ScheduledTaskError> => {
    const claimKey = `cloud:${dispatchId}`;
    const deliveryId = ScheduledTaskWebhookDeliveryId.make(`${DELIVERY_PREFIX}${dispatchId}`);
    const ingress: CloudWebhookIngress = {
      claimKey,
      deliveryId,
      beforeClaim: fencedResult(fence.verifyBeforeCommit),
      beforeDedupe: fencedResult(fence.confirmExecutor),
      insideAdmissionTx: fencedResult(fence.verifyInsideAdmissionTx),
      resolveClaim: (taskId, seenAt) => resolveClaim(claimKey, deliveryId, taskId, seenAt),
    };
    return Effect.gen(function* () {
      const admission = yield* host.triggerWebhook(request, ingress);
      return admission._tag === "run_cloud_immediate"
        ? yield* runImmediate(admission, ingress, fence)
        : admission;
    }).pipe(
      Effect.ensuring(host.invalidatePending),
      Effect.tapError(() => host.observeDelivery(request, "error", undefined, undefined)),
      Metrics.withMetrics({ timer: Metrics.webhookDeliveryDuration }),
      Effect.withSpan("ScheduledTaskService.triggerCloudWebhook", {
        attributes: {
          "scheduled_task.webhook.method": request.method,
          "scheduled_task.webhook.body_bytes": request.body.byteLength,
          "scheduled_task.webhook.source": "cloud",
        },
      }),
    );
  };

  return { triggerCloudWebhook };
});
