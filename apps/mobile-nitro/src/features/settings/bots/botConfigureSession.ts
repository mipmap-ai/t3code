import {
  missingBotReviewHosts,
  saveBotConfiguration,
  type BotConfigurationDraft,
  type BotConfigurationHost,
  type BotConfigurationIds,
  type BotConfigurationPatch,
  type BotConfigurationProgress,
} from "@t3tools/client-runtime/bot-configuration";
import type { BotConfigPatchResult } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

import {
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

/** Any Bot with staged values or an unfinished save, which a Bot link must not pop away. */
export function hasUnsavedBotConfiguration(): boolean {
  return [...sessions.values()].some(isBotConfigureSessionDirty);
}

export type BotConfigureSend = (patch: BotConfigurationPatch) => Promise<BotConfigPatchResult>;

/**
 * Replaces the review with a fresh one from current values, keeping every staged edit and, when
 * `rebase`, restarting from what each host holds now. Refused while a save runs: its patches are
 * already out, and only the review that sent them can take their replies and retry them.
 */
export function reviewBotConfigureAgain(
  logicalBotId: string,
  hosts: readonly BotConfigurationHost[],
  ids: BotConfigurationIds,
  rebase: boolean,
): boolean {
  const session = sessions.get(logicalBotId);
  if (session === undefined || session.saving) return false;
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
