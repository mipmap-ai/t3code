import type {
  BotMutationIds,
  BotMutationRequest,
  BotTriggerChange,
} from "@t3tools/client-runtime/bot-mutations";
import {
  BOT_MUTATION_VERSION,
  type EnvironmentId,
  type BotMutationResult,
  type BotMutationStep,
  type ScheduledTask,
  type ScheduledTaskId,
  type ScheduledTaskListResult,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";

/** The host takes revision-checked trigger writes from this client. */
export const canGuardBotTriggerWrites = (
  catalog: ScheduledTaskListResult | null | undefined,
  canMutate: boolean,
) => canMutate && (catalog?.botFeatures?.mutationVersion ?? 0) >= BOT_MUTATION_VERSION;

/** Revisions of the triggers an editor opened with, so a save can refuse a newer host copy. */
export const botTriggerRevisionsOf = (tasks: readonly ScheduledTask[]) =>
  Object.fromEntries(
    tasks.flatMap((task) => (task.revision === undefined ? [] : [[task.id, task.revision]])),
  ) as Readonly<Record<string, number>>;

/**
 * The guarded step for an exact-host trigger save. A new trigger requires its id to be unused; an
 * existing one names the revision the editor opened with. Null when no revision is known, so the
 * caller keeps the unguarded path rather than guessing.
 */
export function guardedTriggerUpsert(
  input: ScheduledTaskUpsertInput,
  revisions: Readonly<Record<string, number>> | undefined,
  liveTask: ScheduledTask | null | undefined,
): BotMutationStep | null {
  if (input.botId === undefined || input.id === undefined) return null;
  const expected = input.requireExisting
    ? (revisions?.[input.id] ?? liveTask?.revision ?? null)
    : null;
  if (input.requireExisting && expected === null) return null;
  return {
    type: "upsertTrigger",
    botId: input.botId,
    triggerId: input.id,
    expectedTriggerRevision: expected,
    trigger: {
      title: input.title,
      prompt: input.prompt,
      enabled: input.enabled,
      schedule: input.schedule,
    },
  };
}

export function guardedTriggerDelete(
  botId: string,
  triggerId: ScheduledTaskId,
  revisions: Readonly<Record<string, number>> | undefined,
  liveTask: ScheduledTask | null | undefined,
): BotMutationStep | null {
  const expected = revisions?.[triggerId] ?? liveTask?.revision;
  if (expected === undefined) return null;
  return { type: "deleteTrigger", botId, triggerId, expectedTriggerRevision: expected };
}

export type GuardedTriggerOutcome =
  | { readonly ok: true; readonly revision: number | null }
  /** Someone changed, removed or already created this trigger; nothing was written. */
  | { readonly ok: false; readonly reason: "changed" | "missing" | "foreign" }
  | { readonly ok: false; readonly reason: "refused"; readonly message: string };

export function guardedTriggerOutcome(result: BotMutationResult): GuardedTriggerOutcome {
  if (result.status === "applied") return { ok: true, revision: result.triggerRevision ?? null };
  if (result.status === "conflict") return { ok: false, reason: "changed" };
  if (result.reason === "not_found") return { ok: false, reason: "missing" };
  if (result.reason === "foreign") return { ok: false, reason: "foreign" };
  return { ok: false, reason: "refused", message: result.message };
}

export const withoutNulls = (revisions: Readonly<Record<string, number | null>>) =>
  Object.fromEntries(
    Object.entries(revisions).filter((entry): entry is [string, number] => entry[1] !== null),
  );

/** Revisions after a save: new ones replace old, a removed trigger forgets its revision. */
export function mergeTriggerRevisions(
  current: Readonly<Record<string, number>> | undefined,
  saved: Readonly<Record<string, number | null>>,
): Readonly<Record<string, number>> {
  const next: Record<string, number> = { ...current };
  for (const [id, revision] of Object.entries(saved)) {
    if (revision === null) delete next[id];
    else next[id] = revision;
  }
  return next;
}

/**
 * The one-step reviewed request for an exact-host trigger write, so it runs through the shared
 * planner, runner and stored codec. The editor's own trigger id is kept: a create names it, and on
 * a cloud-any Bot it is also the mirror key, since this edit mirrors nothing else.
 */
export function exactHostTriggerRequest(input: {
  readonly planId: string;
  readonly environmentId: EnvironmentId;
  readonly step: BotMutationStep;
  readonly cloudAny: boolean;
}): {
  readonly request: BotMutationRequest;
  readonly ids: Omit<BotMutationIds, "newOperationId">;
} | null {
  const { step } = input;
  if (step.type !== "upsertTrigger" && step.type !== "deleteTrigger") return null;
  const change: BotTriggerChange =
    step.type === "deleteTrigger"
      ? {
          type: "delete",
          triggerId: step.triggerId,
          expectedRevision: step.expectedTriggerRevision,
        }
      : step.expectedTriggerRevision === null
        ? { type: "create", trigger: step.trigger, match: step.triggerId }
        : {
            type: "update",
            triggerId: step.triggerId,
            expectedRevision: step.expectedTriggerRevision,
            trigger: step.trigger,
          };
  return {
    request: {
      planId: input.planId,
      logicalBotId: step.botId,
      hosts: [
        {
          kind: "triggers",
          environmentId: input.environmentId,
          botId: step.botId,
          ...(input.cloudAny ? { cloudMode: "any" as const } : {}),
          ...(step.expectedBotRevision === undefined
            ? {}
            : { expectedBotRevision: step.expectedBotRevision }),
          changes: [change],
        },
      ],
      savedMirrorIds: new Map([[step.triggerId, step.triggerId]]),
    },
    ids: { newTriggerId: () => step.triggerId },
  };
}
