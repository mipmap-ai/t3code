import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { threadTagKey } from "@t3tools/contracts/threadTags";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { isSnoozed, type AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";

export function watchedActivity(
  environmentId: EnvironmentId,
  threads: readonly AgentAwarenessThread[],
  tags: Readonly<Record<string, boolean>>,
  now: number,
) {
  const rows = threads
    .flatMap((thread) => {
      if (thread.archivedAt !== null || isSnoozed(thread, now)) return [];
      const tag = thread.tags?.find((name) => tags[threadTagKey(name)] === true);
      if (!tag) return [];
      const item = projectThreadAwarenessV2({ environmentId, thread, project: { title: "" } });
      if (!item || item.phase === "stale") return [];
      const { phase, threadId } = item;
      const priority = phase.startsWith("waiting_")
        ? 0
        : phase === "completed" || phase === "failed"
          ? 2
          : 1;
      return [
        {
          threadId,
          phase,
          priority,
          tag: tag.slice(0, 40),
          title: item.threadTitle.replace(/[\r\n\t]/g, " ").slice(0, 64),
        },
      ];
    })
    .sort((a, b) => a.priority - b.priority || a.threadId.localeCompare(b.threadId));
  const active = rows.filter((row) => row.priority !== 2);
  return {
    active: active.length,
    attention: active.filter((row) => row.priority === 0).length,
    // Finished threads age out, which would make an idle state look new each time.
    done: active.length ? rows.length - active.length : 0,
    rows: active.slice(0, 4),
  };
}

/** How to post this state for a phone, or null while the relay already knows it. */
export function watchMode(
  state: { readonly active: number },
  start: boolean,
  last: { readonly signature: string; readonly time: number } | undefined,
  next: { readonly signature: string; readonly time: number },
) {
  const unchanged = last?.signature === next.signature;
  if (unchanged && (!state.active || next.time - last.time < 120_000)) return null;
  if (!start) return "update";
  // A repeated start could open a second card, so an unchanged or idle state is only reported.
  return state.active && !unchanged ? "start" : "report";
}

export function watchPreview(state: ReturnType<typeof watchedActivity>, previews: boolean) {
  return {
    ...state,
    rows: state.rows.map(({ threadId, phase, title, tag }) => ({
      threadId,
      phase,
      ...(previews ? { title, tag } : {}),
    })),
  };
}
