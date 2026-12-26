import type { BotEditorFields } from "@t3tools/client-runtime/bot-editor";
import type { BotTriggerDraft } from "@t3tools/client-runtime/bot-trigger-draft";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";

import {
  botTriggerDraftSignature,
  modelSignature,
  type RemovedBotTrigger,
} from "./botFormHelpers.ts";
import type { BotPendingTriggerChange } from "./bots/botChanges.logic.ts";

/** What the shared editor draft carries only while it edits a Bot or one of its triggers. */
export type BotDraftFields = BotEditorFields & {
  readonly botDraftId?: string | undefined;
  readonly botBaseline?: UltraBot | null | undefined;
  readonly botTriggers?: ReadonlyArray<BotTriggerDraft> | undefined;
  readonly botTriggerBaselines?: Readonly<Record<string, BotTriggerDraft>> | undefined;
  readonly removedBotTriggerIds?: ReadonlyArray<RemovedBotTrigger> | undefined;
  readonly botSaveFailure?: string | null | undefined;
  readonly botTriggerErrors?: Readonly<Record<string, string>> | undefined;
  /** Each loaded trigger's host revision, so a guarded save names the version this editor opened. */
  readonly botTriggerRevisions?: Readonly<Record<string, number>> | undefined;
  /** A reviewed trigger change still waiting for answers; Save retries it before planning more. */
  readonly botPendingChange?: BotPendingTriggerChange | null | undefined;
};

export function botDraftSignature(draft: BotDraftFields): ReadonlyArray<unknown> {
  return [
    draft.bot?.id,
    draft.bot === null,
    draft.triggerBotId,
    draft.scheduling,
    draft.limit,
    draft.skills ?? [],
    draft.cloudMode ?? null,
    draft.mcpToolEnabled ?? null,
    draft.mcpToolName?.trim() ?? "",
    draft.mcpToolDescription?.trim() ?? "",
    draft.avatarDescription?.trim() ?? "",
    modelSignature(draft.fallbackModelSelection),
    (draft.botTriggers ?? []).map(botTriggerDraftSignature),
    (draft.removedBotTriggerIds ?? []).map((entry) => entry.id),
  ];
}
