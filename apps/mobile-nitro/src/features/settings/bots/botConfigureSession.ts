import {
  missingBotReviewHosts,
  saveBotConfiguration,
  type BotConfigurationDraft,
  type BotConfigurationHost,
  type BotConfigurationIds,
  type BotConfigurationPatch,
  type BotConfigurationProgress,
} from "@t3tools/client-runtime/bot-configuration";
import { botGroupsOverlap } from "@t3tools/client-runtime/bot-manage-groups";
import type { BotConfigPatchResult } from "@t3tools/contracts/botFleet";
import { useSyncExternalStore } from "react";

import {
  botSavePause,
  freezeBotReview,
  hasBotConfigurationEdits,
  isBotReviewOutdated,
  rebaseBotConfigurationDraft,
  type FrozenBotReview,
} from "./botConfigure.logic.ts";

/**
 * One logical Bot's multi-host edit. It outlives its screens so back, rotation, tab changes and a
 * Bot link arriving mid-edit never drop staged values or a half-finished save.
 */
export interface BotConfigureSession {
  readonly draft: BotConfigurationDraft;
  /** The plan the user reviewed; a save and every retry send exactly this. */
  readonly frozen: FrozenBotReview | null;
  readonly progress: BotConfigurationProgress | null;
  readonly saving: boolean;
  readonly failure: string | null;
}

const sessions = new Map<string, BotConfigureSession>();
const saved = new Map<string, number>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function readBotConfigureSession(logicalBotId: string): BotConfigureSession | null {
  return sessions.get(logicalBotId) ?? null;
}

export function useBotConfigureSession(logicalBotId: string): BotConfigureSession | null {
  return useSyncExternalStore(subscribe, () => readBotConfigureSession(logicalBotId));
}

/** How many installations the last completed save wrote, until the next edit starts. */
export function useBotConfigureSaved(logicalBotId: string): number | null {
  return useSyncExternalStore(subscribe, () => saved.get(logicalBotId) ?? null);
}

export function setBotConfigureSession(
  logicalBotId: string,
  session: BotConfigureSession | null,
): void {
  if (session === null) sessions.delete(logicalBotId);
  else {
    sessions.set(logicalBotId, session);
    saved.delete(logicalBotId);
  }
  notify();
}

export const isBotConfigureSessionDirty = (session: BotConfigureSession | null) =>
  session !== null &&
  (hasBotConfigurationEdits(session.draft) ||
    session.saving ||
    (session.progress !== null && !session.progress.complete));

/**
 * The unfinished session a Manage entry must reopen, found by any Bot the two share since a
 * same-name group changes as hosts come and go.
 */
function unfinishedBotConfigureKey(logicalBotId: string): string | null {
  if (isBotConfigureSessionDirty(readBotConfigureSession(logicalBotId))) return logicalBotId;
  for (const [key, session] of sessions)
    if (isBotConfigureSessionDirty(session) && botGroupsOverlap(key, logicalBotId)) return key;
  return null;
}

export function useUnfinishedBotConfigure(logicalBotId: string): boolean {
  return useSyncExternalStore(subscribe, () => unfinishedBotConfigureKey(logicalBotId) !== null);
}

/**
 * The session a Manage entry opens: its unfinished work, else a fresh start so every editable
 * environment is selected with current values.
 */
export function openBotConfigureSession(logicalBotId: string): string {
  const unfinished = unfinishedBotConfigureKey(logicalBotId);
  if (unfinished !== null) return unfinished;
  if (sessions.has(logicalBotId)) setBotConfigureSession(logicalBotId, null);
  return logicalBotId;
}

/** Any Bot with staged values or an unfinished save, which a Bot link must not pop away. */
export function hasUnsavedBotConfiguration(): boolean {
  return [...sessions.values()].some(isBotConfigureSessionDirty);
}

export type BotConfigureSend = (patch: BotConfigurationPatch) => Promise<BotConfigPatchResult>;

/**
 * True once a save has sent anything: its frozen review and progress are the only record of the
 * operations already out, so nothing may replan this Bot until it finishes or is discarded.
 */
export const isBotConfigureSaveStarted = (session: BotConfigureSession | null) =>
  session !== null && (session.saving || session.progress !== null);

/**
 * Stages `draft` with `frozen` as its review (or none), refused once a save has started so a stale
 * Configure or field page cannot drop that save's operations.
 */
export function stageBotConfigureDraft(
  logicalBotId: string,
  draft: BotConfigurationDraft,
  frozen: FrozenBotReview | null,
): boolean {
  if (isBotConfigureSaveStarted(readBotConfigureSession(logicalBotId))) return false;
  setBotConfigureSession(logicalBotId, {
    draft,
    frozen,
    progress: null,
    saving: false,
    failure: null,
  });
  return true;
}

/**
 * A partial save may be replanned only when an installation conflicted, refused or moved links:
 * resending cannot succeed then. Otherwise a fresh review would drop unanswered operations and
 * owed link repairs, so the save waits for Retry or an explicit discard.
 */
export const canReviewBotConfigureAgain = (session: BotConfigureSession) =>
  !session.saving && (session.progress === null || session.progress.needsReview.length > 0);

export type BotConfigureReviewAction = "saving" | "review-again" | "refresh" | "save" | "retry";

/** The Review page's one primary action; `outdated` means hosts moved under an unsent review. */
export function botConfigureReviewAction(
  session: BotConfigureSession & { readonly frozen: FrozenBotReview },
  outdated: boolean,
): BotConfigureReviewAction {
  if (session.saving) return "saving";
  const { progress } = session;
  const drifted =
    progress === null && session.frozen.review.issues.some((issue) => issue.kind === "drift");
  if (canReviewBotConfigureAgain(session) && (botSavePause(progress) === "review" || drifted))
    return "review-again";
  if (progress === null && outdated) return "refresh";
  return progress === null ? "save" : "retry";
}

/**
 * Replaces the review with a fresh one from current values, keeping every staged edit and, when
 * `rebase`, restarting from what each host holds now. Refused while a save runs, whose patches are
 * already out, and after a partial save that `canReviewBotConfigureAgain` does not allow.
 */
export function reviewBotConfigureAgain(
  logicalBotId: string,
  hosts: readonly BotConfigurationHost[],
  ids: BotConfigurationIds,
  rebase: boolean,
): boolean {
  const session = sessions.get(logicalBotId);
  if (session === undefined || !canReviewBotConfigureAgain(session)) return false;
  const draft = rebase ? rebaseBotConfigurationDraft(session.draft, hosts) : session.draft;
  setBotConfigureSession(logicalBotId, {
    draft,
    frozen: freezeBotReview(draft, hosts, ids),
    progress: null,
    saving: false,
    failure: null,
  });
  return true;
}

/**
 * Discards the session the user confirmed on, never a later one or one whose save is running.
 * Saved installations keep their changes; unanswered requests may already have applied.
 */
export function discardBotConfigureSession(
  logicalBotId: string,
  confirmed: BotConfigureSession,
): boolean {
  const current = sessions.get(logicalBotId);
  if (current !== confirmed || current.saving) return false;
  setBotConfigureSession(logicalBotId, null);
  return true;
}

const sessionKeys = new WeakMap<BotConfigureSession, number>();
let nextSessionKey = 0;

/** Changes whenever the session does, so a confirmation armed on an older one resets. */
export function botConfigureSessionKey(session: BotConfigureSession | null): string {
  if (session === null) return "none";
  let key = sessionKeys.get(session);
  if (key === undefined) {
    key = ++nextSessionKey;
    sessionKeys.set(session, key);
  }
  return String(key);
}

/**
 * Sends the frozen review, or resumes it with its progress. One save at a time; nothing is sent
 * while `blocked`, while a reviewed installation is out of view, or after hosts moved under an
 * unsent review. Only the session that started the save takes its result: `superseded` means it
 * was discarded or replaced meanwhile, so the caller must not act on it.
 */
export async function runBotConfigureSave(
  logicalBotId: string,
  hosts: readonly BotConfigurationHost[],
  send: BotConfigureSend,
  ids: BotConfigurationIds,
  describeError: (error: unknown) => string,
  blocked: boolean,
): Promise<"complete" | "incomplete" | "skipped" | "superseded"> {
  const session = sessions.get(logicalBotId);
  if (session?.frozen == null || session.saving || blocked) return "skipped";
  const { frozen, progress, draft } = session;
  if (progress === null && isBotReviewOutdated(frozen, draft, hosts)) return "skipped";
  if (missingBotReviewHosts(frozen.review, progress, hosts).length > 0) return "skipped";
  setBotConfigureSession(logicalBotId, { ...session, saving: true, failure: null });
  const owned = () => {
    const current = sessions.get(logicalBotId);
    return current?.frozen === frozen ? current : null;
  };
  try {
    const next = await saveBotConfiguration(frozen.review, hosts, send, ids, progress ?? undefined);
    const current = owned();
    if (current === null) return "superseded";
    if (next.complete) {
      sessions.delete(logicalBotId);
      saved.set(logicalBotId, next.applied.length);
      notify();
      return "complete";
    }
    setBotConfigureSession(logicalBotId, { ...current, progress: next, saving: false });
    return "incomplete";
  } catch (error) {
    const current = owned();
    if (current === null) return "superseded";
    setBotConfigureSession(logicalBotId, {
      ...current,
      saving: false,
      failure: describeError(error),
    });
    return "incomplete";
  }
}
