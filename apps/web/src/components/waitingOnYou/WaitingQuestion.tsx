import {
  isPendingUserInputOptionSelected,
  resolvePendingUserInputAnswer,
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  seedUserInputDraftAnswers,
  userInputDraftKey,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  canLeaveWaitingQuestion,
  nextWaitingQuestionStep,
  waitingOption,
  type WaitingThread,
} from "@t3tools/client-runtime/state/waiting-on-you";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import { carryDisplacedCustomAnswerIntoPrompt } from "../../pendingUserInput";
import {
  usePendingUserInputAnswers,
  usePendingUserInputQuestionIndex,
} from "../../questionAttachments";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";

export type WaitingLayout = "drawer" | "page";

const NO_DRAFTS: Record<string, PendingUserInputDraftAnswer> = {};

/** The first paragraph is the heading; an agent's reasoning after it reads as body text. */
function splitQuestion(text: string): readonly [string, string] {
  const cut = text.search(/\n\s*\n/);
  const heading = cut === -1 ? text : text.slice(0, cut);
  return cut === -1 || heading.includes("```") ? [text, ""] : [heading, text.slice(cut).trim()];
}

export function WaitingHeading({
  text,
  layout,
  threadRef,
}: {
  readonly text: string;
  readonly layout: WaitingLayout;
  readonly threadRef: ScopedThreadRef;
}) {
  const [heading, rest] = splitQuestion(text);
  return (
    <>
      <div role="heading" aria-level={3}>
        <ChatMarkdown
          text={heading}
          cwd={undefined}
          threadRef={threadRef}
          lineBreaks
          className={cn(
            "font-semibold text-foreground wrap-anywhere",
            layout === "page" ? "text-2xl leading-tight text-balance" : "text-sm",
          )}
        />
      </div>
      {rest !== "" ? (
        <ChatMarkdown
          text={rest}
          cwd={undefined}
          threadRef={threadRef}
          lineBreaks
          className={cn(
            "text-muted-foreground wrap-anywhere",
            layout === "page" ? "text-base" : "text-xs",
          )}
        />
      ) : null}
    </>
  );
}

export function WaitingQuestion({
  entry,
  request,
  layout,
  onStep,
  onSend,
}: {
  readonly entry: WaitingThread;
  readonly request: ThreadPendingUserInput;
  readonly layout: WaitingLayout;
  /** Runs a change of question and keeps focus on the entry. */
  readonly onStep: (change: () => void) => void;
  readonly onSend: (answers: Record<string, PendingUserInputAnswer>) => void;
}) {
  const gt = useGT();
  const threadRef = scopeThreadRef(entry.environmentId, entry.threadId);
  const requestKey = userInputDraftKey(entry.environmentId, entry.threadId, request.requestId);
  const { questions } = request;
  const stored = usePendingUserInputAnswers((state) => state[requestKey]) ?? NO_DRAFTS;
  const storedIndex = usePendingUserInputQuestionIndex((state) => state[requestKey]) ?? 0;
  const index = Math.min(storedIndex, questions.length - 1);
  const question = questions[index];
  if (question === undefined) return null;

  const drafts = seedUserInputDraftAnswers(questions, stored);
  const goTo = (next: number) =>
    onStep(() => usePendingUserInputQuestionIndex.setState({ [requestKey]: next }));
  const advance = (current: Record<string, PendingUserInputDraftAnswer>) => {
    const step = nextWaitingQuestionStep(questions, current, index);
    if (step.type === "send") onSend(step.answers);
    else goTo(step.index);
  };
  const save = (draft: PendingUserInputDraftAnswer) => {
    usePendingUserInputAnswers.setState((state) => ({
      [requestKey]: { ...state[requestKey], [question.id]: draft },
    }));
    return { ...drafts, [question.id]: draft };
  };

  return (
    <QuestionFields
      key={question.id}
      question={question}
      draft={drafts[question.id]}
      layout={layout}
      threadRef={threadRef}
      progress={
        questions.length > 1 ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="tabular-nums">
              <T>
                Question <Var>{index + 1}</Var> of <Var>{questions.length}</Var>
              </T>
            </span>
            {index > 0 ? (
              <Button size="xs" variant="ghost-muted" onClick={() => goTo(index - 1)}>
                {gt({ context: "button, returns to the previous question" })`Back`}
              </Button>
            ) : null}
          </div>
        ) : null
      }
      isLast={index === questions.length - 1}
      onPick={(value) => {
        // Text typed before picking an option moves to the thread's composer, as it does there.
        const typed = stored[question.id]?.customAnswer;
        if (typed) {
          const store = useComposerDraftStore.getState();
          const prompt = store.getComposerDraft(threadRef)?.prompt ?? "";
          store.setPrompt(threadRef, carryDisplacedCustomAnswerIntoPrompt(prompt, typed));
        }
        const next = save(
          togglePendingUserInputOptionSelection(question, drafts[question.id], value),
        );
        if (!question.multiSelect) advance(next);
      }}
      onType={(text) => save(setPendingUserInputCustomAnswer(question, drafts[question.id], text))}
      onAdvance={() => advance(drafts)}
    />
  );
}

function QuestionFields({
  question,
  draft,
  layout,
  threadRef,
  progress,
  isLast,
  onPick,
  onType,
  onAdvance,
}: {
  readonly question: ThreadPendingUserInput["questions"][number];
  readonly draft: PendingUserInputDraftAnswer | undefined;
  readonly layout: WaitingLayout;
  readonly threadRef: ScopedThreadRef;
  readonly progress: React.ReactNode;
  readonly isLast: boolean;
  readonly onPick: (value: string) => void;
  readonly onType: (text: string) => void;
  readonly onAdvance: () => void;
}) {
  const gt = useGT();
  const text = draft?.customAnswer ?? "";
  // Read once, so clearing the text does not take the field away.
  const [startedWithText] = useState(text !== "");
  const takesText =
    question.allowCustomAnswer !== false &&
    (layout === "page" || question.options.length === 0 || startedWithText);
  const answered = resolvePendingUserInputAnswer(question, draft) !== null;
  const canLeave = canLeaveWaitingQuestion(question, draft);
  const needsButton =
    question.multiSelect === true ||
    question.required === false ||
    question.options.length === 0 ||
    (takesText && text.trim() !== "") ||
    answered;
  return (
    <>
      {progress}
      <WaitingHeading text={question.question} layout={layout} threadRef={threadRef} />
      {question.options.length > 0 ? (
        <div
          role="group"
          aria-label={gt`Answers`}
          className={cn("flex gap-2", layout === "page" ? "flex-col" : "flex-wrap")}
        >
          {question.options.map((option, optionIndex) => {
            const value = option.value ?? option.label;
            const { label, recommended } = waitingOption(option.label, optionIndex);
            const selected = isPendingUserInputOptionSelected(question, draft, value);
            const description =
              recommended && option.description
                ? gt`Recommended. ${{ description: option.description }}`
                : recommended
                  ? gt`Recommended`
                  : (option.description ?? "");
            const primary = question.multiSelect ? selected : recommended;
            const button = (
              <Button
                size={layout === "page" ? "multiline" : "sm-multiline"}
                variant={primary ? "default" : "outline"}
                aria-pressed={selected}
                aria-description={
                  layout === "drawer" && description !== "" ? description : undefined
                }
                className={layout === "page" ? "w-full justify-start text-start" : "text-start"}
                onClick={() => onPick(value)}
              >
                <span className="flex min-w-0 flex-col wrap-anywhere">
                  <span>{label}</span>
                  {layout === "page" && description !== "" ? (
                    <span className="text-sm font-normal opacity-80">{description}</span>
                  ) : null}
                </span>
              </Button>
            );
            return (
              <div key={value} className={cn("min-w-0", option.preview && "w-full")}>
                {layout === "drawer" && description !== "" ? (
                  <SharedTooltipTrigger render={button} label={description} />
                ) : (
                  button
                )}
                {option.preview ? (
                  <ChatMarkdown
                    text={option.preview}
                    cwd={undefined}
                    threadRef={threadRef}
                    lineBreaks
                    className="mt-1 max-h-40 overflow-auto text-xs text-muted-foreground"
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {takesText ? (
        <Textarea
          rows={1}
          size={layout === "page" ? "lg" : "sm"}
          value={text}
          enterKeyHint="send"
          aria-label={gt`Your own answer`}
          placeholder={
            question.options.length > 0 ? gt`Or type your own answer` : gt`Type your answer`
          }
          onChange={(event) => onType(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (canLeave) onAdvance();
          }}
        />
      ) : null}
      {needsButton ? (
        <Button
          size={layout === "page" ? "default" : "sm"}
          disabled={!canLeave}
          onClick={onAdvance}
          className={layout === "page" ? undefined : "self-start"}
        >
          {!answered && canLeave
            ? gt({ context: "button, leaves an optional question unanswered" })`Skip`
            : isLast
              ? gt({ context: "button, sends the answer" })`Send`
              : gt({ context: "button, goes to the next question" })`Next`}
        </Button>
      ) : null}
    </>
  );
}
