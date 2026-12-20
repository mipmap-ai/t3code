import {
  botMutationView,
  planBotMutation,
  type BotMutationCredentials,
  type BotMutationDestination,
  type BotMutationHold,
  type BotMutationPlan,
  type BotMutationProgress,
  type BotTriggerChange,
} from "@t3tools/client-runtime/bot-mutations";
import {
  botTriggerScheduleFromDraft,
  taskToBotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import {
  BOT_MUTATION_VERSION,
  type BotTriggerDefinition,
  type EnvironmentId,
  type ScheduledTask,
  type ScheduledTaskId,
  type ScheduledTaskListResult,
  type UltraBot,
} from "@t3tools/contracts";

import { supportsBotMutations } from "./bots/botMutations.logic";

/**
 * How an exact-host editor writes trigger changes. Only a host that predates revision-checked
 * writes gets the legacy upsert/delete; a current host without the grant waits rather than
 * falling back to an unchecked overwrite.
 */
export type TriggerWritePath = "guarded" | "legacy" | "waiting" | "denied";

export function triggerWritePath(input: {
  readonly catalog: ScheduledTaskListResult | null | undefined;
  readonly canMutate: boolean;
}): TriggerWritePath {
  if (input.catalog === null || input.catalog === undefined) return "waiting";
  if (!supportsBotMutations(input.catalog)) return "legacy";
  return input.canMutate ? "guarded" : "denied";
}

/** The same gate for a trigger row, read from the host's live destination. */
export function triggerRowWritePath(
  destination: BotMutationDestination | undefined,
): TriggerWritePath {
  if (destination === undefined || !destination.connected) return "waiting";
  if (destination.legacy === true) return "legacy";
  if ((destination.mutationVersion ?? 0) < BOT_MUTATION_VERSION) return "waiting";
  return destination.canMutate ? "guarded" : "denied";
}

/**
 * The stored trigger with only `enabled` flipped, for a revision-checked pause or resume. Untouched
 * webhook settings, including its signing secret, are kept by omission. Null when the stored
 * schedule does not round-trip exactly.
 */
export function botTriggerToggleDefinition(task: ScheduledTask): BotTriggerDefinition | null {
  const schedule = botTriggerScheduleFromDraft(
    { ...taskToBotTriggerDraft(task), enabled: !task.enabled },
    { liveTask: task },
  );
  if (schedule === null || task.title.trim() === "") return null;
  if (schedule.type !== "webhook" && canonicalJson(schedule) !== canonicalJson(task.schedule))
    return null;
  return { title: task.title, prompt: task.prompt, enabled: !task.enabled, schedule };
}

const canonicalJson = (value: unknown) =>
  JSON.stringify(value, (_key, inner: unknown) =>
    inner !== null && typeof inner === "object" && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([left], [right]) => (left < right ? -1 : 1)))
      : inner,
  );

export type TriggerRowAction =
  /** A host that predates reviewed changes, or a pause whose schedule can't be resent as is. */
  | { readonly kind: "legacy" }
  | { readonly kind: "refused"; readonly reason: "waiting" | "denied" | "stale" | "invalid" }
  | {
      readonly kind: "planned";
      readonly plan: BotMutationPlan;
      readonly credentials: BotMutationCredentials;
    };

/**
 * Plans a trigger row's Pause/Resume or Delete as one revision-checked step on its exact host. A
 * current host never falls back to the unchecked commands for a missing grant, catalog or
 * revision; only flipping the enable flag of a schedule that does not round-trip does.
 */
export function planTriggerRowAction(input: {
  readonly planId: string;
  readonly destination: BotMutationDestination | undefined;
  readonly bot: Pick<UltraBot, "id" | "cloudMode">;
  readonly task: ScheduledTask;
  readonly action: "toggle" | "delete";
  readonly newOperationId: () => string;
}): TriggerRowAction {
  const { destination, task } = input;
  const path = triggerRowWritePath(destination);
  if (path === "legacy") return { kind: "legacy" };
  if (path !== "guarded" || destination === undefined)
    return { kind: "refused", reason: path === "denied" ? "denied" : "waiting" };
  if (task.revision === undefined) return { kind: "refused", reason: "stale" };
  const change = { triggerId: task.id, title: task.title };
  let saves: EditorTriggerSave[] = [];
  if (input.action === "toggle") {
    const trigger = botTriggerToggleDefinition(task);
    if (trigger === null) return { kind: "legacy" };
    saves = [{ ...change, persisted: true, trigger }];
  }
  const planned = planEditorTriggers({
    planId: input.planId,
    environmentId: destination.environmentId,
    bot: input.bot,
    expectedBotRevision: undefined,
    revisions: openedTriggerRevisions([task]),
    saves,
    removals: input.action === "delete" ? [change] : [],
    newOperationId: input.newOperationId,
  });
  switch (planned.kind) {
    case "planned":
      return planned;
    case "stale":
      return { kind: "refused", reason: "stale" };
    case "empty":
    case "invalid":
      return { kind: "refused", reason: "invalid" };
  }
}

/** The Bot revision a catalog reports, read when an editor opens. */
export function catalogBotRevision(
  catalog: ScheduledTaskListResult | null | undefined,
  botId: string,
): number | undefined {
  return catalog?.botIdentities?.find((identity) => identity.botId === botId)?.revision;
}

/** Revisions of the triggers an editor opened with, keyed by trigger id. */
export function openedTriggerRevisions(
  tasks: readonly { readonly id: ScheduledTaskId; readonly revision?: number }[],
): ReadonlyMap<ScheduledTaskId, number> {
  return new Map(
    tasks.flatMap((task) =>
      task.revision === undefined ? [] : [[task.id, task.revision] as const],
    ),
  );
}

export interface EditorTriggerSave {
  readonly triggerId: ScheduledTaskId;
  readonly title: string;
  /** The trigger already exists on the host. */
  readonly persisted: boolean;
  readonly trigger: BotTriggerDefinition;
}

export interface EditorTriggerRemoval {
  readonly triggerId: ScheduledTaskId;
  readonly title: string;
}

export type EditorTriggerPlan =
  | { readonly kind: "empty" }
  | {
      readonly kind: "planned";
      readonly plan: BotMutationPlan;
      readonly credentials: BotMutationCredentials;
    }
  /** An existing trigger whose opened revision is unknown; reopening shows the latest. */
  | { readonly kind: "stale"; readonly triggerId: ScheduledTaskId; readonly title: string }
  | { readonly kind: "invalid" };

/**
 * Plans only the listed changes for one exact installation. Each existing trigger names the
 * revision this editor opened or last wrote, never the live one, so a concurrent edit or a
 * deletion elsewhere conflicts instead of being overwritten or recreated.
 */
export function planEditorTriggers(input: {
  readonly planId: string;
  readonly environmentId: EnvironmentId;
  readonly bot: Pick<UltraBot, "id" | "cloudMode">;
  /** Omitted when this editor changed the Bot itself and cannot know its new revision. */
  readonly expectedBotRevision: number | undefined;
  readonly revisions: ReadonlyMap<ScheduledTaskId, number>;
  readonly saves: readonly EditorTriggerSave[];
  readonly removals: readonly EditorTriggerRemoval[];
  readonly newOperationId: () => string;
}): EditorTriggerPlan {
  const changes: BotTriggerChange[] = [];
  const created: ScheduledTaskId[] = [];
  for (const save of input.saves) {
    const revision = input.revisions.get(save.triggerId);
    if (revision !== undefined)
      changes.push({
        type: "update",
        triggerId: save.triggerId,
        expectedRevision: revision,
        trigger: save.trigger,
      });
    else if (!save.persisted) {
      created.push(save.triggerId);
      // A cloud-any create needs a mirror key; this exact-host editor mirrors nothing else.
      changes.push({ type: "create", trigger: save.trigger, match: save.triggerId });
    } else return { kind: "stale", triggerId: save.triggerId, title: save.title };
  }
  for (const removal of input.removals) {
    const revision = input.revisions.get(removal.triggerId);
    if (revision === undefined)
      return { kind: "stale", triggerId: removal.triggerId, title: removal.title };
    changes.push({ type: "delete", triggerId: removal.triggerId, expectedRevision: revision });
  }
  if (changes.length === 0) return { kind: "empty" };
  const pendingIds = [...created];
  const planned = planBotMutation(
    {
      planId: input.planId,
      logicalBotId: input.bot.id,
      hosts: [
        {
          kind: "triggers",
          environmentId: input.environmentId,
          botId: input.bot.id,
          ...(input.bot.cloudMode !== undefined ? { cloudMode: input.bot.cloudMode } : {}),
          ...(input.expectedBotRevision !== undefined
            ? { expectedBotRevision: input.expectedBotRevision }
            : {}),
          changes,
        },
      ],
    },
    {
      newOperationId: input.newOperationId,
      newTriggerId: () => {
        const next = pendingIds.shift();
        if (next === undefined) throw new Error("Unplanned trigger id");
        return next;
      },
    },
  );
  if (!planned.ok) return { kind: "invalid" };
  // Every create must keep the draft's own id so a retry and the editor name the same trigger.
  const plannedCreates = planned.plan.hosts.flatMap((host) =>
    host.steps.flatMap(({ step }) =>
      step.type === "upsertTrigger" && step.expectedTriggerRevision === null
        ? [step.triggerId]
        : [],
    ),
  );
  if (plannedCreates.join("\n") !== created.join("\n")) return { kind: "invalid" };
  return { kind: "planned", plan: planned.plan, credentials: planned.credentials };
}

export type EditorTriggerFailureKind =
  | "trigger_changed"
  | "trigger_missing"
  | "bot_changed"
  | "bot_missing"
  | "refused"
  /** Sent without an answer, or held by a gate; saving again resolves it with the same step. */
  | "unconfirmed";

export type EditorTriggerOutcome =
  | {
      readonly kind: "saved";
      readonly triggerId: ScheduledTaskId;
      readonly revision: number | undefined;
      /** The Bot's revision after a step that was pinned to one. */
      readonly botRevision: number | undefined;
    }
  | {
      readonly kind: "removed";
      readonly triggerId: ScheduledTaskId;
      readonly botRevision: number | undefined;
    }
  | {
      readonly kind: "failed";
      readonly triggerId: ScheduledTaskId;
      readonly action: "upsert" | "delete";
      readonly failure: EditorTriggerFailureKind;
      /** The host's own words for a refusal; empty otherwise. */
      readonly message: string;
      readonly hold: BotMutationHold | null;
    };

/** One outcome per trigger step of an editor plan, in plan order. */
export function editorTriggerOutcomes(
  progress: BotMutationProgress,
  destinations: readonly BotMutationDestination[],
  credentials?: BotMutationCredentials,
): EditorTriggerOutcome[] {
  const view = botMutationView(progress, destinations, credentials);
  const pinned = new Set(
    progress.plan.hosts.flatMap((host) =>
      host.steps.flatMap(({ operationId, step }) =>
        (step.type === "upsertTrigger" || step.type === "deleteTrigger") &&
        step.expectedBotRevision !== undefined
          ? [operationId]
          : [],
      ),
    ),
  );
  return view.hosts.flatMap((host) =>
    host.steps.flatMap((step): EditorTriggerOutcome[] => {
      if (step.triggerId === undefined) return [];
      const { triggerId, state } = step;
      const action = step.type === "deleteTrigger" ? "delete" : "upsert";
      const failed = (
        failure: EditorTriggerFailureKind,
        message = "",
        hold: BotMutationHold | null = null,
      ): EditorTriggerOutcome => ({ kind: "failed", triggerId, action, failure, message, hold });
      switch (state.kind) {
        case "applied": {
          const botRevision = pinned.has(step.operationId) ? state.result.botRevision : undefined;
          return [
            action === "delete"
              ? { kind: "removed", triggerId, botRevision }
              : { kind: "saved", triggerId, revision: state.result.triggerRevision, botRevision },
          ];
        }
        case "conflict":
          return [failed(state.result.target === "bot" ? "bot_changed" : "trigger_changed")];
        case "rejected":
          if (
            action === "delete" &&
            state.result.reason === "not_found" &&
            state.result.target === "trigger"
          )
            return [{ kind: "removed", triggerId, botRevision: undefined }];
          if (state.result.reason === "not_found")
            return [failed(state.result.target === "bot" ? "bot_missing" : "trigger_missing")];
          if (state.result.reason === "foreign") return [failed("trigger_missing")];
          return [failed("refused", state.result.message)];
        case "blocked":
          return [failed("bot_missing")];
        case "pending":
        case "uncertain":
          return [failed("unconfirmed", "", state.hold)];
      }
    }),
  );
}

export interface EditorTriggerFailure {
  readonly triggerId: ScheduledTaskId;
  readonly title: string;
  readonly action: "upsert" | "delete";
  readonly failure: EditorTriggerFailureKind;
  readonly message: string;
}

/**
 * Folds a run's outcomes into the editor. An applied save keeps the trigger's new revision so a
 * later edit in the same session targets what this editor wrote; the draft only counts as saved
 * when it is still the one that was sent. A create that applied after its draft was removed is
 * queued for removal. Nothing applied is planned again.
 */
export function settleEditorTriggers<
  Draft extends { readonly id: ScheduledTaskId; readonly persisted: boolean },
>(input: {
  readonly triggers: readonly Draft[];
  readonly removed: readonly { readonly id: ScheduledTaskId; readonly title: string }[];
  readonly revisions: ReadonlyMap<ScheduledTaskId, number>;
  readonly botRevision: number | undefined;
  /** The draft each save step was planned from, and each step's title. */
  readonly sent: ReadonlyMap<ScheduledTaskId, { readonly draft?: Draft; readonly title: string }>;
  readonly outcomes: readonly EditorTriggerOutcome[];
  /** The sent draft as saved: clean, persisted, with its saved baselines. */
  readonly reconcile: (draft: Draft) => Draft;
}) {
  let triggers = [...input.triggers];
  let removed = [...input.removed];
  const revisions = new Map(input.revisions);
  let botRevision = input.botRevision;
  const failures: EditorTriggerFailure[] = [];
  for (const outcome of input.outcomes) {
    const sent = input.sent.get(outcome.triggerId);
    const title = sent?.title ?? "";
    if (outcome.kind === "failed") {
      failures.push({
        triggerId: outcome.triggerId,
        title,
        action: outcome.action,
        failure: outcome.failure,
        message: outcome.message,
      });
      continue;
    }
    if (outcome.botRevision !== undefined) botRevision = outcome.botRevision;
    if (outcome.kind === "removed") {
      revisions.delete(outcome.triggerId);
      removed = removed.filter((entry) => entry.id !== outcome.triggerId);
      continue;
    }
    if (outcome.revision !== undefined) revisions.set(outcome.triggerId, outcome.revision);
    else revisions.delete(outcome.triggerId);
    const current = triggers.find((draft) => draft.id === outcome.triggerId);
    if (current === undefined) {
      if (!removed.some((entry) => entry.id === outcome.triggerId))
        removed = [...removed, { id: outcome.triggerId, title }];
      continue;
    }
    triggers = triggers.map((draft) =>
      draft.id !== outcome.triggerId
        ? draft
        : sent?.draft !== undefined && draft === sent.draft
          ? input.reconcile(draft)
          : { ...draft, persisted: true },
    );
  }
  return { triggers, removed, revisions, botRevision, failures };
}
