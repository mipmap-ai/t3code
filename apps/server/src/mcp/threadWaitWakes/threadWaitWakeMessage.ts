import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import { reportLabel } from "@t3tools/provider-core/server/notification";

import type { ThreadWaitWake } from "./ThreadWaitWakeStore.ts";

export type ThreadWaitOutcome =
  | { readonly type: "ended"; readonly status: string }
  | { readonly type: "needs_answer" }
  /** The wait can never finish: the thread, its run or the link to it is gone. */
  | { readonly type: "lost"; readonly reason: string };

const notificationOutcome = (
  outcome: ThreadWaitOutcome,
): OrchestrationV2Notification["outcome"] => {
  if (outcome.type === "needs_answer") return "updated";
  if (outcome.type === "lost") return "unknown";
  return outcome.status === "completed" || outcome.status === "failed"
    ? outcome.status
    : "cancelled";
};

/** The one message that wakes a thread whose wait on another thread timed out. */
export function threadWaitWakeMessage(
  wake: Pick<ThreadWaitWake, "environmentId" | "threadId" | "runId">,
  /** A local thread's title or a linked environment's label, when known. */
  names: { readonly title: string | undefined; readonly environment: string | undefined },
  outcome: ThreadWaitOutcome,
): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const title = reportLabel(names.title);
  const environment = reportLabel(names.environment);
  const target = `threadId ${wake.threadId}${
    wake.environmentId === null ? "" : ` and environmentId ${wake.environmentId}`
  }`;
  const thread = `Thread${title === undefined ? "" : ` "${title}"`} ${wake.threadId}${
    environment === undefined ? "" : ` in ${environment}`
  }`;
  const label = `${title === undefined ? "Thread" : `Thread "${title}"`}${
    environment === undefined ? "" : ` in ${environment}`
  }`;
  const [text, summary] =
    outcome.type === "ended"
      ? [
          `${thread}, which you waited for, ended: run ${wake.runId} is ${outcome.status}. Read it with t3_thread_read, ${target}.`,
          `${label} ${outcome.status}`,
        ]
      : outcome.type === "needs_answer"
        ? [
            `${thread}, which you waited for, cannot continue until a question or approval is answered. Read it with t3_thread_read, and its questions with t3_pending_request action list, ${target}. Only the user can answer an approval. If nothing is pending, it was answered. To be woken when run ${wake.runId} ends, call t3_thread_wait again.`,
            `${label} needs an answer`,
          ]
        : [
            `Waiting for run ${wake.runId} of ${thread} ended without its result: ${outcome.reason} If the thread can still be reached, read it with t3_thread_read, ${target}.`,
            `Lost track of ${label.replace(/^Thread/, "thread")}`,
          ];
  return {
    text,
    notification: {
      source: { kind: "background_task" },
      outcome: notificationOutcome(outcome),
      summary,
    },
  };
}
