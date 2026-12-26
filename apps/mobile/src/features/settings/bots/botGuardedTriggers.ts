import type {
  BotMutationIds,
  BotMutationRequest,
  BotTriggerChange,
} from "@t3tools/client-runtime/bot-mutations";
import { botTriggerToggleDefinition } from "@t3tools/client-runtime/bot-trigger-draft";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  BOT_MUTATION_VERSION,
  type BotMutationResult,
  type BotMutationStep,
} from "@t3tools/contracts/botFleet";
import type {
  ScheduledTask,
  ScheduledTaskListResult,
  ScheduledTaskUpsertInput,
} from "@t3tools/contracts/scheduledTask";
import { mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../../i18n/messages";

/**
 * How an exact-host editor writes Bot triggers. Only a loaded catalog that predates
 * revision-checked writes proves the unguarded legacy commands; an unloaded catalog waits and a
 * current host without the grant is denied, never an unchecked overwrite.
 */
export type BotTriggerWritePath = "guarded" | "legacy" | "waiting" | "denied";

export function botTriggerWritePath(
  catalog: ScheduledTaskListResult | null | undefined,
  canMutate: boolean,
): BotTriggerWritePath {
  if (catalog === null || catalog === undefined) return "waiting";
  const version = catalog.botFeatures?.mutationVersion;
  if (version === undefined) return "legacy";
  if (version < BOT_MUTATION_VERSION) return "waiting";
  return canMutate ? "guarded" : "denied";
}

export function botTriggerWriteBlockedText(
  path: "waiting" | "denied",
  resolve: MessageResolver = mSource,
): string {
  return path === "denied"
    ? resolve(msg("You can’t change Bots on this environment"))
    : resolve(msg("This environment’s Bots are not loaded yet. Reconnect and try again."));
}

/** An existing trigger has no opened revision to expect; reopening shows the latest. */
export const staleBotTriggerText = (resolve: MessageResolver = mSource) =>
  resolve(msg("Reload this Bot to change it."));

/** Revisions of the triggers an editor opened with, so a save can refuse a newer host copy. */
export const botTriggerRevisionsOf = (tasks: readonly ScheduledTask[]) =>
  Object.fromEntries(
    tasks.flatMap((task) => (task.revision === undefined ? [] : [[task.id, task.revision]])),
  ) as Readonly<Record<string, number>>;

/**
 * The guarded step for an exact-host trigger save. A new trigger requires its id to be unused; an
 * existing one names the revision the editor opened or last wrote, never the host's live one, so
 * a concurrent edit or a removal elsewhere conflicts. Null when that revision is unknown.
 */
export function guardedTriggerUpsert(
  input: ScheduledTaskUpsertInput,
  revisions: Readonly<Record<string, number>> | undefined,
): BotMutationStep | null {
  if (input.botId === undefined || input.id === undefined) return null;
  const expected = input.requireExisting ? revisions?.[input.id] : null;
  if (expected === undefined) return null;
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
): BotMutationStep | null {
  const expected = revisions?.[triggerId];
  if (expected === undefined) return null;
  return { type: "deleteTrigger", botId, triggerId, expectedTriggerRevision: expected };
}

/**
 * The first existing trigger a guarded save would change without knowing the revision it opened,
 * checked before anything is written so a save never stops halfway on it.
 */
export function firstStaleTrigger(
  saves: readonly ScheduledTaskUpsertInput[],
  removedIds: readonly ScheduledTaskId[],
  revisions: Readonly<Record<string, number>> | undefined,
): ScheduledTaskId | null {
  for (const input of saves)
    if (input.requireExisting && input.id !== undefined && revisions?.[input.id] === undefined)
      return input.id;
  return removedIds.find((id) => revisions?.[id] === undefined) ?? null;
}

export type BotTriggerRowWrite =
  | { readonly kind: "guarded"; readonly step: BotMutationStep }
  /** A pause or resume this client cannot restate exactly; only the enable flag flips. */
  | { readonly kind: "enable_flag" }
  | { readonly kind: "stale" };

/** A Bot trigger row's Pause/Resume or Delete on a guarded host, expecting the row's revision. */
export function botTriggerRowWrite(
  task: ScheduledTask,
  botId: string,
  action: "toggle" | "delete",
): BotTriggerRowWrite {
  const expected = task.revision;
  if (expected === undefined) return { kind: "stale" };
  if (action === "delete")
    return {
      kind: "guarded",
      step: { type: "deleteTrigger", botId, triggerId: task.id, expectedTriggerRevision: expected },
    };
  const trigger = botTriggerToggleDefinition(task);
  if (trigger === null) return { kind: "enable_flag" };
  return {
    kind: "guarded",
    step: {
      type: "upsertTrigger",
      botId,
      triggerId: task.id,
      expectedTriggerRevision: expected,
      trigger,
    },
  };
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
