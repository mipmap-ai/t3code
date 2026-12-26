import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { BotMutationStep } from "@t3tools/contracts/botFleet";
import { msg, type useGT } from "gt-react-native";

import type { MessageResolver } from "../../../i18n/messages";
import { uuidv4 as randomUUID } from "../../../lib/uuid";
import { guardedTriggerOutcome } from "./botGuardedTriggers";
import { runExactHostTrigger } from "./botMutationRuns";
import type { useBotMutationSend } from "./botMutationSession";

type GT = ReturnType<typeof useGT>;

/**
 * Runs one guarded exact-host trigger step through the stored shared runner: an unanswered write
 * survives closing the screen and a restart, and sending the same change again resumes its
 * operation so the host replays its receipt. The revision is the trigger's new one, null once gone.
 */
export async function sendExactHostTriggerStep(
  gt: GT,
  m: MessageResolver,
  input: {
    readonly environmentId: EnvironmentId;
    readonly step: BotMutationStep;
    readonly cloudAny: boolean;
    readonly canMutate: boolean;
    readonly mutationVersion: number | null;
    readonly send: ReturnType<typeof useBotMutationSend>;
  },
): Promise<
  | { readonly ok: true; readonly revision: number | null }
  | { readonly ok: false; readonly error: string }
> {
  const { step } = input;
  if (step.type !== "upsertTrigger" && step.type !== "deleteTrigger")
    return { ok: false, error: m(msg("Save was interrupted.")) };
  const run = await runExactHostTrigger({
    environmentId: input.environmentId,
    step,
    cloudAny: input.cloudAny,
    destination: {
      environmentId: input.environmentId,
      connected: true,
      canMutate: input.canMutate,
      mutationVersion: input.mutationVersion,
    },
    send: input.send,
    newId: randomUUID,
  });
  if (run.kind === "uncertain")
    return {
      ok: false,
      error: gt`No answer from this environment, so the change may have applied. It is kept under Unfinished Bot changes; retry it there, or save the same change again.`,
    };
  if (run.kind === "not_sent")
    return {
      ok: false,
      error:
        run.reason === "storage"
          ? gt`Could not save progress on this device. Nothing was sent.`
          : run.reason === "busy"
            ? gt`This change is already being saved. Try again in a moment.`
            : run.reason === "held"
              ? gt`This environment cannot take the change right now. Nothing was sent.`
              : m(msg("Save was interrupted.")),
    };
  const outcome = guardedTriggerOutcome(run.result);
  if (outcome.ok)
    return { ok: true, revision: step.type === "deleteTrigger" ? null : outcome.revision };
  // A trigger someone else already removed is the outcome a removal wanted.
  if (step.type === "deleteTrigger" && outcome.reason === "missing")
    return { ok: true, revision: null };
  if (outcome.reason === "refused") return { ok: false, error: outcome.message };
  return {
    ok: false,
    error:
      outcome.reason === "changed"
        ? gt`This trigger changed on another device since you opened it, or already exists. Nothing was written; reopen it to review.`
        : outcome.reason === "missing"
          ? gt`This trigger was removed on another device. Nothing was written.`
          : gt`This trigger no longer belongs to this Bot. Nothing was written.`,
  };
}
