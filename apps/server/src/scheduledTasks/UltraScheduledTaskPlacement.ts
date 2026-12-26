import type {
  CommandId,
  EnvironmentId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { managedRuntimeModeDenial } from "@t3tools/contracts/managedPolicy";
import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  type ScheduledTask,
  ScheduledTaskError,
  type ScheduledTaskRunsOn,
  type ScheduledTaskThreadMode,
  scheduledTaskStaysHere,
} from "@t3tools/contracts/scheduledTask";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as AutoLaunch from "../peer/AutoLaunch.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { ServerActivation } from "../serverActivation.ts";

const SCHEDULE_REQUEST_NAMESPACE = "scheduled-tasks";
const MAX_CLIENT_REQUEST_ID_LENGTH = 256;
const PLACEMENT_HISTORY_LIMIT = 100;
const REMOTE_FOLLOW_WAIT_MS = 10 * 60 * 1_000;
const REMOTE_FOLLOW_MAX_BACKOFF = Duration.minutes(5);
const REMOTE_FOLLOW_MAX_DEFECTS = 3;

const UNSUCCESSFUL_REMOTE_RUN_ERRORS: Readonly<Record<string, string>> = {
  failed: "The run failed.",
  interrupted: "The run was stopped.",
  cancelled: "The run was cancelled.",
  rolled_back: "The run was rolled back.",
};

/** How a remote outcome watch retries unreachable peers; tests step it by hand. */
export const RemoteFollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/scheduledTasks/UltraScheduledTaskPlacement/RemoteFollowRetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, REMOTE_FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

const { decodeStoredPlacement, encodeStoredPlacement } = AutoLaunch;

type ScheduledTaskStaysHereReason = NonNullable<ReturnType<typeof scheduledTaskStaysHere>>;

export function runsOnRefusalMessage(reason: ScheduledTaskStaysHereReason): string {
  switch (reason) {
    case "bot":
      return "Bot triggers choose where they run through the Bot's cloud mode, not runsOn.";
    case "thread":
      return "Only schedules that start a new thread for each run can run on another machine.";
    case "gate-script":
      return "Schedules with a gate script run on this machine.";
    case "workspace":
      return "Running on another machine requires a new worktree starting from origin in a Git project without extra repositories.";
  }
}

const RUNS_ON_REFUSAL_MESSAGES: ReadonlySet<string> = new Set([
  runsOnRefusalMessage("bot"),
  runsOnRefusalMessage("thread"),
  runsOnRefusalMessage("gate-script"),
  runsOnRefusalMessage("workspace"),
]);

export const isRunsOnRefusalMessage = (message: string): boolean =>
  RUNS_ON_REFUSAL_MESSAGES.has(message);

/**
 * Validates and resolves `runsOn` for a schedule save. An explicit `"auto"` on an ineligible
 * schedule is refused; an omitted value keeps the stored setting while still eligible and
 * otherwise falls back to `"here"`.
 */
export function resolveScheduledTaskRunsOn(input: {
  readonly requested: ScheduledTaskRunsOn | undefined;
  readonly stored: ScheduledTaskRunsOn | undefined;
  readonly botId?: string | undefined;
  readonly threadId: ThreadId | null;
  readonly threadMode: ScheduledTaskThreadMode;
  readonly gateScript: string | null | undefined;
  readonly workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy;
  readonly isNonGitProject?: boolean | undefined;
}):
  | { readonly _tag: "ok"; readonly runsOn: ScheduledTaskRunsOn }
  | { readonly _tag: "refused"; readonly message: string } {
  const staysHere =
    scheduledTaskStaysHere(input) ?? (input.isNonGitProject === true ? "workspace" : undefined);
  if (input.requested === "auto") {
    return staysHere === undefined
      ? { _tag: "ok", runsOn: "auto" }
      : { _tag: "refused", message: runsOnRefusalMessage(staysHere) };
  }
  if (input.requested === "here") return { _tag: "ok", runsOn: "here" };
  return { _tag: "ok", runsOn: staysHere === undefined ? (input.stored ?? "here") : "here" };
}

const isLaunchUnconfirmedError = Schema.is(AutoLaunch.LaunchUnconfirmedError);
const isScheduledTaskError = Schema.is(ScheduledTaskError);

/**
 * True when a scheduled run failed after a peer machine was already asked to start it without
 * confirming, so webhook callers must keep the deduplication claim instead of replaying locally.
 */
export const isUnconfirmedRemoteLaunch = (cause: Cause.Cause<unknown>): boolean =>
  cause.reasons.some((reason) => {
    if (!Cause.isFailReason(reason)) return false;
    const error = reason.error;
    if (isLaunchUnconfirmedError(error)) return true;
    return isScheduledTaskError(error) && isLaunchUnconfirmedError(error.cause);
  });

/**
 * Checks whether an interrupted `running` task already durably recorded a remote machine before a
 * crash, so startup recovery never starts a second run under a fresh fireKey. Returns `false` when
 * the lookup itself fails so recovery suppresses automatic retry instead of duplicating work.
 */
export const findInterruptedRemoteRun = Effect.fn(
  "UltraScheduledTaskPlacement.findInterruptedRemoteRun",
)(function* (taskId: ScheduledTaskId, startedAtIso: string) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly fire_key: string;
    readonly label: string;
    readonly thread_id: ThreadId | null;
  }>`
    SELECT fire_key, label, thread_id
    FROM ultra_scheduled_task_placements
    WHERE task_id = ${taskId}
      AND started_at = ${startedAtIso}
      AND environment_id IS NOT NULL
    ORDER BY rowid DESC
    LIMIT 1
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows[0]),
    Effect.orElseSucceed(() => false as const),
  );
});

export interface RemoteLaunchResult {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
}

export interface RemoteOutcomeWatchHost {
  readonly notifyChanged: Effect.Effect<void>;
  readonly outcomeWatches: FiberMap.FiberMap<ScheduledTaskId>;
}

/**
 * Places eligible `runsOn: "auto"` scheduled task runs on linked machines using `AutoLaunch`,
 * persists each `fireKey`'s chosen machine before calling the peer, and follows remote run
 * outcomes back into `scheduled_tasks`.
 */
export class UltraScheduledTaskPlacement extends Context.Service<
  UltraScheduledTaskPlacement,
  {
    /**
     * Tries to start the run on a linked machine. Returns `undefined` when it should start here
     * instead; fails when a chosen machine may have started the run without confirming it.
     */
    readonly launch: (input: {
      readonly task: ScheduledTask;
      readonly workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy;
      readonly fireKey: string;
      readonly commandId: CommandId;
      readonly startedAtIso: string;
      readonly prompt: string;
      readonly persistLocal?: boolean;
    }) => Effect.Effect<RemoteLaunchResult | undefined, ScheduledTaskError>;
    /**
     * Fails with an unconfirmed-launch error if `fireKey` already recorded a remote machine before
     * the task was edited to a bound thread, preventing a duplicate local send on webhook replay.
     */
    readonly rejectRecordedRemoteReplay: (input: {
      readonly taskId: ScheduledTaskId;
      readonly fireKey: string;
      readonly startedAtIso: string;
    }) => Effect.Effect<void, ScheduledTaskError>;
    /** Persists a confirmed remote launch atomically inside `runTask`'s completion transaction. */
    readonly recordConfirmedInTx: (input: {
      readonly taskId: ScheduledTaskId;
      readonly startedAtIso: string;
      readonly fireKey: string;
      readonly remote: RemoteLaunchResult;
    }) => Effect.Effect<void, SqlError.SqlError>;
    /** Watches a confirmed remote run until it ends and updates the task row accordingly. */
    readonly watchOutcome: (
      host: RemoteOutcomeWatchHost,
      input: {
        readonly taskId: ScheduledTaskId;
        readonly startedAtIso: string;
        readonly environmentId: EnvironmentId;
        readonly label: string;
        readonly threadId: ThreadId;
        readonly runId: RunId | null;
        readonly runtimeMode: RuntimeMode;
        readonly interactionMode: ProviderInteractionMode;
      },
    ) => Effect.Effect<void>;
    /** Resumes remote outcome watches that a server restart left pending. */
    readonly resumeWatches: (host: RemoteOutcomeWatchHost) => Effect.Effect<void>;
  }
>()("t3/scheduledTasks/UltraScheduledTaskPlacement") {}

const scheduleScope = (
  environmentId: EnvironmentId,
  modes: {
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  },
  policy: ManagedPolicy.ManagedPolicy["Service"],
): McpInvocationContext.McpInvocationScope =>
  McpInvocationContext.withRuntimeModeCeiling(
    {
      environmentId,
      capabilities: new Set(["orchestration"]),
      issuedAt: 0,
      requestNamespace: SCHEDULE_REQUEST_NAMESPACE,
      thread: undefined,
      client: {
        sessionId: SCHEDULE_REQUEST_NAMESPACE,
        label: "Scheduled tasks",
        access: modes.runtimeMode,
        narrowedTo: {
          runtimeMode: modes.runtimeMode,
          interactionMode: modes.interactionMode,
        },
      },
      linkedEnvironments: policy.document?.limits?.linkedEnvironments !== false,
    },
    policy.document?.limits?.maxRuntimeMode,
  );

const isTerminalRunStatus = (status: string) =>
  status === "completed" ||
  status === "failed" ||
  status === "cancelled" ||
  status === "interrupted" ||
  status === "rolled_back";

const isFinalFollowError = (error: OrchestratorMcpFailure) =>
  error.code === "capability_denied" ||
  error.code === "thread_not_found" ||
  error.code === "run_not_found";

const failOnDefect = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchDefect(effect, (defect) =>
    Effect.logWarning(
      "A scheduled task's remote outcome watch hit a defect",
      Cause.die(defect),
    ).pipe(
      Effect.andThen(Effect.fail(new Cause.UnknownError(defect, "Remote outcome watch defect."))),
    ),
  );

const make = Effect.gen(function* () {
  const autoLaunch = yield* AutoLaunch.AutoLaunch;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const managedPolicy = yield* ManagedPolicy.ManagedPolicy;
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const followRetry = yield* RemoteFollowRetrySchedule;

  const taskError = (taskId: ScheduledTaskId, message: string, cause?: unknown) =>
    new ScheduledTaskError({
      taskId,
      message,
      ...(cause === undefined ? {} : { cause }),
    });

  const normalizeClientRequestId = (commandId: CommandId) => {
    const raw = commandId as string;
    if (raw.length <= MAX_CLIENT_REQUEST_ID_LENGTH) return Effect.succeed(raw);
    return digest.digest(Digest.sha256, new TextEncoder().encode(raw)).pipe(
      Effect.map((hash) => `scheduled-task:sha256:${Hex.encode(hash)}`),
      Effect.orDie,
    );
  };

  const upsertLastRemoteUnconfirmed = (input: {
    readonly taskId: ScheduledTaskId;
    readonly startedAtIso: string;
    readonly fireKey: string;
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }) =>
    sql`
      INSERT INTO ultra_scheduled_task_last_remote
        (task_id, started_at, fire_key, environment_id, label, thread_id, run_id, pending_outcome)
      VALUES (
        ${input.taskId}, ${input.startedAtIso}, ${input.fireKey},
        ${input.environmentId}, ${input.label}, NULL, NULL, 0
      )
      ON CONFLICT (task_id) DO UPDATE SET
        started_at = excluded.started_at,
        fire_key = excluded.fire_key,
        environment_id = excluded.environment_id,
        label = excluded.label,
        thread_id = NULL,
        run_id = NULL,
        pending_outcome = 0
    `.pipe(
      Effect.asVoid,
      Effect.mapError((cause) =>
        taskError(input.taskId, "Could not record scheduled task placement.", cause),
      ),
    );

  const readStoredPlacement = Effect.fn("UltraScheduledTaskPlacement.readStoredPlacement")(
    function* (taskId: ScheduledTaskId, fireKey: string) {
      const rows = yield* sql<{ readonly placement_json: string }>`
        SELECT placement_json FROM ultra_scheduled_task_placements WHERE fire_key = ${fireKey}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) =>
          taskError(taskId, "Could not read scheduled task placement.", cause),
        ),
      );
      const row = rows[0];
      if (row === undefined) return undefined;
      return yield* decodeStoredPlacement(row.placement_json).pipe(
        Effect.mapError((cause) =>
          taskError(taskId, "Could not decode scheduled task placement.", cause),
        ),
      );
    },
  );

  const trimPlacementsInTx = (taskId: ScheduledTaskId, keepFireKey: string) =>
    sql`
      DELETE FROM ultra_scheduled_task_placements
      WHERE task_id = ${taskId}
        AND fire_key <> ${keepFireKey}
        AND NOT EXISTS (
          SELECT 1 FROM scheduled_task_webhook_pending pending
          WHERE pending.task_id = ultra_scheduled_task_placements.task_id
            AND pending.state IN ('pending', 'dispatching', 'running', 'failed', 'unconfirmed')
            AND (${taskId} || ':webhook:' || pending.delivery_id) = ultra_scheduled_task_placements.fire_key
        )
        AND rowid NOT IN (
          SELECT rowid FROM ultra_scheduled_task_placements
          WHERE task_id = ${taskId}
          ORDER BY rowid DESC
          LIMIT ${PLACEMENT_HISTORY_LIMIT}
        )
    `.pipe(Effect.asVoid);

  const recordHere = Effect.fn("UltraScheduledTaskPlacement.recordHere")(function* (
    taskId: ScheduledTaskId,
    fireKey: string,
    startedAtIso: string,
  ) {
    const encoded = yield* encodeStoredPlacement("here").pipe(
      Effect.mapError((cause) =>
        taskError(taskId, "Could not encode scheduled task placement.", cause),
      ),
    );
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            INSERT INTO ultra_scheduled_task_placements
              (fire_key, task_id, started_at, placement_json, environment_id, label, thread_id, created_at)
            VALUES (${fireKey}, ${taskId}, ${startedAtIso}, ${encoded}, NULL, NULL, NULL, ${startedAtIso})
            ON CONFLICT (fire_key) DO NOTHING
          `;
          yield* trimPlacementsInTx(taskId, fireKey);
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          taskError(taskId, "Could not record scheduled task placement.", cause),
        ),
      );
  });

  const failRecordedRemoteEditConflict = (
    taskId: ScheduledTaskId,
    fireKey: string,
    startedAtIso: string,
    placed: Exclude<AutoLaunch.Placement, "here">,
  ) =>
    upsertLastRemoteUnconfirmed({
      taskId,
      startedAtIso,
      fireKey,
      environmentId: placed.environmentId,
      label: placed.label,
    }).pipe(
      Effect.andThen(
        Effect.fail(
          taskError(
            taskId,
            `"${placed.label}" may have already started this run before the schedule changed. Resolve it there before running again.`,
            new AutoLaunch.LaunchUnconfirmedError({
              environmentId: placed.environmentId,
              label: placed.label,
              cause: new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "The schedule changed after remote dispatch.",
              }),
            }),
          ),
        ),
      ),
    );

  const rejectRecordedRemoteReplay: UltraScheduledTaskPlacement["Service"]["rejectRecordedRemoteReplay"] =
    Effect.fn("UltraScheduledTaskPlacement.rejectRecordedRemoteReplay")(function* ({
      taskId,
      fireKey,
      startedAtIso,
    }) {
      const existing = yield* readStoredPlacement(taskId, fireKey);
      if (existing !== undefined && existing !== "here") {
        return yield* failRecordedRemoteEditConflict(taskId, fireKey, startedAtIso, existing);
      }
      if (existing === undefined) {
        yield* recordHere(taskId, fireKey, startedAtIso);
      }
    });

  const launch: UltraScheduledTaskPlacement["Service"]["launch"] = Effect.fn(
    "UltraScheduledTaskPlacement.launch",
  )(function* ({
    task,
    workspaceStrategy,
    fireKey,
    commandId,
    startedAtIso,
    prompt,
    persistLocal,
  }) {
    const existing = yield* readStoredPlacement(task.id, fireKey);
    if (existing === "here") return undefined;

    const message =
      prompt.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
        ? prompt
        : prompt.trim().length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
          ? prompt.trim()
          : undefined;
    const eligible =
      task.runsOn === "auto" &&
      scheduledTaskStaysHere({ ...task, workspaceStrategy }) === undefined &&
      workspaceStrategy.type === "worktree" &&
      managedRuntimeModeDenial(managedPolicy.summary, task.runtimeMode) === undefined &&
      managedPolicy.document?.limits?.linkedEnvironments !== false &&
      message !== undefined;
    if (!eligible) {
      if (existing !== undefined) {
        return yield* failRecordedRemoteEditConflict(task.id, fireKey, startedAtIso, existing);
      }
      if (persistLocal === true) {
        yield* recordHere(task.id, fireKey, startedAtIso);
      }
      return undefined;
    }

    const hereId = yield* environment.getEnvironmentId;
    const scope = scheduleScope(
      hereId,
      { runtimeMode: task.runtimeMode, interactionMode: task.interactionMode },
      managedPolicy,
    );
    const clientRequestId = yield* normalizeClientRequestId(commandId);
    const worktreeStrategy = {
      type: "worktree" as const,
      baseRef: workspaceStrategy.baseRef,
      startFromOrigin: true as const,
      ...(workspaceStrategy.branch === undefined ? {} : { branch: workspaceStrategy.branch }),
    };
    const launchInput = {
      environmentId: PeerForwarding.AUTO_ENVIRONMENT,
      projectId: task.projectId,
      title: task.title,
      message,
      modelSelection: task.modelSelection,
      runtimeMode: task.runtimeMode,
      interactionMode: task.interactionMode,
      workspaceStrategy: worktreeStrategy,
      clientRequestId,
    };
    const resolvedLaunch: AutoLaunch.ResolvedLaunch = {
      projectId: task.projectId,
      strategy: worktreeStrategy,
      modelSelection: task.modelSelection,
      runtimeMode: task.runtimeMode,
      interactionMode: task.interactionMode,
    };

    const record = {
      read: Effect.gen(function* () {
        if (existing === undefined) return undefined;
        // Replaying a prior fireKey after a crash updates last_remote for this attempt before
        // sending, so even an unconfirmed retry still names the chosen machine.
        yield* upsertLastRemoteUnconfirmed({
          taskId: task.id,
          startedAtIso,
          fireKey,
          environmentId: existing.environmentId,
          label: existing.label,
        });
        return existing;
      }),
      write: Effect.fn("UltraScheduledTaskPlacement.writePlacement")(function* (
        placed: AutoLaunch.Placement,
      ) {
        const encoded = yield* encodeStoredPlacement(placed).pipe(
          Effect.mapError((cause) =>
            taskError(task.id, "Could not encode scheduled task placement.", cause),
          ),
        );
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (placed === "here") {
                yield* sql`
                  INSERT INTO ultra_scheduled_task_placements
                    (fire_key, task_id, started_at, placement_json, environment_id, label, thread_id, created_at)
                  VALUES (${fireKey}, ${task.id}, ${startedAtIso}, ${encoded}, NULL, NULL, NULL, ${startedAtIso})
                  ON CONFLICT (fire_key) DO UPDATE SET
                    started_at = excluded.started_at,
                    placement_json = excluded.placement_json,
                    environment_id = NULL,
                    label = NULL,
                    thread_id = NULL
                `;
                yield* sql`
                  DELETE FROM ultra_scheduled_task_last_remote
                  WHERE task_id = ${task.id} AND fire_key = ${fireKey}
                `;
                yield* trimPlacementsInTx(task.id, fireKey);
              } else {
                yield* sql`
                  INSERT INTO ultra_scheduled_task_placements
                    (fire_key, task_id, started_at, placement_json, environment_id, label, thread_id, created_at)
                  VALUES (
                    ${fireKey}, ${task.id}, ${startedAtIso}, ${encoded},
                    ${placed.environmentId}, ${placed.label}, NULL, ${startedAtIso}
                  )
                  ON CONFLICT (fire_key) DO UPDATE SET
                    started_at = excluded.started_at,
                    placement_json = excluded.placement_json,
                    environment_id = excluded.environment_id,
                    label = excluded.label
                `;
                yield* sql`
                  INSERT INTO ultra_scheduled_task_last_remote
                    (task_id, started_at, fire_key, environment_id, label, thread_id, run_id, pending_outcome)
                  VALUES (
                    ${task.id}, ${startedAtIso}, ${fireKey},
                    ${placed.environmentId}, ${placed.label}, NULL, NULL, 0
                  )
                  ON CONFLICT (task_id) DO UPDATE SET
                    started_at = excluded.started_at,
                    fire_key = excluded.fire_key,
                    environment_id = excluded.environment_id,
                    label = excluded.label,
                    thread_id = NULL,
                    run_id = NULL,
                    pending_outcome = 0
                `;
                yield* trimPlacementsInTx(task.id, fireKey);
              }
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              taskError(task.id, "Could not record scheduled task placement.", cause),
            ),
          );
      }),
    };

    const placed = yield* autoLaunch
      .launchRecorded(scope, record, launchInput, resolvedLaunch)
      .pipe(
        Effect.catchTags({
          LaunchUnconfirmedError: (error) =>
            Effect.fail(taskError(task.id, `${error.message} ${error.cause.message}`, error)),
        }),
      );
    if (placed === undefined) return undefined;

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE ultra_scheduled_task_placements
            SET thread_id = ${placed.launched.threadId}
            WHERE fire_key = ${fireKey}
          `;
          yield* trimPlacementsInTx(task.id, fireKey);
        }),
      )
      .pipe(Effect.ignore);

    return {
      environmentId: placed.environmentId,
      label: placed.label,
      threadId: placed.launched.threadId,
      runId: placed.launched.runId,
    };
  });

  const recordConfirmedInTx: UltraScheduledTaskPlacement["Service"]["recordConfirmedInTx"] = ({
    taskId,
    startedAtIso,
    fireKey,
    remote,
  }) =>
    sql`
      INSERT INTO ultra_scheduled_task_last_remote
        (task_id, started_at, fire_key, environment_id, label, thread_id, run_id, pending_outcome)
      VALUES (
        ${taskId}, ${startedAtIso}, ${fireKey},
        ${remote.environmentId}, ${remote.label}, ${remote.threadId}, ${remote.runId},
        ${remote.runId === null ? 0 : 1}
      )
      ON CONFLICT (task_id) DO UPDATE SET
        started_at = excluded.started_at,
        fire_key = excluded.fire_key,
        environment_id = excluded.environment_id,
        label = excluded.label,
        thread_id = excluded.thread_id,
        run_id = excluded.run_id,
        pending_outcome = excluded.pending_outcome
    `.pipe(Effect.asVoid);

  const readRemoteFailure = Effect.fn("UltraScheduledTaskPlacement.readRemoteFailure")(
    function* (
      scope: McpInvocationContext.McpInvocationScope,
      environmentId: EnvironmentId,
      threadId: ThreadId,
      runId: RunId | null,
    ) {
      const read = yield* forwarding.readThread(scope, environmentId, {
        threadId,
        view: "activity",
        limit: 50,
        runLimit: 10,
        maxCharsPerItem: 2_000,
      });
      const item = read.items.findLast(
        (candidate) => candidate.type === "error" && (runId === null || candidate.runId === runId),
      );
      return item?.text?.trim() || undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );

  const isPermanentError = Effect.fn("UltraScheduledTaskPlacement.isPermanentError")(
    function* (environmentId: EnvironmentId, error: OrchestratorMcpFailure) {
      if (isFinalFollowError(error)) return true;
      if (error.code !== "invalid_request") return false;
      const link = yield* links.get(environmentId);
      return Option.isNone(link);
    },
    Effect.orElseSucceed(() => false),
  );

  const watchOutcome: UltraScheduledTaskPlacement["Service"]["watchOutcome"] = Effect.fn(
    "UltraScheduledTaskPlacement.watchOutcome",
  )(function* (host, input) {
    const clearPending = sql`
      UPDATE ultra_scheduled_task_last_remote
      SET pending_outcome = 0
      WHERE task_id = ${input.taskId}
        AND started_at = ${input.startedAtIso}
        AND pending_outcome = 1
      RETURNING task_id
    `.pipe(
      Effect.flatMap((rows) => (rows.length > 0 ? host.notifyChanged : Effect.void)),
      Effect.ignoreCause({ log: true }),
    );

    const stillPending = sql<{ readonly present: number }>`
      SELECT 1 AS present
      FROM ultra_scheduled_task_last_remote lr
      JOIN scheduled_tasks st
        ON st.task_id = lr.task_id AND st.last_run_at = lr.started_at
      WHERE lr.task_id = ${input.taskId}
        AND lr.started_at = ${input.startedAtIso}
        AND lr.pending_outcome = 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
    );

    const followOnce = Effect.gen(function* () {
      if (!(yield* stillPending)) return true;
      const hereId = yield* environment.getEnvironmentId;
      const scope = scheduleScope(
        hereId,
        { runtimeMode: input.runtimeMode, interactionMode: input.interactionMode },
        managedPolicy,
      );
      const waited = yield* forwarding.waitForThread(scope, input.environmentId, {
        threadId: input.threadId,
        ...(input.runId === null ? {} : { runId: input.runId }),
        timeoutMs: REMOTE_FOLLOW_WAIT_MS,
        untilDelegatedWorkSettled: true,
      });
      if (!(yield* stillPending)) return true;
      if (waited.timedOut) return false;
      if (waited.runId === null) {
        yield* clearPending;
        return true;
      }
      const resultRun = waited.resultRun ?? { runId: waited.runId, status: waited.status };
      if (!isTerminalRunStatus(resultRun.status)) {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "Remote run has not ended yet.",
        });
      }

      if (resultRun.status === "completed") {
        const removed = yield* sql`
          DELETE FROM scheduled_tasks
          WHERE task_id = ${input.taskId}
            AND last_run_at = ${input.startedAtIso}
            AND last_run_status = 'succeeded'
            AND next_run_at IS NULL
            AND json_extract(schedule_json, '$.type') = 'once'
            AND julianday(last_run_at) >= julianday(json_extract(schedule_json, '$.runAt'))
          RETURNING task_id
        `;
        if (removed.length > 0) yield* host.notifyChanged;
        yield* clearPending;
        return true;
      }

      const errorText =
        (yield* readRemoteFailure(scope, input.environmentId, input.threadId, resultRun.runId)) ??
        UNSUCCESSFUL_REMOTE_RUN_ERRORS[resultRun.status] ??
        "The run failed.";
      const changed = yield* sql.withTransaction(
        Effect.gen(function* () {
          const updated = yield* sql`
            UPDATE scheduled_tasks
            SET last_run_status = 'failed', last_run_error = ${errorText}
            WHERE task_id = ${input.taskId}
              AND last_run_at = ${input.startedAtIso}
              AND last_run_status = 'succeeded'
            RETURNING task_id
          `;
          const cleared = yield* sql`
            UPDATE ultra_scheduled_task_last_remote
            SET pending_outcome = 0
            WHERE task_id = ${input.taskId}
              AND started_at = ${input.startedAtIso}
              AND pending_outcome = 1
            RETURNING task_id
          `;
          return updated.length > 0 || cleared.length > 0;
        }),
      );
      if (changed) yield* host.notifyChanged;
      return true;
    });

    const handleFollowError = Effect.fn("UltraScheduledTaskPlacement.handleFollowError")(function* (
      error: OrchestratorMcpFailure,
    ) {
      if (yield* isPermanentError(input.environmentId, error)) {
        yield* Effect.logWarning("Stopped following scheduled task run on linked machine", {
          taskId: input.taskId,
          environmentId: input.environmentId,
          code: error.code,
        });
        yield* clearPending;
        return;
      }
      return yield* error;
    });

    const follow = Effect.suspend(() => {
      let defects = 0;
      const resetDefects = Effect.sync(() => {
        defects = 0;
      });
      return Effect.gen(function* () {
        const activation = yield* ServerActivation;
        if (activation !== undefined) yield* activation;
        yield* followOnce.pipe(
          Effect.tap(resetDefects),
          Effect.repeat({ while: (done) => !done }),
          Effect.catchTags({
            OrchestratorMcpFailure: handleFollowError,
          }),
          Effect.tapError(() => resetDefects),
          Effect.tapDefect(() =>
            Effect.sync(() => {
              defects += 1;
            }),
          ),
          failOnDefect,
          Effect.retry({
            schedule: followRetry,
            while: () => defects < REMOTE_FOLLOW_MAX_DEFECTS,
          }),
          Effect.catch(() => clearPending),
        );
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not record remote scheduled run outcome", {
            taskId: input.taskId,
            cause,
          }),
        ),
      );
    });

    yield* FiberMap.run(host.outcomeWatches, input.taskId, follow);
  });

  const resumeWatches: UltraScheduledTaskPlacement["Service"]["resumeWatches"] = Effect.fn(
    "UltraScheduledTaskPlacement.resumeWatches",
  )(
    function* (host) {
      const rows = yield* sql<{
        readonly task_id: ScheduledTaskId;
        readonly started_at: string;
        readonly environment_id: EnvironmentId;
        readonly label: string;
        readonly thread_id: ThreadId;
        readonly run_id: RunId | null;
        readonly runtime_mode: RuntimeMode;
        readonly interaction_mode: ProviderInteractionMode;
      }>`
        SELECT
          lr.task_id,
          lr.started_at,
          lr.environment_id,
          lr.label,
          lr.thread_id,
          lr.run_id,
          st.runtime_mode,
          st.interaction_mode
        FROM ultra_scheduled_task_last_remote lr
        JOIN scheduled_tasks st
          ON st.task_id = lr.task_id AND st.last_run_at = lr.started_at
        WHERE lr.pending_outcome = 1 AND lr.thread_id IS NOT NULL
      `.pipe(NodeSqliteClient.readOnly);

      yield* Effect.forEach(
        rows,
        (row) =>
          watchOutcome(host, {
            taskId: row.task_id,
            startedAtIso: row.started_at,
            environmentId: row.environment_id,
            label: row.label,
            threadId: row.thread_id,
            runId: row.run_id,
            runtimeMode: row.runtime_mode,
            interactionMode: row.interaction_mode,
          }),
        { discard: true },
      );
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not resume remote scheduled run outcome watches", { cause }),
    ),
  );

  return UltraScheduledTaskPlacement.of({
    launch,
    rejectRecordedRemoteReplay,
    recordConfirmedInTx,
    watchOutcome,
    resumeWatches,
  });
});

export const layer = Layer.effect(UltraScheduledTaskPlacement, make);
