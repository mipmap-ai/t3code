import { managedRuntimeModeDenial } from "@t3tools/contracts/managedPolicy";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import {
  decodeScheduleJson,
  localNow,
  taskError,
  type ScheduledTaskRow,
} from "./ScheduledTaskService.ts";
import * as UltraBotCloud from "./UltraBotCloud.ts";
import type { UltraBotStore } from "./UltraBots.ts";

export const CLOUD_SYNC_REJECTED_ERROR =
  "Cloud sync rejected this trigger (ownership conflict or deleted upstream).";
export const CLOUD_SYNC_SKIPPED_PREFIX = "Cloud sync skipped: ";

interface CloudRuntimeState {
  readonly lastSyncAtMs: number;
  readonly lastSyncOk: boolean;
  readonly lastSyncedTimeZone: string | null;
  readonly lastPollAtMs: number;
  readonly quarantinedIntentRevisions: ReadonlyMap<string, number>;
}

export interface CloudSyncMetaRow {
  readonly revision: number;
  readonly synced_revision: number;
  readonly last_synced_time_zone: string | null;
}

export interface CloudSyncIntentRow {
  readonly entity_type: "bot" | "task";
  readonly entity_id: string;
  readonly intent: "delete" | "unlink" | "recreate" | "rotate_token" | "secret_changed";
  readonly revision: number;
}

export const currentCloudTimeZone = () => {
  const localTz = DateTime.zoneToString(DateTime.zoneMakeLocal());
  return UltraBotCloud.isValidCloudTimeZone(localTz) ? localTz : "UTC";
};

const cloudSyncIntentKey = (
  intent: Pick<CloudSyncIntentRow, "entity_type" | "entity_id" | "intent">,
) => `${intent.entity_type}:${intent.entity_id}:${intent.intent}`;

export const isIntentQuarantined = (
  intent: CloudSyncIntentRow,
  runtime: CloudRuntimeState,
): boolean => {
  if (intent.intent === "delete" || intent.intent === "unlink") return false;
  const quarantinedRev = runtime.quarantinedIntentRevisions.get(cloudSyncIntentKey(intent));
  return quarantinedRev !== undefined && intent.revision <= quarantinedRev;
};

export const isCloudSyncClean = (
  runtime: CloudRuntimeState,
  meta: CloudSyncMetaRow,
  intents: ReadonlyArray<CloudSyncIntentRow>,
  timeZone: string,
): boolean =>
  runtime.lastSyncOk &&
  meta.synced_revision >= meta.revision &&
  runtime.lastSyncedTimeZone === timeZone &&
  intents.every((intent) => isIntentQuarantined(intent, runtime));

interface Host {
  readonly bots: UltraBotStore;
  readonly notifyChanged: Effect.Effect<void>;
  /** Why the host's policy blocks webhook tasks, or undefined when it allows them. */
  readonly webhookPolicyBlock: string | undefined;
}

export const make = Effect.fnUntraced(function* (host: Host) {
  const { bots, notifyChanged, webhookPolicyBlock } = host;
  const sql = yield* SqlClient.SqlClient;
  const cloud = yield* UltraBotCloud.UltraBotCloud;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const serviceScope = yield* Effect.scope;

  const loadCloudBotIds = () =>
    sql<{ id: string }>`
      SELECT id FROM ultra_bots WHERE json_extract(definition,'$.cloudMode') IS NOT NULL
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => new Set(rows.map((r) => r.id))),
      Effect.mapError((cause) => taskError("Could not load cloud Bots.", { cause })),
    );

  const recordSecretChangedInTx = (taskId: string) =>
    sql`
      UPDATE ultra_bot_cloud_sync_meta SET revision = revision + 1 WHERE singleton = 1
    `.pipe(
      Effect.andThen(
        sql`
          INSERT INTO ultra_bot_cloud_sync_intents (entity_type, entity_id, intent, revision)
          VALUES (
            'task',
            ${taskId},
            'secret_changed',
            (SELECT revision FROM ultra_bot_cloud_sync_meta WHERE singleton = 1)
          )
          ON CONFLICT (entity_type, entity_id, intent)
          DO UPDATE SET revision = excluded.revision
        `,
      ),
      Effect.asVoid,
    );

  if (cloud === null) {
    return { loadCloudBotIds, recordSecretChangedInTx, wake: () => Effect.void, active: null };
  }

  const cloudRuntime = yield* Ref.make<CloudRuntimeState>({
    lastSyncAtMs: 0,
    lastSyncOk: false,
    lastSyncedTimeZone: null,
    lastPollAtMs: 0,
    quarantinedIntentRevisions: new Map(),
  });
  const cloudSyncPermit = yield* Semaphore.make(1);

  const readCloudSyncMetaAndIntents = () =>
    sql
      .withTransaction(
        Effect.gen(function* () {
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
          return {
            meta: metaRow ?? { revision: 0, synced_revision: 0, last_synced_time_zone: null },
            intents,
          };
        }),
      )
      .pipe(NodeSqliteClient.readOnly);

  const readCloudSyncSnapshot = () =>
    sql
      .withTransaction(
        Effect.gen(function* () {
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
          const allBots = yield* bots.list();
          const allRows = yield* sql<ScheduledTaskRow & { pending_cloud_event: string | null }>`
            SELECT pending_cloud_event,
              task_id,
              title,
              prompt,
              enabled,
              schedule_json,
              project_id,
              thread_id,
              thread_mode,
              workspace_strategy_json,
              model_selection_json,
              runtime_mode,
              interaction_mode,
              created_by,
              creation_source,
              created_at,
              updated_at,
              next_run_at,
              last_run_at,
              last_run_status,
              last_run_error,
              run_count,
              bot_id,creator_bot_id,gate_script,
              webhook_token,
              webhook_secret
            FROM scheduled_tasks
            ORDER BY created_at DESC, task_id ASC
          `;
          return {
            meta: metaRow ?? { revision: 0, synced_revision: 0, last_synced_time_zone: null },
            intents,
            allBots,
            allRows,
          };
        }),
      )
      .pipe(NodeSqliteClient.readOnly);

  const syncCloudState = Effect.fn("ScheduledTaskService.syncCloudState")(
    function* () {
      const snapshot = yield* readCloudSyncSnapshot();
      const cloudBots = snapshot.allBots.filter(
        (bot): bot is UltraBot & { readonly cloudMode: "pinned" | "any" } =>
          bot.cloudMode !== undefined,
      );
      const hasPendingIntents = snapshot.intents.length > 0;
      const isDirty = snapshot.meta.synced_revision < snapshot.meta.revision;
      const runtimeBefore = yield* Ref.get(cloudRuntime);
      if (cloudBots.length === 0 && !hasPendingIntents && !isDirty) {
        if (!runtimeBefore.lastSyncOk || runtimeBefore.quarantinedIntentRevisions.size > 0) {
          const nowMs = DateTime.toEpochMillis(yield* localNow);
          yield* Ref.update(cloudRuntime, (state) => ({
            ...state,
            lastSyncAtMs: nowMs,
            lastSyncOk: true,
            lastSyncedTimeZone: currentCloudTimeZone(),
            quarantinedIntentRevisions: new Map(),
          }));
        }
        return;
      }

      const timeZone = currentCloudTimeZone();

      // Index durable intents by entity/kind while keeping exact revision stamps for safe clearing.
      const recreateBotIntents = new Map<string, CloudSyncIntentRow>();
      const recreateTaskIntents = new Map<string, CloudSyncIntentRow>();
      const rotatedTaskIntents = new Map<string, CloudSyncIntentRow>();
      const secretChangedTaskIntents = new Map<string, CloudSyncIntentRow>();
      const deleteBotIntents: CloudSyncIntentRow[] = [];
      const unlinkBotIntents: CloudSyncIntentRow[] = [];
      const deleteTaskIntents: CloudSyncIntentRow[] = [];
      const dropInvalidIntents: CloudSyncIntentRow[] = [];
      // Recoverable intents for quarantined (invalid/overflow) local entities are preserved
      // in the journal for future recovery without blocking polling of healthy Bots.
      const quarantinedIntents: CloudSyncIntentRow[] = [];

      for (const intent of snapshot.intents) {
        if (intent.entity_type === "bot") {
          if (intent.intent === "recreate") recreateBotIntents.set(intent.entity_id, intent);
          else if (intent.intent === "delete") deleteBotIntents.push(intent);
          else if (intent.intent === "unlink") unlinkBotIntents.push(intent);
        } else {
          if (intent.intent === "recreate") recreateTaskIntents.set(intent.entity_id, intent);
          else if (intent.intent === "rotate_token")
            rotatedTaskIntents.set(intent.entity_id, intent);
          else if (intent.intent === "secret_changed")
            secretChangedTaskIntents.set(intent.entity_id, intent);
          else if (intent.intent === "delete") deleteTaskIntents.push(intent);
        }
      }

      const quarantineTaskIntents = (taskId: string) => {
        const recreateTaskIntent = recreateTaskIntents.get(taskId);
        const rotatedIntent = rotatedTaskIntents.get(taskId);
        const secretChangedIntent = secretChangedTaskIntents.get(taskId);
        if (recreateTaskIntent) quarantinedIntents.push(recreateTaskIntent);
        if (rotatedIntent) quarantinedIntents.push(rotatedIntent);
        if (secretChangedIntent) quarantinedIntents.push(secretChangedIntent);
      };

      // Validate & isolate bots per item so an invalid/legacy long-name bot never poisons inventory.
      const validBots: Array<{
        readonly botId: string;
        readonly name: string;
        readonly enabled: boolean;
        readonly cloudMode: "pinned" | "any";
        readonly recreate?: boolean;
      }> = [];
      const validBotMap = new Map<string, UltraBot & { readonly cloudMode: "pinned" | "any" }>();
      const allCloudBotMap = new Map(cloudBots.map((bot) => [bot.id, bot]));
      const invalidBotReasons = new Map<string, string>();
      const sentIntents: CloudSyncIntentRow[] = [];

      for (const bot of cloudBots) {
        const invalidReason = UltraBotCloud.validateCloudSyncBot({
          botId: bot.id,
          name: bot.name,
          cloudMode: bot.cloudMode,
        });
        if (invalidReason !== null) {
          invalidBotReasons.set(bot.id, invalidReason);
          const recreateIntent = recreateBotIntents.get(bot.id);
          if (recreateIntent) quarantinedIntents.push(recreateIntent);
          continue;
        }
        if (validBots.length >= UltraBotCloud.CLOUD_MAX_BOTS_PER_SYNC) {
          invalidBotReasons.set(
            bot.id,
            `Cloud sync supports at most ${UltraBotCloud.CLOUD_MAX_BOTS_PER_SYNC} Bots per host.`,
          );
          const recreateIntent = recreateBotIntents.get(bot.id);
          if (recreateIntent) quarantinedIntents.push(recreateIntent);
          continue;
        }
        const recreateIntent = recreateBotIntents.get(bot.id);
        if (recreateIntent) sentIntents.push(recreateIntent);
        validBotMap.set(bot.id, bot);
        validBots.push({
          botId: bot.id,
          name: bot.name,
          enabled:
            bot.enabled &&
            managedRuntimeModeDenial(managedPolicy.summary, bot.runtimeMode) === undefined,
          cloudMode: bot.cloudMode,
          ...(recreateIntent !== undefined ? { recreate: true } : {}),
        });
      }

      interface SyncedTaskSnapshot {
        readonly taskId: string;
        readonly botId: string;
        readonly createdAt: string;
        readonly updatedAt: string;
        readonly scheduleJson: string;
        readonly enabled: number;
        readonly botEnabled: boolean;
        readonly botCloudMode: "pinned" | "any";
      }

      const triggers: UltraBotCloud.CloudSyncTrigger[] = [];
      const triggerIntentRows = new Map<string, ReadonlyArray<CloudSyncIntentRow>>();
      const taskSnapshots = new Map<string, SyncedTaskSnapshot>();
      const invalidTaskReasons = new Map<string, string>();

      for (const row of snapshot.allRows) {
        if (row.bot_id === null) continue;
        const ownerBot = allCloudBotMap.get(row.bot_id);
        if (ownerBot === undefined) continue;
        const snap: SyncedTaskSnapshot = {
          taskId: row.task_id,
          botId: row.bot_id,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          scheduleJson: row.schedule_json,
          enabled: row.enabled,
          botEnabled: ownerBot.enabled,
          botCloudMode: ownerBot.cloudMode,
        };
        taskSnapshots.set(row.task_id, snap);

        const botInvalidReason = invalidBotReasons.get(row.bot_id);
        if (botInvalidReason !== undefined) {
          invalidTaskReasons.set(row.task_id, botInvalidReason);
          quarantineTaskIntents(row.task_id);
          continue;
        }
        const bot = validBotMap.get(row.bot_id);
        if (bot === undefined) {
          quarantineTaskIntents(row.task_id);
          continue;
        }

        const schedule = yield* decodeScheduleJson(row.schedule_json).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (schedule === null) {
          invalidTaskReasons.set(row.task_id, "Trigger schedule could not be decoded.");
          quarantineTaskIntents(row.task_id);
          continue;
        }
        const localAllowed =
          row.enabled === 1 &&
          managedRuntimeModeDenial(managedPolicy.summary, bot.runtimeMode) === undefined &&
          !(schedule.type === "webhook" && webhookPolicyBlock !== undefined);
        const rotatedIntent = rotatedTaskIntents.get(row.task_id);
        const secretChangedIntent = secretChangedTaskIntents.get(row.task_id);
        const recreateTaskIntent = recreateTaskIntents.get(row.task_id);
        const recreate = recreateTaskIntent !== undefined || recreateBotIntents.has(row.bot_id);

        const candidate: UltraBotCloud.CloudSyncTrigger = {
          taskId: row.task_id,
          botId: row.bot_id,
          title: row.title,
          enabled: localAllowed,
          timeZone,
          schedule,
          ...(recreate ? { recreate: true } : {}),
          ...(schedule.type === "webhook"
            ? {
                ...(row.webhook_token !== null ? { webhookToken: row.webhook_token } : {}),
                ...(rotatedIntent !== undefined ? { webhookTokenRotated: true } : {}),
                ...(secretChangedIntent !== undefined
                  ? { webhookSecret: row.webhook_secret, webhookSecretChanged: true }
                  : row.webhook_secret !== null
                    ? { webhookSecret: row.webhook_secret }
                    : {}),
              }
            : {}),
        };
        const triggerInvalidReason = UltraBotCloud.validateCloudSyncTrigger(candidate);
        if (triggerInvalidReason !== null) {
          invalidTaskReasons.set(row.task_id, triggerInvalidReason);
          quarantineTaskIntents(row.task_id);
          continue;
        }
        if (triggers.length >= UltraBotCloud.CLOUD_MAX_TRIGGERS_PER_SYNC) {
          invalidTaskReasons.set(
            row.task_id,
            `Cloud sync supports at most ${UltraBotCloud.CLOUD_MAX_TRIGGERS_PER_SYNC} triggers per host.`,
          );
          quarantineTaskIntents(row.task_id);
          continue;
        }
        const attachedIntents: CloudSyncIntentRow[] = [];
        if (recreateTaskIntent) attachedIntents.push(recreateTaskIntent);
        if (rotatedIntent) attachedIntents.push(rotatedIntent);
        if (secretChangedIntent) attachedIntents.push(secretChangedIntent);
        triggerIntentRows.set(row.task_id, attachedIntents);
        triggers.push(candidate);
      }

      // Orphaned task/bot intents for entities that no longer exist in cloud inventory.
      for (const [botId, intent] of recreateBotIntents) {
        if (!allCloudBotMap.has(botId)) dropInvalidIntents.push(intent);
      }
      for (const intent of [
        ...recreateTaskIntents.values(),
        ...rotatedTaskIntents.values(),
        ...secretChangedTaskIntents.values(),
      ]) {
        if (!taskSnapshots.has(intent.entity_id)) dropInvalidIntents.push(intent);
      }

      const deletedBotIds: string[] = [];
      const unlinkedBotIds: string[] = [];
      const deletedTaskIds: string[] = [];
      let deferredIntents = false;

      for (const intent of deleteBotIntents) {
        if (!UltraBotCloud.isSafeCloudId(intent.entity_id)) {
          dropInvalidIntents.push(intent);
          continue;
        }
        if (deletedBotIds.length >= UltraBotCloud.CLOUD_MAX_BOTS_PER_SYNC) {
          deferredIntents = true;
          continue;
        }
        deletedBotIds.push(intent.entity_id);
        sentIntents.push(intent);
      }
      for (const intent of unlinkBotIntents) {
        if (!UltraBotCloud.isSafeCloudId(intent.entity_id)) {
          dropInvalidIntents.push(intent);
          continue;
        }
        if (unlinkedBotIds.length >= UltraBotCloud.CLOUD_MAX_BOTS_PER_SYNC) {
          deferredIntents = true;
          continue;
        }
        unlinkedBotIds.push(intent.entity_id);
        sentIntents.push(intent);
      }
      for (const intent of deleteTaskIntents) {
        if (!UltraBotCloud.isSafeCloudId(intent.entity_id)) {
          dropInvalidIntents.push(intent);
          continue;
        }
        if (deletedTaskIds.length >= UltraBotCloud.CLOUD_MAX_TRIGGERS_PER_SYNC) {
          deferredIntents = true;
          continue;
        }
        deletedTaskIds.push(intent.entity_id);
        sentIntents.push(intent);
      }

      const buildSyncPayload = (
        currentTriggers: ReadonlyArray<UltraBotCloud.CloudSyncTrigger>,
      ): UltraBotCloud.CloudSyncRequest => ({
        environmentId: cloud.environmentId,
        timeZone,
        ...(invalidBotReasons.size || invalidTaskReasons.size || deferredIntents
          ? { partialInventory: true }
          : {}),
        bots: validBots,
        triggers: currentTriggers,
        ...(deletedBotIds.length > 0 ? { deletedBotIds } : {}),
        ...(deletedTaskIds.length > 0 ? { deletedTaskIds } : {}),
        ...(unlinkedBotIds.length > 0 ? { unlinkedBotIds } : {}),
      });

      // Enforce the Worker's 256 KiB host API payload budget by quarantining overflow triggers.
      const includedTriggers = [...triggers];
      let payload = buildSyncPayload(includedTriggers);
      while (
        includedTriggers.length > 0 &&
        UltraBotCloud.cloudSyncPayloadByteLength(payload) > UltraBotCloud.CLOUD_MAX_HOST_API_BYTES
      ) {
        const dropped = includedTriggers.pop()!;
        invalidTaskReasons.set(dropped.taskId, "Cloud sync payload exceeded the host size limit.");
        const droppedIntents = triggerIntentRows.get(dropped.taskId);
        if (droppedIntents) {
          for (const row of droppedIntents) quarantinedIntents.push(row);
        }
        triggerIntentRows.delete(dropped.taskId);
        payload = buildSyncPayload(includedTriggers);
      }
      for (const included of includedTriggers) {
        const attached = triggerIntentRows.get(included.taskId);
        if (attached) {
          for (const row of attached) sentIntents.push(row);
        }
      }

      if (invalidBotReasons.size > 0 || invalidTaskReasons.size > 0) {
        yield* Effect.logWarning(
          "Ultra Bot cloud sync quarantined one or more invalid local items",
          {
            invalidBotCount: invalidBotReasons.size,
            invalidTaskCount: invalidTaskReasons.size,
          },
        );
      }

      const response = yield* cloud.sync(payload);

      const rejectedBotSet = new Set(response.rejectedBotIds ?? []);
      const rejectedTaskSet = new Set(response.rejectedTaskIds ?? []);
      if (rejectedBotSet.size > 0 || rejectedTaskSet.size > 0) {
        yield* Effect.logWarning("Ultra Bot cloud sync rejected one or more items", {
          rejectedBotCount: rejectedBotSet.size,
          rejectedTaskCount: rejectedTaskSet.size,
        });
      }

      const intentsToClear = [...sentIntents, ...dropInvalidIntents];
      const updatedRows = yield* sql.withTransaction(
        Effect.gen(function* () {
          // Only clear intents at or below the revision we actually synced so concurrent
          // mutations (second token rotation, delete, unlink, etc.) are never dropped.
          for (const intent of intentsToClear) {
            yield* sql`
              DELETE FROM ultra_bot_cloud_sync_intents
              WHERE entity_type = ${intent.entity_type}
                AND entity_id = ${intent.entity_id}
                AND intent = ${intent.intent}
                AND revision <= ${intent.revision}
            `;
          }
          if (!deferredIntents) {
            yield* sql`
              UPDATE ultra_bot_cloud_sync_meta
              SET synced_revision = MAX(synced_revision, ${snapshot.meta.revision}),
                  last_synced_time_zone = ${timeZone}
              WHERE singleton = 1
            `;
          } else {
            yield* sql`
              UPDATE ultra_bot_cloud_sync_meta
              SET last_synced_time_zone = ${timeZone}
              WHERE singleton = 1
            `;
          }

          let changed = false;
          const syncedTriggerIds = new Set(includedTriggers.map((t) => t.taskId));
          for (const item of response.triggers) {
            if (rejectedTaskSet.has(item.taskId) || !syncedTriggerIds.has(item.taskId)) continue;
            const snap = taskSnapshots.get(item.taskId);
            if (snap === undefined) continue;
            // Guard sync apply against stale local versions and cloud->local unlinks.
            const updated = yield* sql<{ task_id: string }>`
              UPDATE scheduled_tasks
              SET next_run_at = ${item.nextRunAt},
                  last_run_error = CASE
                    WHEN last_run_error = ${CLOUD_SYNC_REJECTED_ERROR}
                      OR last_run_error LIKE ${`${CLOUD_SYNC_SKIPPED_PREFIX}%`}
                    THEN NULL
                    ELSE last_run_error
                  END
              WHERE task_id = ${item.taskId}
                AND bot_id = ${snap.botId}
                AND created_at = ${snap.createdAt}
                AND updated_at = ${snap.updatedAt}
                AND schedule_json = ${snap.scheduleJson}
                AND enabled = ${snap.enabled}
                AND EXISTS (
                  SELECT 1 FROM ultra_bots
                  WHERE id = scheduled_tasks.bot_id
                    AND json_extract(definition, '$.cloudMode') = ${snap.botCloudMode}
                    AND json_extract(definition, '$.enabled') = ${snap.botEnabled ? 1 : 0}
                )
                AND (
                  next_run_at IS NOT ${item.nextRunAt}
                  OR last_run_error = ${CLOUD_SYNC_REJECTED_ERROR}
                  OR last_run_error LIKE ${`${CLOUD_SYNC_SKIPPED_PREFIX}%`}
                )
              RETURNING task_id
            `;
            if (updated.length > 0) changed = true;
          }

          for (const trigger of includedTriggers) {
            if (!rejectedTaskSet.has(trigger.taskId) && !rejectedBotSet.has(trigger.botId))
              continue;
            const snap = taskSnapshots.get(trigger.taskId);
            if (snap === undefined) continue;
            const updated = yield* sql<{ task_id: string }>`
              UPDATE scheduled_tasks
              SET next_run_at = NULL,
                  last_run_error = ${CLOUD_SYNC_REJECTED_ERROR}
              WHERE task_id = ${trigger.taskId}
                AND bot_id = ${snap.botId}
                AND created_at = ${snap.createdAt}
                AND updated_at = ${snap.updatedAt}
                AND schedule_json = ${snap.scheduleJson}
                AND enabled = ${snap.enabled}
                AND last_run_status <> 'running'
                AND EXISTS (
                  SELECT 1 FROM ultra_bots
                  WHERE id = scheduled_tasks.bot_id
                    AND json_extract(definition, '$.cloudMode') = ${snap.botCloudMode}
                    AND json_extract(definition, '$.enabled') = ${snap.botEnabled ? 1 : 0}
                )
                AND (next_run_at IS NOT NULL OR last_run_error IS NOT ${CLOUD_SYNC_REJECTED_ERROR})
              RETURNING task_id
            `;
            if (updated.length > 0) changed = true;
          }

          for (const [taskId, reason] of invalidTaskReasons) {
            const snap = taskSnapshots.get(taskId);
            if (snap === undefined) continue;
            const message = `${CLOUD_SYNC_SKIPPED_PREFIX}${reason}`;
            const updated = yield* sql<{ task_id: string }>`
              UPDATE scheduled_tasks
              SET next_run_at = NULL,
                  last_run_error = ${message}
              WHERE task_id = ${taskId}
                AND bot_id = ${snap.botId}
                AND created_at = ${snap.createdAt}
                AND updated_at = ${snap.updatedAt}
                AND schedule_json = ${snap.scheduleJson}
                AND enabled = ${snap.enabled}
                AND last_run_status <> 'running'
                AND EXISTS (
                  SELECT 1 FROM ultra_bots
                  WHERE id = scheduled_tasks.bot_id
                    AND json_extract(definition, '$.cloudMode') = ${snap.botCloudMode}
                    AND json_extract(definition, '$.enabled') = ${snap.botEnabled ? 1 : 0}
                )
                AND (next_run_at IS NOT NULL OR last_run_error IS NOT ${message})
              RETURNING task_id
            `;
            if (updated.length > 0) changed = true;
          }

          return changed;
        }),
      );

      const nextQuarantinedIntentRevisions = new Map<string, number>();
      for (const intent of quarantinedIntents) {
        const key = cloudSyncIntentKey(intent);
        const prev = nextQuarantinedIntentRevisions.get(key) ?? 0;
        if (intent.revision > prev) nextQuarantinedIntentRevisions.set(key, intent.revision);
      }

      const nowMs = DateTime.toEpochMillis(yield* localNow);
      yield* Ref.update(cloudRuntime, (state) => ({
        ...state,
        lastSyncAtMs: nowMs,
        lastSyncOk: true,
        lastSyncedTimeZone: timeZone,
        quarantinedIntentRevisions: nextQuarantinedIntentRevisions,
      }));

      if (updatedRows) yield* notifyChanged;
    },
    cloudSyncPermit.withPermits(1),
    Effect.catch((cause) =>
      Ref.update(cloudRuntime, (state) => ({ ...state, lastSyncOk: false })).pipe(
        Effect.andThen(
          Effect.logWarning(
            UltraBotCloud.isUltraBotCloudError(cause) && cause.status === 400
              ? "Cloud Bot sync rejected. Check the control plane version and inventory."
              : "Ultra Bot cloud sync unavailable",
            {
              operation: "sync",
              status: UltraBotCloud.isUltraBotCloudError(cause) ? cause.status : undefined,
            },
          ),
        ),
      ),
    ),
  );

  const forkSync = syncCloudState().pipe(Effect.forkIn(serviceScope), Effect.asVoid);

  return {
    loadCloudBotIds,
    recordSecretChangedInTx,
    wake: () => forkSync,
    active: {
      cloud,
      cloudRuntime,
      readCloudSyncMetaAndIntents,
      readCloudSyncSnapshot,
      syncCloudState,
    },
  };
});

export type UltraBotCloudSync = Effect.Success<ReturnType<typeof make>>;
