import {
  DEFAULT_EVENT_COOLDOWN_SECONDS,
  type ScheduledTask,
  type ScheduledTaskSchedule,
  type ScheduledTaskUpsertSchedule,
  type UltraBot,
  type UltraBotEventType,
} from "@t3tools/contracts/scheduledTask";
import {
  currentFixedTimeSlot,
  isMissedFixedTimeRun,
  isSameSchedule,
  nextScheduledRunAt,
} from "@t3tools/shared/scheduledTaskSchedule";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { botTriggerScheduleFromDraft, type BotTriggerDraft } from "./botTriggerDraft.ts";

/**
 * Read-only preview of when a Bot trigger runs, built from the scheduler's own timing rules
 * (`@t3tools/shared/scheduledTaskSchedule`). It never dispatches, never reads in-memory host
 * state, and copies no webhook URL, token or secret into its result.
 */

export type BotTriggerPreviewSchedule = ScheduledTaskSchedule | ScheduledTaskUpsertSchedule;

export type BotTriggerPreviewSavedTask = Pick<
  ScheduledTask,
  "enabled" | "schedule" | "nextRunAt" | "lastRunAt" | "lastRunStatus"
> &
  Partial<Pick<ScheduledTask, "blockedByPolicy" | "webhook">>;

export interface BotTriggerPreviewInput {
  readonly nowMs: number;
  /** The schedule as it would be saved. `null` when the draft does not validate. */
  readonly schedule: BotTriggerPreviewSchedule | null;
  readonly enabled: boolean;
  /** The host's saved row for this trigger, when there is one. */
  readonly saved?: BotTriggerPreviewSavedTask | null | undefined;
  readonly bot: Pick<UltraBot, "enabled" | "cloudMode">;
  /** `ScheduledTaskListResult.timeZone`. Older hosts omit it; the device zone stands in. */
  readonly hostTimeZone?: string | undefined;
  /** The host's managed-policy refusal for webhook triggers, for triggers not yet saved. */
  readonly webhookPolicyBlock?: string | undefined;
  /** Upcoming slots to list. Default 3. */
  readonly count?: number | undefined;
}

export type BotTriggerPreviewState =
  /** The draft does not validate. */
  | "invalid"
  /** A managed policy refuses this trigger; see `policyBlock`. */
  | "blocked"
  | "paused_bot"
  | "paused_trigger"
  /** Upcoming runs are listed in `slots`. */
  | "scheduled"
  /** `dueAtMs` has passed and the trigger runs once at the next scheduler check. */
  | "due"
  /** A run is in progress. The next slot is fixed when it finishes. */
  | "running"
  /** A one-time trigger that already ran. */
  | "consumed"
  /** A one-time trigger whose time passed without a run. */
  | "elapsed"
  /** A repeating trigger with no next run stored by the host. */
  | "unscheduled"
  | "on_request"
  | "on_event";

/**
 * - `saved`: the host's stored next run.
 * - `computed`: what the scheduler stores with its own rules, absent other activity.
 * - `estimate`: depends on when a run finishes, or on cloud timing.
 */
export type BotTriggerPreviewSlotBasis = "saved" | "computed" | "estimate";

export interface BotTriggerPreviewSlot {
  readonly atMs: number;
  readonly iso: string;
  readonly basis: BotTriggerPreviewSlotBasis;
}

/**
 * - `this_host`: the host's own timer, only while its server is running.
 * - `cloud_pinned`: cloud timing, dispatched only to this host.
 * - `cloud_any`: cloud timing, claimed by one eligible host. Which one is not known ahead.
 */
export type BotTriggerPreviewDispatch = "this_host" | "cloud_pinned" | "cloud_any";

export type BotTriggerPreviewNote =
  /** Interval runs count from when the previous run finishes, so later slots are the earliest. */
  | "interval_from_completion"
  /** A fixed-time slot more than ten minutes late is skipped, not run. */
  | "fixed_time_grace"
  /** Cloud decides timing; later slots are estimates until it syncs. */
  | "cloud_timing"
  | "cloud_any_winner_unknown"
  /** The host did not report its zone; fixed times use this device's zone. */
  | "zone_from_device"
  /** Events arriving while a run is in progress are skipped. */
  | "event_skipped_while_running"
  /** Cooldown and duplicate-episode history live in host memory and are not visible here. */
  | "event_guard_state_unknown";

export interface BotTriggerPreviewSkippedSlot {
  readonly atMs: number;
  readonly iso: string;
  readonly reason: "missed_grace";
}

export interface BotTriggerPreviewWebhook {
  readonly ingress: "host_relay" | "cloud_gateway";
  /** Whether the host has a public URL for this hook. `null` until the trigger is saved. */
  readonly urlReady: boolean | null;
  readonly signed: boolean;
}

export interface BotTriggerPreviewEvent {
  readonly event: UltraBotEventType;
  /** Events fire on each host separately, never through cloud dispatch. */
  readonly scope: "host" | "project";
  /** Matched ref for git events, `HEAD` when unset. */
  readonly ref: string | null;
  readonly delaySeconds: number;
  readonly cooldownSeconds: number;
}

export interface BotTriggerPreview {
  readonly state: BotTriggerPreviewState;
  readonly dispatch: BotTriggerPreviewDispatch;
  /** The zone fixed-time slots resolve in. Present only for fixed-time triggers. */
  readonly timeZone: { readonly id: string; readonly source: "host" | "device" } | null;
  readonly dueAtMs: number | null;
  readonly slots: ReadonlyArray<BotTriggerPreviewSlot>;
  readonly skipped: ReadonlyArray<BotTriggerPreviewSkippedSlot>;
  readonly policyBlock: string | null;
  readonly webhook: BotTriggerPreviewWebhook | null;
  readonly event: BotTriggerPreviewEvent | null;
  readonly notes: ReadonlyArray<BotTriggerPreviewNote>;
}

type TimedSchedule = Extract<ScheduledTaskSchedule, { type: "interval" | "fixed_time" | "once" }>;

function resolveZone(hostTimeZone: string | undefined): {
  readonly zone: DateTime.TimeZone;
  readonly id: string;
  readonly source: "host" | "device";
} {
  if (hostTimeZone) {
    const named = DateTime.zoneMakeNamed(hostTimeZone);
    if (Option.isSome(named)) return { zone: named.value, id: hostTimeZone, source: "host" };
  }
  const id = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const named = DateTime.zoneMakeNamed(id);
  return {
    zone: Option.isSome(named) ? named.value : DateTime.zoneMakeLocal(),
    id,
    source: "device",
  };
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const parsed = DateTime.make(value);
  return Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : null;
}

/** Mirrors the service's `nextRunAt`: unrepresentable occurrences have no next run. */
function nextAfter(schedule: TimedSchedule, fromMs: number, zone: DateTime.TimeZone) {
  try {
    const next = nextScheduledRunAt(schedule, DateTime.setZone(DateTime.makeUnsafe(fromMs), zone));
    const ms = next === null ? null : DateTime.toEpochMillis(next);
    return ms !== null && Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function isoAt(atMs: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(atMs));
}

function slot(atMs: number, basis: BotTriggerPreviewSlotBasis): BotTriggerPreviewSlot {
  return { atMs, iso: isoAt(atMs), basis };
}

/** Later slots assume each run finishes before the next is due. */
function followingSlots(
  schedule: TimedSchedule,
  firstMs: number,
  count: number,
  zone: DateTime.TimeZone,
  basis: BotTriggerPreviewSlotBasis,
): BotTriggerPreviewSlot[] {
  const result: BotTriggerPreviewSlot[] = [];
  let cursor = firstMs;
  while (result.length < count) {
    const next = nextAfter(schedule, cursor, zone);
    if (next === null) break;
    result.push(slot(next, schedule.type === "interval" ? "estimate" : basis));
    cursor = next;
  }
  return result;
}

function webhookSigned(
  schedule: Extract<BotTriggerPreviewSchedule, { type: "webhook" }>,
  saved: BotTriggerPreviewSavedTask | null | undefined,
): boolean {
  if (schedule.signature !== undefined) return schedule.signature !== null;
  if (saved?.schedule.type === "webhook") return saved.schedule.signature != null;
  return false;
}

export function computeBotTriggerPreview(input: BotTriggerPreviewInput): BotTriggerPreview {
  const { schedule, saved, nowMs } = input;
  const count = Math.max(0, input.count ?? 3);
  const cloudMode = input.bot.cloudMode;
  const isCloud = cloudMode !== undefined;
  // Event triggers always fire on the host that observes the event, even while paused.
  const dispatch: BotTriggerPreviewDispatch =
    schedule?.type === "event"
      ? "this_host"
      : cloudMode === "any"
        ? "cloud_any"
        : cloudMode === "pinned"
          ? "cloud_pinned"
          : "this_host";
  const base = {
    dispatch,
    timeZone: null,
    dueAtMs: null,
    slots: [],
    skipped: [],
    policyBlock: null,
    webhook: null,
    event: null,
    notes: [],
  } satisfies Omit<BotTriggerPreview, "state">;

  if (schedule === null) return { ...base, state: "invalid" };

  const policyBlock =
    (saved?.schedule.type === schedule.type ? saved.blockedByPolicy : undefined) ??
    (schedule.type === "webhook" ? input.webhookPolicyBlock : undefined);
  if (policyBlock !== undefined) return { ...base, state: "blocked", policyBlock };
  if (!input.bot.enabled) return { ...base, state: "paused_bot" };
  if (!input.enabled) return { ...base, state: "paused_trigger" };

  if (schedule.type === "webhook") {
    return {
      ...base,
      state: "on_request",
      webhook: {
        ingress: isCloud ? "cloud_gateway" : "host_relay",
        urlReady: saved?.webhook === undefined ? null : saved.webhook.url !== null,
        signed: webhookSigned(schedule, saved),
      },
    };
  }

  if (schedule.type === "event") {
    const notes: BotTriggerPreviewNote[] = [];
    if (saved?.lastRunStatus === "running") notes.push("event_skipped_while_running");
    notes.push("event_guard_state_unknown");
    const isGit = schedule.event === "git.remote_ref.updated";
    return {
      ...base,
      state: "on_event",
      event: {
        event: schedule.event,
        scope: isGit ? "project" : "host",
        ref: isGit ? (schedule.ref ?? "HEAD") : null,
        delaySeconds: schedule.delaySeconds ?? 0,
        cooldownSeconds: schedule.cooldownSeconds ?? DEFAULT_EVENT_COOLDOWN_SECONDS,
      },
      notes,
    };
  }

  const zone = resolveZone(input.hostTimeZone);
  const notes: BotTriggerPreviewNote[] = [];
  if (schedule.type === "interval") notes.push("interval_from_completion");
  if (schedule.type === "fixed_time" && !isCloud) notes.push("fixed_time_grace");
  if (isCloud) notes.push("cloud_timing");
  if (cloudMode === "any") notes.push("cloud_any_winner_unknown");
  if (schedule.type === "fixed_time" && zone.source === "device") notes.push("zone_from_device");
  const timed = {
    ...base,
    notes,
    timeZone: schedule.type === "fixed_time" ? { id: zone.id, source: zone.source } : null,
  };
  const exact: BotTriggerPreviewSlotBasis = isCloud ? "estimate" : "computed";
  const list = (firstMs: number, firstBasis: BotTriggerPreviewSlotBasis, take = count) =>
    take <= 0
      ? []
      : [
          slot(firstMs, firstBasis),
          ...followingSlots(schedule, firstMs, take - 1, zone.zone, exact),
        ];

  // An upsert keeps the stored next run only when both the schedule and `enabled` are unchanged.
  const keepsSaved =
    saved !== null &&
    saved !== undefined &&
    saved.enabled === input.enabled &&
    isSameSchedule(saved.schedule, schedule);

  if (!keepsSaved) {
    const first = nextAfter(schedule, nowMs, zone.zone);
    if (first === null)
      return { ...timed, state: schedule.type === "once" ? "elapsed" : "invalid" };
    return { ...timed, state: "scheduled", slots: list(first, exact) };
  }

  if (saved.lastRunStatus === "running") {
    // The service recomputes from the later of the run's start and its finish.
    const startedMs = parseIsoMs(saved.lastRunAt);
    const first =
      schedule.type === "once"
        ? startedMs === null
          ? null
          : nextAfter(schedule, startedMs, zone.zone)
        : nextAfter(schedule, Math.max(nowMs, startedMs ?? nowMs), zone.zone);
    return {
      ...timed,
      state: "running",
      slots: first === null ? [] : list(first, "estimate"),
    };
  }

  const savedNextMs = parseIsoMs(saved.nextRunAt);
  if (savedNextMs === null) {
    if (schedule.type !== "once") return { ...timed, state: "unscheduled" };
    const ranMs = parseIsoMs(saved.lastRunAt);
    const runAtMs = parseIsoMs(schedule.runAt);
    return {
      ...timed,
      state: ranMs !== null && runAtMs !== null && ranMs >= runAtMs ? "consumed" : "elapsed",
    };
  }

  if (savedNextMs > nowMs) {
    return { ...timed, state: "scheduled", slots: list(savedNextMs, "saved") };
  }

  // Overdue. Cloud applies its own catch-up; the host runs one overdue slot, except a
  // fixed-time slot past its grace, which is skipped for a later slot still on time.
  const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), zone.zone);
  if (!isCloud && schedule.type === "fixed_time") {
    if (isMissedFixedTimeRun(schedule, DateTime.makeUnsafe(savedNextMs), now)) {
      const current = currentFixedTimeSlot(schedule, now);
      const skipped = [
        { atMs: savedNextMs, iso: isoAt(savedNextMs), reason: "missed_grace" },
      ] as const;
      if (current === null) {
        const first = nextAfter(schedule, nowMs, zone.zone);
        return {
          ...timed,
          state: first === null ? "unscheduled" : "scheduled",
          skipped,
          slots: first === null ? [] : list(first, "computed"),
        };
      }
      const currentMs = DateTime.toEpochMillis(current);
      return {
        ...timed,
        state: "due",
        dueAtMs: currentMs,
        skipped,
        slots: followingSlots(schedule, currentMs, count, zone.zone, "estimate"),
      };
    }
  }
  const after = schedule.type === "once" ? null : nextAfter(schedule, nowMs, zone.zone);
  return {
    ...timed,
    state: "due",
    dueAtMs: savedNextMs,
    slots: after === null ? [] : list(after, "estimate"),
  };
}

/** Preview for an editor draft, using the same schedule the editor would save. */
export function computeBotTriggerDraftPreview(
  draft: BotTriggerDraft,
  options: Omit<BotTriggerPreviewInput, "schedule" | "enabled" | "saved"> & {
    readonly liveTask?: ScheduledTask | null | undefined;
  },
): BotTriggerPreview {
  const { liveTask, ...rest } = options;
  return computeBotTriggerPreview({
    ...rest,
    schedule: botTriggerScheduleFromDraft(draft, { liveTask }),
    enabled: draft.enabled,
    saved: draft.persisted ? (liveTask ?? null) : null,
  });
}
