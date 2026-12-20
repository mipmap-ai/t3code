import {
  botMutationView,
  decodeBotMutationProgress,
  encodeBotMutationProgress,
  type BotMutationDestination,
  type BotMutationHold,
  type BotMutationHostPlan,
  type BotMutationPlannedStep,
  type BotMutationPlanIssue,
  type BotMutationProgress,
  type BotMutationRequest,
  type BotMutationStepState,
  type BotMutationStepView,
  type BotMutationView,
  type BotTriggerChange,
} from "@t3tools/client-runtime/bot-mutations";
import type { BotTriggerPreview } from "@t3tools/client-runtime/bot-trigger-preview";
import {
  botTriggerScheduleFromDraft,
  formatBotTriggerForecastSlot,
  reconcileSavedBotTriggerDraft,
  resolveBotTriggerTitle,
  validateBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  BOT_MUTATION_VERSION,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type BotTriggerDefinition,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type RuntimeMode,
  type ScheduledTaskId,
  type ScheduledTaskListResult,
  type ScheduledTaskUpsertSchedule,
  type UltraBot,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mFallback, msg, part, plural } from "gt-i18n";

import type { MessageResolver } from "../../../i18n/messages.ts";
import {
  botTriggerDraftSignature,
  normalizeFriendlyBotTrigger,
  type RemovedBotTrigger,
} from "../botFormHelpers.ts";

// ── Recovery file ───────────────────────────────────────────────────────────

/** One cache file for every unfinished reviewed change, written atomically like the thread outbox. */
export const BOT_CHANGES_FILE = "bot-changes.json";

export interface BotChange {
  readonly planId: string;
  /** The Bot's name at review, for lists. Never a credential. */
  readonly label: string;
  readonly createdAt: number;
  readonly progress: BotMutationProgress;
}

const StoredChange = Schema.Struct({
  planId: Schema.String,
  label: Schema.String,
  createdAt: Schema.Number,
  progress: Schema.String,
});
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), changes: Schema.Array(Schema.Unknown) }),
  ),
);
const decodeStoredChange = Schema.decodeUnknownOption(StoredChange);

export function encodeBotChangesFile(changes: Iterable<BotChange>): string {
  return JSON.stringify({
    version: 1,
    changes: [...changes].map((change) => ({
      planId: change.planId,
      label: change.label,
      createdAt: change.createdAt,
      progress: encodeBotMutationProgress(change.progress),
    })),
  });
}

/** Every change that decodes with the shared codec. One unreadable change drops only itself. */
export function decodeBotChangesFile(text: string | undefined): readonly BotChange[] {
  if (text === undefined || text === "") return [];
  const file = decodeFile(text);
  if (Option.isNone(file)) return [];
  const changes: BotChange[] = [];
  const seen = new Set<string>();
  for (const raw of file.value.changes) {
    const stored = decodeStoredChange(raw);
    if (Option.isNone(stored)) continue;
    const progress = decodeBotMutationProgress(stored.value.progress);
    if (progress === null || progress.plan.planId !== stored.value.planId) continue;
    if (seen.has(stored.value.planId)) continue;
    seen.add(stored.value.planId);
    changes.push({
      planId: stored.value.planId,
      label: stored.value.label,
      createdAt: stored.value.createdAt,
      progress,
    });
  }
  return changes;
}

/** A change is listed when any of its hosts is in the current Settings scope. */
export function botChangeInScope(
  change: Pick<BotChange, "progress">,
  scope: ReadonlySet<EnvironmentId>,
): boolean {
  return change.progress.plan.hosts.some((host) => scope.has(host.environmentId));
}

/** Nothing left that a run could still send; refused steps are final for their plan. */
export function botChangeSettled(view: BotMutationView): boolean {
  return !view.retryable && !view.waiting;
}

// ── Feature detection ───────────────────────────────────────────────────────

export function botMutationsSupported(catalog: ScheduledTaskListResult | null | undefined) {
  return (catalog?.botFeatures?.mutationVersion ?? 0) >= BOT_MUTATION_VERSION;
}

// ── Presentation ────────────────────────────────────────────────────────────

export type BotChangeTone = "done" | "waiting" | "danger" | "muted";

export interface BotChangeStepRow {
  readonly key: string;
  readonly title: string;
  readonly state: BotMutationStepState;
  readonly text: string;
  readonly tone: BotChangeTone;
}

export function botChangeStepTitle(
  planned: BotMutationPlannedStep,
  liveTriggerTitle: string | undefined,
  resolve: MessageResolver = mFallback,
): string {
  const { step } = planned;
  switch (step.type) {
    case "createBot":
      return resolve(msg`Create “${{ name: step.bot.name }}”`);
    case "deleteBot":
      return resolve(msg("Remove the Bot and its triggers"));
    case "upsertTrigger":
      return step.expectedTriggerRevision === null
        ? resolve(msg`Add trigger “${{ title: step.trigger.title }}”`)
        : resolve(msg`Update trigger “${{ title: step.trigger.title }}”`);
    case "deleteTrigger":
      return liveTriggerTitle === undefined
        ? resolve(msg("Remove a trigger"))
        : resolve(msg`Remove trigger “${{ title: liveTriggerTitle }}”`);
  }
}

export function botChangeStateText(
  state: BotMutationStepState,
  resolve: MessageResolver = mFallback,
): { readonly text: string; readonly tone: BotChangeTone } {
  switch (state.kind) {
    case "applied":
      return {
        text:
          state.cloud === "unverified"
            ? resolve(msg("Saved here · cloud sync not confirmed yet"))
            : resolve(msg({ context: "a saved Bot change" })`Saved`),
        tone: "done",
      };
    case "blocked":
      return {
        text: resolve(msg("Not sent because the Bot was not created")),
        tone: "danger",
      };
    case "conflict":
      return {
        text:
          state.result.target === "bot"
            ? resolve(msg("The Bot changed on this environment after review. Nothing was written."))
            : state.result.expectedRevision === null
              ? resolve(msg("A trigger with this ID already exists. Nothing was written."))
              : resolve(
                  msg(
                    "This trigger changed on this environment after review. Nothing was written.",
                  ),
                ),
        tone: "danger",
      };
    case "rejected":
      return { text: botRejectionText(state.result, resolve), tone: "danger" };
    case "pending":
    case "uncertain":
      return holdText(state.kind, state.hold, resolve);
  }
}

function botRejectionText(
  result: Extract<BotMutationStepState, { kind: "rejected" }>["result"],
  resolve: MessageResolver,
): string {
  switch (result.reason) {
    case "refused":
      return result.message.trim() === ""
        ? resolve(msg("This environment refused the change."))
        : result.message;
    case "not_found":
      return result.target === "trigger"
        ? resolve(msg("This trigger no longer exists here."))
        : resolve(msg("This Bot no longer exists here."));
    case "foreign":
      return resolve(msg("This trigger belongs to something else on this environment."));
    case "already_exists":
      return resolve(msg("A Bot with this ID already exists on this environment."));
    case "operation_reused":
      return resolve(msg("This environment already applied a different change with this ID."));
    case "unsupported_version":
      return resolve(msg("Update this environment to save from here."));
  }
}

function holdText(
  kind: "pending" | "uncertain",
  hold: BotMutationHold | null,
  resolve: MessageResolver,
): { readonly text: string; readonly tone: BotChangeTone } {
  switch (hold) {
    case null:
      return kind === "uncertain"
        ? { text: resolve(msg("Sent · outcome unknown. Retry to check.")), tone: "waiting" }
        : { text: resolve(msg("Not sent yet")), tone: "muted" };
    case "unavailable":
      return { text: resolve(msg("Outside the selected environments")), tone: "muted" };
    case "offline":
      return { text: resolve(msg("Offline · waiting to reconnect")), tone: "waiting" };
    case "denied":
      return { text: resolve(msg("You can’t change Bots on this environment")), tone: "danger" };
    case "unsupported":
      return { text: resolve(msg("Update this environment to save from here.")), tone: "danger" };
    case "parent":
      return { text: resolve(msg("Waits for the Bot to be created")), tone: "muted" };
    case "needs_credential":
      return { text: resolve(msg("Needs its signing secret entered again")), tone: "danger" };
    case "mirror_mismatch":
      return { text: resolve(msg("Signing secrets differ between environments")), tone: "danger" };
  }
}

/** Plan and view steps in the same order, ready to list. */
export function botChangeStepRows(
  host: BotMutationHostPlan,
  viewSteps: readonly BotMutationStepView[],
  liveTriggerTitles: ReadonlyMap<string, string>,
  resolve: MessageResolver = mFallback,
): readonly BotChangeStepRow[] {
  return host.steps.flatMap((planned, index) => {
    const view = viewSteps[index];
    if (view === undefined || view.operationId !== planned.operationId) return [];
    const triggerId = view.triggerId;
    const { text, tone } = botChangeStateText(view.state, resolve);
    return [
      {
        key: planned.operationId,
        title: botChangeStepTitle(
          planned,
          triggerId === undefined ? undefined : liveTriggerTitles.get(triggerId),
          resolve,
        ),
        state: view.state,
        text,
        tone,
      },
    ];
  });
}

/** One line for a change in a list: what is saved, what waits and what needs another look. */
export function botChangeSummary(
  view: BotMutationView,
  resolve: MessageResolver = mFallback,
): string {
  const states = view.hosts.flatMap((host) => host.steps.map((step) => step.state.kind));
  const saved = states.filter((kind) => kind === "applied").length;
  const refused = states.filter(
    (kind) => kind === "conflict" || kind === "rejected" || kind === "blocked",
  ).length;
  const open = states.length - saved - refused;
  const parts = [resolve(msg`${{ saved }} of ${{ total: states.length }} saved`)];
  if (refused > 0)
    parts.push(
      resolve(
        msg`${plural(
          { count: refused },
          {
            one: part`${{ count: refused }} needs review`,
            other: part`${{ count: refused }} need review`,
          },
        )}`,
      ),
    );
  if (open > 0) parts.push(resolve(msg`${{ count: open }} waiting`));
  return parts.join(" · ");
}

/** Applies the destinations a client knows now; hosts it cannot see are held, never sent. */
export function viewBotChange(
  change: Pick<BotChange, "progress">,
  destinations: readonly BotMutationDestination[],
): BotMutationView {
  return botMutationView(change.progress, destinations);
}

// ── New Bot ─────────────────────────────────────────────────────────────────

export type NewBotCloudMode = "local" | "pinned" | "any";

/** One destination's own settings. Nothing here is copied to another host. */
export interface NewBotHostDraft {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly modelSelection: ModelSelection | null;
  readonly runtimeMode: RuntimeMode;
  readonly cloudMode: NewBotCloudMode;
}

export interface NewBotDraft {
  readonly key: string;
  /** Planned once, so every destination and every retry names the same logical Bot. */
  readonly logicalBotId: string;
  readonly name: string;
  readonly instructions: string;
  readonly enabled: boolean;
  readonly hosts: readonly NewBotHostDraft[];
  readonly triggers: readonly BotTriggerDraft[];
  /** Destinations an earlier submission already created this Bot on; never planned again. */
  readonly created: readonly EnvironmentId[];
}

/** What a destination allows, read from its live config and catalog. */
export interface NewBotHostContext {
  readonly timeZone: string | undefined;
  readonly offersOnce: boolean;
  readonly webhookDenial: string | undefined;
  readonly cloud: boolean;
  readonly projectIds: ReadonlySet<string>;
  readonly runtimeMode: (requested: RuntimeMode) => RuntimeMode;
}

export type NewBotIssue =
  | { readonly kind: "name" | "instructions" | "hosts" }
  | {
      readonly kind: "project" | "model" | "cloud" | "unavailable";
      readonly environmentId: EnvironmentId;
    }
  | {
      readonly kind: "trigger";
      readonly environmentId: EnvironmentId;
      readonly triggerId: ScheduledTaskId;
      readonly message: string;
    }
  | { readonly kind: "plan"; readonly issue: BotMutationPlanIssue };

/** Destinations this submission plans: chosen, and not already created by an earlier one. */
export function pendingNewBotHosts(draft: NewBotDraft): readonly NewBotHostDraft[] {
  const created = new Set(draft.created);
  return draft.hosts.filter((host) => !created.has(host.environmentId));
}

/** One title per trigger, the same on every destination so cloud mirrors match exactly. */
export function newBotTriggerTitles(
  draft: Pick<NewBotDraft, "triggers">,
  options: {
    readonly nowMs: number;
    readonly timeZone: string | undefined;
    readonly locale: string;
    readonly resolve: MessageResolver;
  },
): ReadonlyMap<ScheduledTaskId, string> {
  const normalized = draft.triggers.map(normalizeFriendlyBotTrigger);
  return new Map(
    normalized.map((trigger) => [trigger.id, resolveBotTriggerTitle(trigger, normalized, options)]),
  );
}

/** The zone every chosen destination shares, or undefined when they differ or one is unknown. */
export function sharedTimeZone(zones: readonly (string | undefined)[]): string | undefined {
  const [first] = zones;
  return first !== undefined && zones.every((zone) => zone === first) ? first : undefined;
}

export function newBotIssues(
  draft: NewBotDraft,
  contexts: ReadonlyMap<EnvironmentId, NewBotHostContext>,
  options: { readonly nowMs: number; readonly resolve: MessageResolver },
): readonly NewBotIssue[] {
  const issues: NewBotIssue[] = [];
  if (draft.name.trim() === "") issues.push({ kind: "name" });
  if (draft.instructions.trim() === "") issues.push({ kind: "instructions" });
  const hosts = pendingNewBotHosts(draft);
  if (hosts.length === 0) issues.push({ kind: "hosts" });
  for (const host of hosts) {
    const context = contexts.get(host.environmentId);
    if (context === undefined) {
      issues.push({ kind: "unavailable", environmentId: host.environmentId });
      continue;
    }
    if (host.projectId === null || !context.projectIds.has(host.projectId))
      issues.push({ kind: "project", environmentId: host.environmentId });
    if (host.modelSelection === null)
      issues.push({ kind: "model", environmentId: host.environmentId });
    if (host.cloudMode !== "local" && !context.cloud)
      issues.push({ kind: "cloud", environmentId: host.environmentId });
    for (const trigger of draft.triggers) {
      const message = validateBotTriggerDraft(normalizeFriendlyBotTrigger(trigger), {
        offersOnce: context.offersOnce,
        webhookDenial: context.webhookDenial,
        nowMs: options.nowMs,
        resolve: options.resolve,
      });
      if (message)
        issues.push({
          kind: "trigger",
          environmentId: host.environmentId,
          triggerId: trigger.id,
          message,
        });
    }
  }
  return issues;
}

export function botTriggerDefinition(
  trigger: BotTriggerDraft,
  title: string,
): BotTriggerDefinition | null {
  const normalized = normalizeFriendlyBotTrigger(trigger);
  const schedule = botTriggerScheduleFromDraft(normalized, { liveTask: null });
  if (schedule === null || title.trim() === "") return null;
  return {
    title: title.trim(),
    prompt: normalized.assignment.trim(),
    enabled: normalized.enabled,
    schedule,
  };
}

function newBotInstallation(
  draft: NewBotDraft,
  host: NewBotHostDraft,
  context: NewBotHostContext,
): UltraBot | null {
  if (host.projectId === null || host.modelSelection === null) return null;
  return {
    id: draft.logicalBotId,
    name: draft.name.trim(),
    description: "",
    instructions: draft.instructions.trim(),
    enabled: draft.enabled,
    projectId: host.projectId,
    modelSelection: host.modelSelection,
    runtimeMode: context.runtimeMode(host.runtimeMode),
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    threadMode: "new_thread",
    scheduling: "disabled",
    limitMinutes: null,
    ...(host.cloudMode === "local" ? {} : { cloudMode: host.cloudMode }),
  };
}

/**
 * The reviewed request: one create per pending destination with its own settings, and every
 * trigger on each. A trigger's draft ID is its cloud-any match key, so mirrors share one ID.
 */
export function newBotRequest(
  draft: NewBotDraft,
  titles: ReadonlyMap<ScheduledTaskId, string>,
  contexts: ReadonlyMap<EnvironmentId, NewBotHostContext>,
): Omit<BotMutationRequest, "planId"> | null {
  const hosts: BotMutationRequest["hosts"][number][] = [];
  for (const host of pendingNewBotHosts(draft)) {
    const context = contexts.get(host.environmentId);
    const bot = context === undefined ? null : newBotInstallation(draft, host, context);
    if (bot === null) return null;
    const triggers: { trigger: BotTriggerDefinition; match: string }[] = [];
    for (const trigger of draft.triggers) {
      const definition = botTriggerDefinition(trigger, titles.get(trigger.id) ?? "");
      if (definition === null) return null;
      triggers.push({ trigger: definition, match: trigger.id });
    }
    hosts.push({ kind: "create", environmentId: host.environmentId, bot, triggers });
  }
  return { logicalBotId: draft.logicalBotId, hosts };
}

/** Destinations whose Bot this change created. */
export function createdHosts(progress: BotMutationProgress): readonly EnvironmentId[] {
  return progress.plan.hosts.flatMap((host) => {
    const first = host.steps[0];
    if (first?.step.type !== "createBot") return [];
    const record = progress.records.get(first.operationId);
    return record?.status === "answered" && record.result.status === "applied"
      ? [host.environmentId]
      : [];
  });
}

/** Destinations whose create was refused, so a corrected draft can plan them again. */
export function refusedCreateHosts(progress: BotMutationProgress): readonly EnvironmentId[] {
  return progress.plan.hosts.flatMap((host) => {
    const first = host.steps[0];
    if (first?.step.type !== "createBot") return [];
    const record = progress.records.get(first.operationId);
    return record?.status === "answered" && record.result.status !== "applied"
      ? [host.environmentId]
      : [];
  });
}

/** A fresh draft for refused destinations when the original draft did not survive a restart. */
export function newBotDraftFromRefused(
  progress: BotMutationProgress,
  key: string,
): NewBotDraft | null {
  const refused = new Set(refusedCreateHosts(progress));
  const hosts: NewBotHostDraft[] = [];
  let shared: UltraBot | undefined;
  for (const host of progress.plan.hosts) {
    const first = host.steps[0];
    if (!refused.has(host.environmentId) || first?.step.type !== "createBot") continue;
    const { bot } = first.step;
    shared ??= bot;
    hosts.push({
      environmentId: host.environmentId,
      projectId: bot.projectId,
      modelSelection: bot.modelSelection,
      runtimeMode: bot.runtimeMode,
      cloudMode: bot.cloudMode ?? "local",
    });
  }
  if (shared === undefined) return null;
  return {
    key,
    logicalBotId: progress.plan.logicalBotId,
    name: shared.name,
    instructions: shared.instructions,
    enabled: shared.enabled,
    hosts,
    triggers: [],
    created: createdHosts(progress),
  };
}

// ── Removal ─────────────────────────────────────────────────────────────────

export interface BotInstallationRef {
  readonly environmentId: EnvironmentId;
  readonly botId: string;
  /** `botIdentities[].revision` as last read; a newer Bot under the same ID then conflicts. */
  readonly revision: number;
}

export function botRemovalRequest(
  logicalBotId: string,
  installations: readonly BotInstallationRef[],
): Omit<BotMutationRequest, "planId"> {
  return {
    logicalBotId,
    hosts: installations.map((installation) => ({
      kind: "remove",
      environmentId: installation.environmentId,
      botId: installation.botId,
      expectedRevision: installation.revision,
    })),
  };
}

/** The installation's revision on its host, or null when that host predates revisions. */
export function botInstallationRevision(
  catalog: ScheduledTaskListResult | null | undefined,
  botId: string,
): number | null {
  if (!botMutationsSupported(catalog)) return null;
  return catalog?.botIdentities?.find((identity) => identity.botId === botId)?.revision ?? null;
}

// ── Guarded trigger edits on one host ───────────────────────────────────────

/** What was sent for one trigger, so its answer can be applied to the editor's draft. */
export interface BotTriggerSubmission {
  readonly trigger: BotTriggerDraft;
  readonly signature: string;
  readonly title: string;
  readonly schedule: ScheduledTaskUpsertSchedule;
}

export interface BotPendingTriggerChange {
  readonly planId: string;
  /** Every trigger with an unanswered step, including removals. */
  readonly triggerIds: readonly string[];
  readonly submissions: Readonly<Record<string, BotTriggerSubmission>>;
}

export interface PreparedBotTrigger {
  readonly trigger: BotTriggerDraft;
  readonly title: string;
  readonly schedule: ScheduledTaskUpsertSchedule;
}

/**
 * Changes for one host's triggers by stable ID and the revision the editor opened on. Null when
 * an edited or removed trigger has no known revision, so the caller keeps the older path.
 */
export function guardedTriggerChanges(input: {
  readonly triggers: readonly PreparedBotTrigger[];
  readonly removed: readonly Pick<RemovedBotTrigger, "id">[];
  readonly revisions: Readonly<Record<string, number>>;
}): {
  readonly changes: readonly BotTriggerChange[];
  readonly submissions: Readonly<Record<string, BotTriggerSubmission>>;
  /** IDs to hand the planner for creates, in order, so each keeps its draft ID. */
  readonly createIds: readonly ScheduledTaskId[];
} | null {
  const changes: BotTriggerChange[] = [];
  const submissions: Record<string, BotTriggerSubmission> = {};
  const createIds: ScheduledTaskId[] = [];
  for (const { trigger, title, schedule } of input.triggers) {
    const definition: BotTriggerDefinition = {
      title,
      prompt: trigger.assignment.trim(),
      enabled: trigger.enabled,
      schedule,
    };
    submissions[trigger.id] = {
      trigger,
      signature: botTriggerDraftSignature(trigger),
      title,
      schedule,
    };
    if (trigger.persisted) {
      const expectedRevision = input.revisions[trigger.id];
      if (expectedRevision === undefined) return null;
      changes.push({
        type: "update",
        triggerId: trigger.id,
        expectedRevision,
        trigger: definition,
      });
    } else {
      createIds.push(trigger.id);
      changes.push({ type: "create", trigger: definition, match: trigger.id });
    }
  }
  for (const { id } of input.removed) {
    const expectedRevision = input.revisions[id];
    if (expectedRevision === undefined) return null;
    changes.push({ type: "delete", triggerId: id, expectedRevision });
  }
  return { changes, submissions, createIds };
}

/** Hands out `ids` in order, then falls back; the planner asks once per created trigger. */
export function queuedTriggerIds(
  ids: readonly ScheduledTaskId[],
  fallback: () => ScheduledTaskId,
): () => ScheduledTaskId {
  const queue = [...ids];
  return () => queue.shift() ?? fallback();
}

type GuardedDraft = {
  readonly botTriggers?: ReadonlyArray<BotTriggerDraft> | undefined;
  readonly botTriggerBaselines?: Readonly<Record<string, BotTriggerDraft>> | undefined;
  readonly botTriggerRevisions?: Readonly<Record<string, number>> | undefined;
  readonly removedBotTriggerIds?: ReadonlyArray<RemovedBotTrigger> | undefined;
  readonly botTriggerErrors?: Readonly<Record<string, string>> | undefined;
  readonly botSaveFailure?: string | null | undefined;
  readonly botPendingChange?: BotPendingTriggerChange | null | undefined;
};

/**
 * Applies one host's answers to the editor draft. A saved trigger becomes clean unless it was
 * edited again since it was sent; then it keeps the newer edit and takes the new revision.
 * Refused triggers stay dirty with the host's reason; unanswered ones stay pending on the plan.
 */
export function applyBotTriggerChangeResult<T extends GuardedDraft>(
  draft: T,
  planId: string,
  host: BotMutationHostPlan,
  view: readonly BotMutationStepView[],
  submissions: Readonly<Record<string, BotTriggerSubmission>>,
  resolve: MessageResolver = mFallback,
): { readonly draft: T; readonly refused: number; readonly unresolved: number } {
  const triggers = new Map((draft.botTriggers ?? []).map((trigger) => [trigger.id, trigger]));
  const baselines: Record<string, BotTriggerDraft> = { ...draft.botTriggerBaselines };
  const revisions: Record<string, number> = { ...draft.botTriggerRevisions };
  const errors: Record<string, string> = { ...draft.botTriggerErrors };
  const deleted = new Set<string>();
  const pending: Record<string, BotTriggerSubmission> = {};
  const pendingIds: string[] = [];
  let refused = 0;
  let unresolved = 0;
  host.steps.forEach((planned, index) => {
    const state = view[index]?.state;
    const step = planned.step;
    if (state === undefined || (step.type !== "upsertTrigger" && step.type !== "deleteTrigger"))
      return;
    const id = step.triggerId;
    if (state.kind === "applied") {
      delete errors[id];
      if (step.type === "deleteTrigger") {
        deleted.add(id);
        delete baselines[id];
        delete revisions[id];
        return;
      }
      if (state.result.triggerRevision !== undefined) revisions[id] = state.result.triggerRevision;
      const submission = submissions[id];
      const current = triggers.get(id);
      if (submission === undefined || current === undefined) return;
      const saved = reconcileSavedBotTriggerDraft(
        submission.trigger,
        submission.schedule,
        submission.title,
      );
      baselines[id] = saved;
      triggers.set(
        id,
        botTriggerDraftSignature(current) === submission.signature
          ? saved
          : { ...current, persisted: true, dirty: true },
      );
    } else if (state.kind === "pending" || state.kind === "uncertain") {
      unresolved += 1;
      pendingIds.push(id);
      const submission = submissions[id];
      if (submission !== undefined) pending[id] = submission;
    } else {
      refused += 1;
      errors[id] = botChangeStateText(state, resolve).text;
    }
  });
  const removed = (draft.removedBotTriggerIds ?? []).filter((entry) => !deleted.has(entry.id));
  return {
    draft: {
      ...draft,
      botTriggers: (draft.botTriggers ?? []).map((trigger) => triggers.get(trigger.id) ?? trigger),
      botTriggerBaselines: baselines,
      botTriggerRevisions: revisions,
      removedBotTriggerIds: removed,
      botTriggerErrors: Object.keys(errors).length > 0 ? errors : undefined,
      botPendingChange:
        unresolved > 0 ? { planId, triggerIds: pendingIds, submissions: pending } : null,
      botSaveFailure:
        refused > 0
          ? resolve(
              msg`${plural(
                { count: refused },
                {
                  one: part`${{ count: refused }} trigger change was not saved. Fix it and save again; saved changes are not sent again.`,
                  other: part`${{ count: refused }} trigger changes were not saved. Fix them and save again; saved changes are not sent again.`,
                },
              )}`,
            )
          : unresolved > 0
            ? resolve(
                msg("Some trigger changes are not confirmed yet. Save again to retry only those."),
              )
            : null,
    },
    refused,
    unresolved,
  };
}

/** The first refusal among a plan's steps, in words, or null when nothing was refused. */
export function botChangeRefusal(
  view: BotMutationView,
  resolve: MessageResolver = mFallback,
): string | null {
  for (const host of view.hosts)
    for (const step of host.steps)
      if (
        step.state.kind === "conflict" ||
        step.state.kind === "rejected" ||
        step.state.kind === "blocked"
      )
        return botChangeStateText(step.state, resolve).text;
  return null;
}

/** Trigger IDs a pending plan still owns, so a new plan never sends them a second time. */
export function pendingTriggerIds(
  pending: BotPendingTriggerChange | null | undefined,
): ReadonlySet<string> {
  return new Set(pending?.triggerIds ?? []);
}

// ── Preview copy ────────────────────────────────────────────────────────────

export interface BotTriggerPreviewCopy {
  readonly state: string;
  readonly tone: BotChangeTone;
  readonly slots: readonly string[];
  readonly dispatch: string;
  readonly notes: readonly string[];
}

/** Words for a scheduler preview. Promises nothing the host decides later (winner, arrivals). */
export function botTriggerPreviewCopy(
  preview: BotTriggerPreview,
  options: {
    readonly nowMs: number;
    readonly locale: string;
    readonly hostTimeZone: string | undefined;
    readonly resolve: MessageResolver;
  },
): BotTriggerPreviewCopy {
  const { resolve } = options;
  const zone = preview.timeZone?.id ?? options.hostTimeZone;
  const slots = preview.slots.map((slot) => {
    const { day, time } = formatBotTriggerForecastSlot(new Date(slot.atMs), {
      nowMs: options.nowMs,
      locale: options.locale,
      timeZone: zone,
      resolve,
    });
    return slot.basis === "estimate"
      ? resolve(msg`${{ day }} ${{ time }} (earliest)`)
      : resolve(msg`${{ day }} ${{ time }}`);
  });
  const state = ((): { text: string; tone: BotChangeTone } => {
    switch (preview.state) {
      case "invalid":
        return { text: resolve(msg("Fix this trigger to preview it")), tone: "danger" };
      case "blocked":
        return {
          text: preview.policyBlock ?? resolve(msg("Blocked by this environment’s policy")),
          tone: "danger",
        };
      case "paused_bot":
        return { text: resolve(msg("Bot paused · no automatic runs")), tone: "muted" };
      case "paused_trigger":
        return { text: resolve(msg("Trigger paused · no automatic runs")), tone: "muted" };
      case "scheduled":
        return { text: resolve(msg("Scheduled")), tone: "done" };
      case "due":
        return { text: resolve(msg("Due at the next scheduler check")), tone: "waiting" };
      case "running":
        return {
          text: resolve(msg("Running now · the next time is set when it finishes")),
          tone: "waiting",
        };
      case "consumed":
        return { text: resolve(msg("Already ran")), tone: "muted" };
      case "elapsed":
        return { text: resolve(msg("Its time has passed, so it will not run")), tone: "danger" };
      case "unscheduled":
        return { text: resolve(msg("No next run is stored on this environment")), tone: "muted" };
      case "on_request":
        return { text: resolve(msg("Runs when its webhook is called")), tone: "done" };
      case "on_event":
        return {
          text: resolve(msg("Runs when the event happens on this environment")),
          tone: "done",
        };
    }
  })();
  const dispatch =
    preview.dispatch === "cloud_any"
      ? resolve(msg("Cloud picks one eligible environment; which one is not known ahead."))
      : preview.dispatch === "cloud_pinned"
        ? resolve(msg("Cloud times it and sends it only to this environment."))
        : resolve(msg("This environment’s own timer, while its server is running."));
  const notes = preview.notes.flatMap((note): string[] => {
    switch (note) {
      case "interval_from_completion":
        return [resolve(msg("Later runs count from when the previous run finishes."))];
      case "fixed_time_grace":
        return [resolve(msg("A run more than 10 minutes late is skipped."))];
      case "cloud_timing":
        return [resolve(msg("Cloud decides the timing; later times are estimates."))];
      case "zone_from_device":
        return [
          resolve(
            msg("This environment did not report its time zone, so times use this device’s."),
          ),
        ];
      case "event_skipped_while_running":
        return [resolve(msg("Events that arrive during a run are skipped."))];
      case "event_guard_state_unknown":
        return [
          resolve(
            msg("Cooldown and duplicate checks happen on the environment and are not shown."),
          ),
        ];
      case "cloud_any_winner_unknown":
        return [];
    }
  });
  return { state: state.text, tone: state.tone, slots, dispatch, notes };
}
