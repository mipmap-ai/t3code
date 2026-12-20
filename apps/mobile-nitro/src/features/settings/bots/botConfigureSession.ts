import {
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
  hasBotConfigurationEdits,
  isBotReviewOutdated,
  unseenBotReviewHosts,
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
 * Sends the frozen review, or resumes it with the previous progress on retry. One save at a time:
 * a second call while one runs does nothing. Nothing is sent while `blocked` (a link member the
 * review cannot see), while a reviewed installation is out of view, or when the hosts moved since
 * an unsent review. Only the session that started the save takes its result.
 */
export async function runBotConfigureSave(
  logicalBotId: string,
  hosts: readonly BotConfigurationHost[],
  send: BotConfigureSend,
  ids: BotConfigurationIds,
  describeError: (error: unknown) => string,
  blocked: boolean,
): Promise<"complete" | "incomplete" | "skipped"> {
  const session = sessions.get(logicalBotId);
  if (session?.frozen == null || session.saving || blocked) return "skipped";
  const { frozen, progress, draft } = session;
  if (progress === null && isBotReviewOutdated(frozen, draft, hosts)) return "skipped";
  if (unseenBotReviewHosts(frozen.review, progress, hosts).length > 0) return "skipped";
  setBotConfigureSession(logicalBotId, { ...session, saving: true, failure: null });
  const owned = () => {
    const current = sessions.get(logicalBotId);
    return current?.frozen === frozen ? current : null;
  };
  try {
    const next = await saveBotConfiguration(frozen.review, hosts, send, ids, progress ?? undefined);
    const current = owned();
    if (next.complete) {
      if (current !== null) {
        sessions.delete(logicalBotId);
        saved.set(logicalBotId, next.applied.length);
        notify();
      }
      return "complete";
    }
    if (current !== null)
      setBotConfigureSession(logicalBotId, { ...current, progress: next, saving: false });
    return "incomplete";
  } catch (error) {
    const current = owned();
    if (current !== null)
      setBotConfigureSession(logicalBotId, {
        ...current,
        saving: false,
        failure: describeError(error),
      });
    return "incomplete";
  }
}
