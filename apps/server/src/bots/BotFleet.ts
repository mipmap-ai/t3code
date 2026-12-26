import { ForwardCompatibleArray, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_CONFIG_PATCH_VERSION,
  BOT_FLEET_VERSION,
  BOT_MUTATION_VERSION,
  type BotConfigPatchInput,
  type BotConfigPatchModelSelection,
  type BotConfigPatchResult,
  type BotFleetBot,
  type BotFleetCounts,
  type BotFleetCoverageGap,
  type BotFleetDispatchEvidence,
  type BotFleetInput,
  type BotFleetResult,
  type BotFleetRunEvidence,
  type BotFleetRunOutcome,
  type BotFleetWaitingRun,
  type BotMutationInput,
  type BotMutationResult,
  type BotMutationStep,
} from "@t3tools/contracts/botFleet";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type UltraBot,
  ScheduledTaskError,
  UltraBotFieldLink,
} from "@t3tools/contracts/scheduledTask";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { modelCatalogSwitchedByOptions } from "../mcp/OrchestratorMcpService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import {
  type BotCallerGrant,
  BotPatchRejected,
  type BotPatchSet,
} from "../scheduledTasks/UltraBots.ts";
import { BOT_TELEMETRY_RETENTION_DAYS } from "./BotTelemetry.ts";

/** One read stays bounded however many Bots a host holds; the rest is reported as truncated. */
const MAX_FLEET_BOTS = 500;
const RUN_FACT = "bot.run.terminal";
const DISPATCH_FACTS = ["bot.run.refused", "bot.run.dispatch_failed"] as const;
/** Interrupted and cancelled runs were stopped, not decided; they neither raise nor clear. */
const DECISIVE_OUTCOMES = ["completed", "failed", "timed_out", "never_started"];
/** Without interruptions, so a later stop never hides the failure clients fall back to. */
const PROBLEM_OUTCOMES = ["failed", "timed_out", "never_started"];
/**
 * A Bot with more enabled triggers than this omits `latestByTrigger` rather than send a partial
 * list. Deleted and disabled triggers never count toward it.
 */
export const MAX_TRIGGER_EVIDENCE = 64;
/** Waiting runs named per Bot; past it clients see fewer names than `awaitingInput` counts. */
const MAX_WAITING_RUNS = 4;
const QUEUED_STATUSES = new Set(["preparing", "queued"]);
const ACTIVE_STATUSES = new Set(["starting", "running", "waiting"]);
/** Matches the telemetry sweep, which records a request with no run as never started. */
const NEVER_STARTED_AFTER_MS = 24 * 60 * 60 * 1000;

const decodeFieldLinks = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ForwardCompatibleArray(UltraBotFieldLink)),
);

const encodeGrid = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Array(Schema.Tuple([Schema.Number, Schema.String, Schema.String]))),
);

const emptyCounts = (): { -readonly [K in keyof BotFleetCounts]: number } => ({
  completed: 0,
  failed: 0,
  timedOut: 0,
  interrupted: 0,
  cancelled: 0,
  neverStarted: 0,
  refused: 0,
  dispatchFailed: 0,
});

function countKey(kind: string, outcome: string | null): keyof BotFleetCounts | undefined {
  if (kind === "bot.run.refused") return "refused";
  if (kind === "bot.run.dispatch_failed") return "dispatchFailed";
  switch (outcome) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "timed_out":
      return "timedOut";
    case "interrupted":
      return "interrupted";
    case "cancelled":
    case "rolled_back":
      return "cancelled";
    case "never_started":
      return "neverStarted";
    default:
      return undefined;
  }
}

/** Bucket starts in UTC: trailing hours for `24h`, calendar days in `zone` otherwise. */
export function fleetBuckets(
  now: DateTime.Utc,
  window: BotFleetInput["window"],
  zone: DateTime.TimeZone,
): readonly DateTime.DateTime[] {
  if (window === "24h") {
    const start = DateTime.subtract(now, { hours: 24 });
    return Array.from({ length: 24 }, (_, index) => DateTime.add(start, { hours: index }));
  }
  const days = window === "7d" ? 7 : 30;
  const today = DateTime.startOf(DateTime.setZone(now, zone), "day");
  return Array.from({ length: days }, (_, index) =>
    DateTime.subtract(today, { days: days - 1 - index }),
  );
}

interface EvidenceRow {
  readonly botId: string;
  readonly slot: "latest" | "completed" | "problem" | "dispatch";
  readonly kind: string;
  readonly executionId: string | null;
  readonly occurredAt: string;
  readonly triggerId: string | null;
  readonly configRevision: number | null;
  readonly outcome: string | null;
  readonly origin: string | null;
  readonly reason: string | null;
}

const isRunOutcome = Schema.is(
  Schema.Literals([
    "completed",
    "failed",
    "timed_out",
    "interrupted",
    "cancelled",
    "rolled_back",
    "never_started",
  ]),
);

type RunRow = Omit<EvidenceRow, "slot" | "kind" | "reason">;

function runEvidence(row: RunRow): BotFleetRunEvidence | null {
  if (row.executionId === null || !isRunOutcome(row.outcome)) return null;
  return {
    executionId: row.executionId,
    outcome: row.outcome satisfies BotFleetRunOutcome,
    occurredAt: row.occurredAt,
    triggerId: row.triggerId,
    origin: row.origin ?? "unknown",
    configRevision: row.configRevision,
  };
}

function dispatchEvidence(row: EvidenceRow): BotFleetDispatchEvidence {
  return {
    kind: row.kind === "bot.run.refused" ? "refused" : "dispatch_failed",
    reason: row.reason,
    executionId: row.executionId,
    occurredAt: row.occurredAt,
    triggerId: row.triggerId,
  };
}

/**
 * The destination's own instance for a requested model; never another host's instance id. With a
 * driver, a disabled instance gives way to an enabled one of that driver.
 */
function resolveModelInstance(
  providers: ReadonlyArray<ServerProvider>,
  live: ModelSelection,
  requested: BotConfigPatchModelSelection,
): ServerProvider | undefined {
  const usable = (provider: ServerProvider | undefined) =>
    provider !== undefined && provider.driver === requested.driver && provider.enabled;
  const exact = providers.find((provider) => provider.instanceId === requested.instanceId);
  if (requested.driver === undefined) return exact;
  if (usable(exact)) return exact;
  const current = providers.find((provider) => provider.instanceId === live.instanceId);
  if (usable(current)) return current;
  return providers
    .filter((provider) => provider.driver === requested.driver && provider.enabled)
    .sort(
      (left, right) =>
        Number(right.instanceId === String(requested.driver)) -
          Number(left.instanceId === String(requested.driver)) ||
        (left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0),
    )[0];
}

/** Why `model` with `options` cannot run on `provider`, or undefined when it can. */
function modelSelectionProblem(
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
): string | undefined {
  const lowered = model.toLowerCase();
  const listed =
    provider.models.find((candidate) => candidate.slug === model) ??
    provider.models.find((candidate) =>
      candidate.aliases?.some((alias) => alias.toLowerCase() === lowered),
    );
  const catalog = listed ?? modelCatalogSwitchedByOptions(provider, model, options);
  if (catalog === undefined) {
    // An empty, incomplete or retained catalog, or a folder's own models, may lack a model the
    // provider still runs; those reach the provider, which decides.
    const open =
      provider.models.length === 0 ||
      provider.modelsIncomplete === true ||
      provider.modelsRetained === true ||
      provider.workspaceSnapshots?.some((snapshot) =>
        snapshot.models?.some((candidate) => candidate.slug === model),
      ) === true;
    return open ? undefined : `${model} is not available on this host.`;
  }
  const descriptors = catalog.capabilities?.optionDescriptors;
  if (descriptors === undefined) return undefined;
  const seen = new Set<string>();
  for (const option of options ?? []) {
    const descriptor = descriptors.find((candidate) => candidate.id === option.id);
    const valid =
      !seen.has(option.id) &&
      descriptor !== undefined &&
      (descriptor.type === "boolean"
        ? typeof option.value === "boolean"
        : descriptor.options.some((choice) => choice.id === option.value));
    seen.add(option.id);
    if (!valid) return `Option ${option.id} is not available for ${model} on this host.`;
  }
  return undefined;
}

export const makeBotFleet = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const projects = yield* ProjectService.ProjectService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;

  /**
   * Every Bot on this host with bounded run buckets, latest evidence, live counts and coverage.
   * Reads ids, closed codes and counts only, in a single transaction.
   */
  const read = Effect.fn("BotFleet.read")(
    function* (input: BotFleetInput) {
      const now = yield* DateTime.now;
      const zone =
        (input.timeZone === undefined
          ? undefined
          : Option.getOrUndefined(DateTime.zoneMakeNamed(input.timeZone))) ??
        DateTime.zoneMakeLocal();
      const starts = fleetBuckets(now, input.window, zone).map(DateTime.formatIso);
      const windowStart = starts[0] ?? DateTime.formatIso(now);
      const windowEnd = DateTime.formatIso(now);
      const grid = yield* encodeGrid(
        starts.map((start, index) => [index, start, starts[index + 1] ?? windowEnd] as const),
      );
      const retainedSince = DateTime.formatIso(
        DateTime.subtract(now, { days: BOT_TELEMETRY_RETENTION_DAYS }),
      );
      const neverStartedBefore = DateTime.toEpochMillis(now) - NEVER_STARTED_AFTER_MS;

      const { bots, total, buckets, evidence, triggers, live } = yield* sql.withTransaction(
        Effect.gen(function* () {
          const [{ total } = { total: 0 }] = yield* sql<{ total: number }>`
          SELECT COUNT(*) AS total FROM ultra_bots`;
          const bots = yield* sql<{
            botId: string;
            logicalBotId: string;
            revision: number;
            enabled: number | null;
            fieldLinks: string;
          }>`
          SELECT b.id AS botId, COALESCE(i.logical_bot_id, b.id) AS logicalBotId,
            COALESCE(i.revision, 1) AS revision,
            json_extract(b.definition, '$.enabled') AS enabled,
            (SELECT json_group_array(json_object('field', l.field, 'linkGroupId', l.link_group_id))
              FROM ultra_bot_field_links l WHERE l.bot_id = b.id) AS fieldLinks
          FROM ultra_bots b LEFT JOIN ultra_bot_identities i ON i.bot_id = b.id
          ORDER BY b.id LIMIT ${MAX_FLEET_BOTS}`;
          const buckets = yield* sql<{
            botId: string;
            idx: number;
            kind: string;
            outcome: string | null;
            n: number;
          }>`
          WITH grid AS (
            SELECT json_extract(value, '$[0]') AS idx, json_extract(value, '$[1]') AS start,
              json_extract(value, '$[2]') AS end
            FROM json_each(${grid})
          )
          SELECT e.bot_id AS botId, g.idx, e.kind,
            json_extract(e.payload_json, '$.outcome') AS outcome, COUNT(*) AS n
          FROM ultra_bot_telemetry_events e
          JOIN grid g ON e.occurred_at >= g.start AND e.occurred_at < g.end
          WHERE e.occurred_at >= ${windowStart} AND e.occurred_at < ${windowEnd}
            AND e.kind IN ${sql.in([RUN_FACT, ...DISPATCH_FACTS])}
          GROUP BY e.bot_id, g.idx, e.kind, outcome`;
          // Correlated lookups on (bot_id, kind, occurred_at): one index probe per Bot and slot.
          const latestOf = (
            slot: EvidenceRow["slot"],
            filter: Statement.Fragment,
          ) => sql<EvidenceRow>`
          SELECT b.id AS botId, ${slot} AS slot, e.kind, e.execution_id AS executionId,
            e.occurred_at AS occurredAt, e.trigger_id AS triggerId,
            e.config_revision AS configRevision,
            json_extract(e.payload_json, '$.outcome') AS outcome,
            json_extract(e.payload_json, '$.origin') AS origin,
            json_extract(e.payload_json, '$.reason') AS reason
          FROM (SELECT id FROM ultra_bots ORDER BY id LIMIT ${MAX_FLEET_BOTS}) b
          JOIN ultra_bot_telemetry_events e ON e.event_id = (
            SELECT x.event_id FROM ultra_bot_telemetry_events x
            WHERE x.bot_id = b.id AND ${filter}
            ORDER BY x.occurred_at DESC, x.event_id DESC LIMIT 1)`;
          const evidence = [
            ...(yield* latestOf("latest", sql`x.kind = ${RUN_FACT}`)),
            ...(yield* latestOf(
              "completed",
              sql`x.kind = ${RUN_FACT} AND json_extract(x.payload_json, '$.outcome') = 'completed'`,
            )),
            ...(yield* latestOf(
              "problem",
              sql`x.kind = ${RUN_FACT}
              AND json_extract(x.payload_json, '$.outcome') IN ${sql.in(PROBLEM_OUTCOMES)}`,
            )),
            ...(yield* latestOf("dispatch", sql`x.kind IN ${sql.in(DISPATCH_FACTS)}`)),
          ];
          // The direct slot and each current enabled trigger, one row past the cap marking a Bot
          // whose list would be partial; then one probe on (bot_id, kind, occurred_at) per slot.
          const triggers = yield* sql<RunRow & { readonly slotTriggerId: string | null }>`
          WITH b AS (SELECT id FROM ultra_bots ORDER BY id LIMIT ${MAX_FLEET_BOTS}),
          slots AS (
            SELECT id AS botId, NULL AS triggerId FROM b
            UNION ALL
            SELECT botId, triggerId FROM (
              SELECT s.bot_id AS botId, s.task_id AS triggerId,
                ROW_NUMBER() OVER (PARTITION BY s.bot_id ORDER BY s.task_id) AS position
              FROM scheduled_tasks s JOIN b ON b.id = s.bot_id
              WHERE s.enabled = 1
            )
            WHERE position <= ${MAX_TRIGGER_EVIDENCE + 1}
          )
          SELECT t.botId, t.triggerId AS slotTriggerId, e.execution_id AS executionId,
            e.occurred_at AS occurredAt, e.trigger_id AS triggerId,
            e.config_revision AS configRevision,
            json_extract(e.payload_json, '$.outcome') AS outcome,
            json_extract(e.payload_json, '$.origin') AS origin
          FROM slots t
          LEFT JOIN ultra_bot_telemetry_events e ON e.event_id = (
            SELECT x.event_id FROM ultra_bot_telemetry_events x
            WHERE x.bot_id = t.botId AND x.kind = ${RUN_FACT} AND x.occurred_at >= ${retainedSince}
              AND x.trigger_id IS t.triggerId
              AND json_extract(x.payload_json, '$.outcome') IN ${sql.in(DECISIVE_OUTCOMES)}
            ORDER BY x.occurred_at DESC, x.event_id DESC LIMIT 1)
          ORDER BY t.botId, t.triggerId`;
          // Unrecorded requests only, on the partial index the telemetry sweep uses.
          const live = yield* sql<{
            botId: string;
            status: string | null;
            requestedAt: string;
            threadId: string;
            messageId: string;
            pendingKind: string | null;
          }>`
          SELECT b.bot_id AS botId, r.status, b.requested_at AS requestedAt,
            b.thread_id AS threadId, b.message_id AS messageId,
            -- A reused thread may hold a request left from an earlier run; only one opened since
            -- this run was requested is this run's.
            (SELECT q.kind FROM orchestration_v2_projection_runtime_requests q
              WHERE q.thread_id = b.thread_id AND q.status = 'pending'
                AND q.created_at >= COALESCE(r.requested_at, b.requested_at)
              ORDER BY q.created_at DESC LIMIT 1) AS pendingKind
          FROM ultra_bot_runs b
          LEFT JOIN orchestration_v2_projection_messages m
            ON b.run_id = '' AND m.message_id = b.message_id AND m.thread_id = b.thread_id
          LEFT JOIN orchestration_v2_projection_runs r
            ON r.run_id = COALESCE(NULLIF(b.run_id, ''), m.run_id) AND r.thread_id = b.thread_id
          WHERE b.terminal_recorded_at IS NULL
          ORDER BY b.requested_at DESC, b.message_id DESC`;
          return { bots, total, buckets, evidence, triggers, live };
        }),
      );

      const included = new Set(bots.map((bot) => bot.botId));
      const liveByBot = new Map<
        string,
        { active: number; queued: number; awaitingInput: number; waiting: BotFleetWaitingRun[] }
      >();
      let pendingRecords = 0;
      for (const row of live) {
        const status = row.status;
        const kind =
          status === null
            ? Date.parse(row.requestedAt) < neverStartedBefore
              ? "pending"
              : "queued"
            : QUEUED_STATUSES.has(status)
              ? "queued"
              : ACTIVE_STATUSES.has(status)
                ? "active"
                : "pending";
        if (kind === "pending") {
          pendingRecords += 1;
          continue;
        }
        const entry = liveByBot.get(row.botId) ?? {
          active: 0,
          queued: 0,
          awaitingInput: 0,
          waiting: [],
        };
        entry[kind] += 1;
        // An active run held by an approval or question is still active, but it needs the user.
        if (kind === "active" && row.pendingKind !== null) {
          entry.awaitingInput += 1;
          // Rows arrive newest first, so the cap keeps the most recent requests.
          if (entry.waiting.length < MAX_WAITING_RUNS)
            entry.waiting.push({
              threadId: ThreadId.make(row.threadId),
              messageId: MessageId.make(row.messageId),
              request:
                row.pendingKind === "user_input" || row.pendingKind === "auth_refresh"
                  ? "input"
                  : "approval",
            });
        }
        liveByBot.set(row.botId, entry);
      }

      const totalsByBot = new Map<string, ReturnType<typeof emptyCounts>>();
      const bucketsByBot = new Map<string, Map<number, ReturnType<typeof emptyCounts>>>();
      for (const row of buckets) {
        if (!included.has(row.botId)) continue;
        const key = countKey(row.kind, row.outcome);
        if (key === undefined) continue;
        const totals = totalsByBot.get(row.botId) ?? emptyCounts();
        totals[key] += row.n;
        totalsByBot.set(row.botId, totals);
        const perBot = bucketsByBot.get(row.botId) ?? new Map();
        const bucket = perBot.get(row.idx) ?? emptyCounts();
        bucket[key] += row.n;
        perBot.set(row.idx, bucket);
        bucketsByBot.set(row.botId, perBot);
      }

      const evidenceByBot = new Map<string, Map<EvidenceRow["slot"], EvidenceRow>>();
      for (const row of evidence) {
        const slots = evidenceByBot.get(row.botId) ?? new Map();
        slots.set(row.slot, row);
        evidenceByBot.set(row.botId, slots);
      }

      const triggersByBot = new Map<string, { enabled: number; runs: BotFleetRunEvidence[] }>();
      for (const row of triggers) {
        const entry = triggersByBot.get(row.botId) ?? { enabled: 0, runs: [] };
        if (row.slotTriggerId !== null) entry.enabled += 1;
        const run = runEvidence(row);
        if (run !== null) entry.runs.push(run);
        triggersByBot.set(row.botId, entry);
      }

      const fleetBots: BotFleetBot[] = [];
      for (const bot of bots) {
        const slots = evidenceByBot.get(bot.botId);
        const slot = (name: EvidenceRow["slot"]) => {
          const row = slots?.get(name);
          return row === undefined ? null : runEvidence(row);
        };
        const dispatchRow = slots?.get("dispatch");
        const triggerEvidence = triggersByBot.get(bot.botId) ?? { enabled: 0, runs: [] };
        const liveCounts = liveByBot.get(bot.botId);
        fleetBots.push({
          botId: bot.botId,
          logicalBotId: bot.logicalBotId,
          revision: bot.revision,
          enabled: bot.enabled === 1,
          active: liveCounts?.active ?? 0,
          queued: liveCounts?.queued ?? 0,
          awaitingInput: liveCounts?.awaitingInput ?? 0,
          waitingRuns: liveCounts?.waiting ?? [],
          totals: totalsByBot.get(bot.botId) ?? emptyCounts(),
          buckets: [...(bucketsByBot.get(bot.botId) ?? new Map()).entries()]
            .sort(([left], [right]) => left - right)
            .map(([index, counts]) => ({ index, ...counts })),
          latest: slot("latest"),
          lastCompleted: slot("completed"),
          lastProblem: slot("problem"),
          ...(triggerEvidence.enabled > MAX_TRIGGER_EVIDENCE
            ? {}
            : { latestByTrigger: triggerEvidence.runs }),
          lastDispatchProblem: dispatchRow === undefined ? null : dispatchEvidence(dispatchRow),
          fieldLinks: yield* decodeFieldLinks(bot.fieldLinks),
        });
      }

      const truncatedBots = Math.max(0, total - bots.length);
      const gaps: BotFleetCoverageGap[] = [];
      if (windowStart < retainedSince) gaps.push("retention");
      if (pendingRecords > 0) gaps.push("pending_records");
      if (truncatedBots > 0) gaps.push("truncated");
      return {
        version: BOT_FLEET_VERSION,
        generatedAt: windowEnd,
        window: input.window,
        timeZone: DateTime.zoneToString(zone),
        windowStart,
        windowEnd,
        bucketStarts: starts,
        coverage: {
          complete: gaps.length === 0,
          since: windowStart < retainedSince ? retainedSince : windowStart,
          pendingRecords,
          truncatedBots,
          gaps,
        },
        bots: fleetBots,
      } satisfies BotFleetResult;
    },
    Effect.mapError(
      (cause) => new ScheduledTaskError({ message: "Could not read the Bot Fleet.", cause }),
    ),
  );

  /** Destination-local checks, against the live Bot under its lock. */
  const resolveSet = Effect.fn("BotFleet.resolveSet")(function* (
    live: UltraBot,
    set: NonNullable<BotConfigPatchInput["set"]>,
  ) {
    const { modelSelection, ...rest } = set;
    if (rest.projectId !== undefined && rest.projectId !== live.projectId) {
      const project = yield* projects
        .getById(rest.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(project) || project.value.deletedAt !== null)
        return yield* new BotPatchRejected({
          reason: "project_missing",
          message: "That project is not on this host.",
          field: "projectId",
        });
    }
    if (modelSelection === undefined) return rest satisfies BotPatchSet;
    const providers = yield* providerRegistry.getProviders;
    const target = resolveModelInstance(providers, live.modelSelection, modelSelection);
    if (target === undefined || !target.enabled)
      return yield* new BotPatchRejected({
        reason: "model_unavailable",
        message: `This host has no enabled ${modelSelection.driver ?? modelSelection.instanceId} provider.`,
        field: "modelSelection",
      });
    const problem = modelSelectionProblem(target, modelSelection.model, modelSelection.options);
    if (problem !== undefined)
      return yield* new BotPatchRejected({
        reason: "model_unavailable",
        message: problem,
        field: "modelSelection",
      });
    return {
      ...rest,
      modelSelection: {
        instanceId: target.instanceId,
        model: modelSelection.model,
        ...(modelSelection.options === undefined ? {} : { options: modelSelection.options }),
      },
    } satisfies BotPatchSet;
  });

  /**
   * Applies one installation's minimal change. The same rules hold for every caller; agents pass
   * their grant. Retrying an operation id with the identical request replays its receipt.
   */
  const patch = Effect.fn("BotFleet.patch")(function* (
    input: BotConfigPatchInput,
    options?: { readonly grant?: BotCallerGrant },
  ) {
    const reject = (
      reason: "unsupported_version" | "invalid",
      message: string,
      extra: { readonly field?: string; readonly supportedVersion?: number } = {},
    ): BotConfigPatchResult => ({
      status: "rejected",
      version: BOT_CONFIG_PATCH_VERSION,
      operationId: input.operationId,
      botId: input.botId,
      reason,
      message,
      ...extra,
    });
    if (input.version > BOT_CONFIG_PATCH_VERSION)
      return reject("unsupported_version", "This host does not support that change format.", {
        supportedVersion: BOT_CONFIG_PATCH_VERSION,
      });
    const set = input.set ?? {};
    const clear = input.clear ?? [];
    const links = input.links ?? [];
    const cleared = new Set(clear);
    const both = clear.find((field) => Object.hasOwn(set, field));
    if (both !== undefined || cleared.size !== clear.length)
      return reject(
        "invalid",
        "A field is set and cleared, or cleared twice.",
        both === undefined ? {} : { field: both },
      );
    if (new Set(links.map((link) => link.field)).size !== links.length)
      return reject("invalid", "A field's link is changed twice.");
    const { operationId: _operationId, ...request } = input;
    return yield* scheduledTasks.patchBot(
      {
        operationId: input.operationId,
        botId: input.botId,
        expectedRevision: input.expectedRevision,
        requestDigest: canonicalJsonDigest(request),
        clear,
        links,
        ...(options?.grant === undefined ? {} : { grant: options.grant }),
      },
      (live) => resolveSet(live, set),
    );
  });

  /**
   * Applies one versioned Bot or trigger step. Retrying an operation id with the identical step
   * replays its receipt; secret values never enter the digest that identifies the request.
   */
  const mutate = Effect.fn("BotFleet.mutate")(function* (
    input: BotMutationInput,
    options?: { readonly grant?: BotCallerGrant },
  ) {
    if (input.version > BOT_MUTATION_VERSION)
      return {
        status: "rejected",
        version: BOT_MUTATION_VERSION,
        operationId: input.operationId,
        step: input.step.type,
        botId: input.step.type === "createBot" ? input.step.bot.id : input.step.botId,
        ...("triggerId" in input.step ? { triggerId: input.step.triggerId } : {}),
        reason: "unsupported_version",
        message: "This host does not support that change format.",
        supportedVersion: BOT_MUTATION_VERSION,
      } satisfies BotMutationResult;
    return yield* scheduledTasks.mutate({
      operationId: input.operationId,
      requestDigest: canonicalJsonDigest({
        version: input.version,
        step: withoutSecretValues(input.step),
      }),
      step: input.step,
      ...(options?.grant === undefined ? {} : { grant: options.grant }),
    });
  });

  return { read, patch, mutate };
});

/** Keeps whether a secret was supplied, never its value, so no receipt can reveal one. */
function withoutSecretValues(step: BotMutationStep): unknown {
  if (step.type !== "upsertTrigger" || step.trigger.schedule.type !== "webhook") return step;
  const signature = step.trigger.schedule.signature;
  if (signature == null) return step;
  const { secret, secretRef, ...rest } = signature;
  return {
    ...step,
    trigger: {
      ...step.trigger,
      schedule: {
        ...step.trigger.schedule,
        signature: {
          ...rest,
          // A spent reference may be replaced by typed input when recovering after restart.
          ...(secret === undefined && secretRef === undefined ? {} : { secret: true }),
        },
      },
    },
  };
}
