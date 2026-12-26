import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2Notification } from "@t3tools/contracts/orchestrationV2";
import { PICK_TIE, type PickAnswers, type PickStoredQuestion } from "@t3tools/contracts/picks";

/**
 * The one message that tells the agent every answer, unblinded: a line per
 * question for reading, and the same answers as JSON for parsing. Past the
 * provider's message limit it carries the JSON alone, compact; when even that
 * is too long it is `undefined`, and the batch must not close.
 */
export function pickRequestWake(
  batch: {
    readonly batchId: string;
    readonly title: string;
    readonly questions: ReadonlyArray<PickStoredQuestion>;
    readonly answers: PickAnswers;
  },
  maxChars: number = PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
): { readonly text: string; readonly notification: OrchestrationV2Notification } | undefined {
  const answers = batch.questions.flatMap((question) => {
    const answer = batch.answers[question.id];
    return answer === undefined
      ? []
      : [
          {
            questionId: question.id,
            choice: answer.choice,
            ...(answer.note === undefined ? {} : { note: answer.note }),
          },
        ];
  });
  const heading = `The user answered the picks "${batch.title}": ${answers.length} of ${batch.questions.length} questions.`;
  const lines = answers.map(
    (answer) =>
      `- ${answer.questionId} → ${answer.choice === PICK_TIE ? "tie (can't tell)" : answer.choice}${
        answer.note === undefined ? "" : `. Note: ${answer.note}`
      }`,
  );
  const json = (indent?: number) =>
    JSON.stringify({ batchId: batch.batchId, title: batch.title, answers }, null, indent);
  const full = [heading, "", ...lines, "", "```json", json(2), "```"].join("\n");
  const compact = [heading, "", "```json", json(), "```"].join("\n");
  const text = full.length <= maxChars ? full : compact.length <= maxChars ? compact : undefined;
  return text === undefined
    ? undefined
    : {
        text,
        notification: {
          source: { kind: "background_task" },
          outcome: "completed",
          summary: `Answers to picks: ${batch.title}`,
        },
      };
}

/**
 * The message that tells the agent the owner deleted its batch unanswered. A batch the agent
 * marked required has it ask the owner what to do next; any other has it carry on without.
 */
export function pickRequestDeletedWake(batch: {
  readonly batchId: string;
  readonly title: string;
  readonly required: boolean;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const next = batch.required
    ? "You marked these picks required, so don't carry on as if they were answered: ask the user what they want to do next."
    : "They were optional: continue without them.";
  return {
    text: [
      `The user deleted the picks "${batch.title}" without sending any answers. ${next}`,
      "",
      "```json",
      JSON.stringify(
        { batchId: batch.batchId, title: batch.title, status: "deleted", required: batch.required },
        null,
        2,
      ),
      "```",
    ].join("\n"),
    notification: {
      source: { kind: "background_task" },
      outcome: "cancelled",
      summary: `Picks deleted: ${batch.title}`,
    },
  };
}
