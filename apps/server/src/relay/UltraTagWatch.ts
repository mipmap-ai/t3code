import { threadTagKey, type EnvironmentId } from "@t3tools/contracts";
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
    done: rows.length - active.length,
    rows: active.slice(0, 4),
  };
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
