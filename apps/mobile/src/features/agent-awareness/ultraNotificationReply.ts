import { buildPendingUserInputAnswers } from "@t3tools/client-runtime/state/pending-user-input";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { UltraNotificationAction } from "./notificationPayload";

export function resolveUltraNotificationReply(
  action: UltraNotificationAction,
  pending: PendingThreadRequests,
) {
  const { requestId, threadId, kind, environmentId } = action.target;
  if (kind === "approval") {
    return pending.approvals.some(
      (approval) => approval.requestId === requestId && approval.responseCapability === "live",
    )
      ? "review"
      : "stale";
  }
  const request = pending.userInputs.find((item) => item.requestId === requestId);
  if (!request || request.responseCapability === "not_resumable") return "stale";
  if (!action.reply) return "review";
  const question = request.questions[0];
  if (
    !question ||
    request.questions.length !== 1 ||
    question.multiSelect ||
    question.allowCustomAnswer === false
  )
    return "blocked";
  const answers = buildPendingUserInputAnswers([question], {
    [question.id]: { customAnswer: action.reply },
  });
  if (!answers) return "blocked";
  return {
    questionId: question.id,
    command: {
      environmentId,
      input: {
        threadId,
        requestId,
        answers,
        commandId: CommandId.make("ultra-reply-" + action.eventId),
      },
    },
  };
}
