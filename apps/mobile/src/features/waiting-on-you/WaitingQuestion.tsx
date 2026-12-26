import { useAtomValue } from "@effect/atom-react";
import {
  isPendingUserInputOptionSelected,
  resolvePendingUserInputAnswer,
  type PendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  appendUnsentAnswers,
  seedUserInputDraftAnswers,
  userInputDraftKey,
  type ThreadPendingUserInput,
  type ThreadUserInputQuestion,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  canLeaveWaitingQuestion,
  nextWaitingQuestionStep,
  waitingOption,
  type WaitingThread,
} from "@t3tools/client-runtime/state/waiting-on-you";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, Var } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useControlTheme } from "../../components/ui/useControlTheme";
import { cn } from "../../lib/cn";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useProject } from "../../state/entities";
import { userInputDraftsByRequestKeyAtom } from "../../state/thread-request-focus";
import { getComposerDraftSnapshot, setComposerDraftText } from "../../state/use-composer-drafts";
import {
  setUserInputDraftCustomAnswer,
  setUserInputDraftOption,
} from "../../state/use-selected-thread-requests";
import { useScaledTextRole } from "../settings/appearance/useScaledTextRole";
import { QuestionText } from "../threads/PendingUserInputCard";

const NO_DRAFTS: Record<string, PendingUserInputDraftAnswer> = {};

// Kept outside the card so an undone or failed answer returns to the question it left.
const questionIndexAtom = Atom.make<{ readonly requestKey: string; readonly index: number } | null>(
  null,
).pipe(Atom.keepAlive, Atom.withLabel("mobile-waiting-question-index"));

/** The first paragraph is the heading; an agent's reasoning after it reads as body text. */
function splitQuestion(text: string): readonly [string, string] {
  const cut = text.search(/\n\s*\n/);
  const heading = cut === -1 ? text : text.slice(0, cut);
  return cut === -1 || heading.includes("```") ? [text, ""] : [heading, text.slice(cut).trim()];
}

interface QuestionPlace {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId | undefined;
}

function useQuestionTextPlace({ environmentId, threadId, projectId }: QuestionPlace) {
  const project = useProject(projectId === undefined ? null : { environmentId, projectId });
  return {
    environmentId,
    threadId,
    projectId,
    workspaceRoot: project?.workspaceRoot ?? null,
    preserveSoftBreaks: true,
  };
}

export function WaitingHeading({ text, ...place }: QuestionPlace & { readonly text: string }) {
  const { colors } = useControlTheme();
  const title = useScaledTextRole("title");
  const body = useScaledTextRole("body");
  const shared = useQuestionTextPlace(place);
  const [heading, rest] = splitQuestion(text);
  const headingColor = colors["--color-foreground"];
  return (
    <View className="gap-3" accessibilityLiveRegion="polite">
      <QuestionText
        {...shared}
        markdown={heading}
        setDirection={textDirection(heading)}
        textStyle={{ ...title, color: headingColor, strongColor: headingColor }}
      />
      {rest !== "" ? (
        <QuestionText
          {...shared}
          markdown={rest}
          setDirection={textDirection(rest)}
          textStyle={{ ...body, color: colors["--color-foreground-muted"] }}
        />
      ) : null}
    </View>
  );
}

export function WaitingQuestion({
  entry,
  request,
  onSend,
}: {
  readonly entry: WaitingThread;
  readonly request: ThreadPendingUserInput;
  readonly onSend: (answers: Record<string, PendingUserInputAnswer>) => void;
}) {
  const gt = useGT();
  const { environmentId, threadId } = entry;
  const requestKey = userInputDraftKey(environmentId, threadId, request.requestId);
  const { questions } = request;
  const stored = useAtomValue(userInputDraftsByRequestKeyAtom)[requestKey] ?? NO_DRAFTS;
  const place = useAtomValue(questionIndexAtom);
  const index = Math.min(place?.requestKey === requestKey ? place.index : 0, questions.length - 1);
  const question = questions[index];
  if (question === undefined) return null;

  const drafts = seedUserInputDraftAnswers(questions, stored);
  const goTo = (next: number) =>
    appAtomRegistry.set(questionIndexAtom, { requestKey, index: next });
  const advance = () => {
    // Read again: a tap on an option saves its draft just before this.
    const current = appAtomRegistry.get(userInputDraftsByRequestKeyAtom)[requestKey] ?? NO_DRAFTS;
    const step = nextWaitingQuestionStep(
      questions,
      seedUserInputDraftAnswers(questions, current),
      index,
    );
    if (step.type === "send") onSend(step.answers);
    else goTo(step.index);
  };

  return (
    <>
      {questions.length > 1 ? (
        <View className="flex-row items-center gap-2">
          <AppText textRole="footnote" className="text-foreground-muted">
            <T>
              Question <Var>{index + 1}</Var> of <Var>{questions.length}</Var>
            </T>
          </AppText>
          {index > 0 ? (
            <Button
              size="compact"
              tone="text"
              label={gt({ context: "button, returns to the previous question" })`Back`}
              onPress={() => goTo(index - 1)}
            />
          ) : null}
        </View>
      ) : null}
      <QuestionFields
        key={question.id}
        entry={entry}
        question={question}
        draft={drafts[question.id]}
        isLast={index === questions.length - 1}
        onPick={(value) => {
          // Text typed before picking an option moves to the thread's composer.
          const typed = stored[question.id]?.customAnswer;
          if (typed?.trim()) {
            const threadKey = scopedThreadKey(environmentId, threadId);
            setComposerDraftText(
              threadKey,
              appendUnsentAnswers(getComposerDraftSnapshot(threadKey).text, [typed]),
            );
          }
          setUserInputDraftOption(requestKey, question, value);
          if (!question.multiSelect) advance();
        }}
        onType={(text) => setUserInputDraftCustomAnswer(requestKey, question, text)}
        onAdvance={advance}
      />
    </>
  );
}

function QuestionFields({
  entry,
  question,
  draft,
  isLast,
  onPick,
  onType,
  onAdvance,
}: {
  readonly entry: WaitingThread;
  readonly question: ThreadUserInputQuestion;
  readonly draft: PendingUserInputDraftAnswer | undefined;
  readonly isLast: boolean;
  readonly onPick: (value: string) => void;
  readonly onType: (text: string) => void;
  readonly onAdvance: () => void;
}) {
  const gt = useGT();
  const text = draft?.customAnswer ?? "";
  const hasOptions = question.options.length > 0;
  const takesText = question.allowCustomAnswer !== false;
  const answered = resolvePendingUserInputAnswer(question, draft) !== null;
  const canLeave = canLeaveWaitingQuestion(question, draft);
  const needsButton =
    question.multiSelect === true ||
    question.required === false ||
    !hasOptions ||
    (takesText && text.trim() !== "") ||
    answered;
  return (
    <>
      <WaitingHeading
        text={question.question}
        environmentId={entry.environmentId}
        threadId={entry.threadId}
        projectId={entry.projectId}
      />
      {hasOptions ? (
        <View className="gap-2">
          {question.options.map((option, index) => (
            <WaitingOption
              key={option.value ?? option.label}
              entry={entry}
              option={option}
              index={index}
              multiSelect={question.multiSelect === true}
              selected={isPendingUserInputOptionSelected(
                question,
                draft,
                option.value ?? option.label.trim(),
              )}
              onPick={onPick}
            />
          ))}
        </View>
      ) : null}
      {takesText ? (
        <AppTextInput
          multiline
          submitBehavior="submit"
          returnKeyType="send"
          enterKeyHint="send"
          className="max-h-40"
          textAlignVertical="center"
          accessibilityLabel={gt`Your own answer`}
          placeholder={hasOptions ? gt`Or type your own answer` : gt`Type your answer`}
          value={text}
          onChangeText={onType}
          onSubmitEditing={() => {
            if (canLeave) onAdvance();
          }}
        />
      ) : null}
      {needsButton ? (
        <Button
          fullWidth
          tone="primary"
          disabled={!canLeave}
          label={
            !answered && canLeave
              ? gt({ context: "button, leaves an optional question unanswered" })`Skip`
              : isLast
                ? gt({ context: "button, sends the answer" })`Send`
                : gt({ context: "button, goes to the next question" })`Next`
          }
          onPress={onAdvance}
        />
      ) : null}
    </>
  );
}

function WaitingOption({
  entry,
  option,
  index,
  multiSelect,
  selected,
  onPick,
}: {
  readonly entry: WaitingThread;
  readonly option: ThreadUserInputQuestion["options"][number];
  readonly index: number;
  readonly multiSelect: boolean;
  readonly selected: boolean;
  readonly onPick: (value: string) => void;
}) {
  const gt = useGT();
  const place = useQuestionTextPlace(entry);
  const { label, recommended } = waitingOption(option.label, index);
  const described = option.description !== option.label ? option.description : undefined;
  const description =
    recommended && described
      ? gt`Recommended. ${{ description: described }}`
      : recommended
        ? gt`Recommended`
        : (described ?? "");
  const primary = multiSelect ? selected : recommended;
  const textClassName = primary ? "text-primary-foreground" : "text-secondary-foreground";
  return (
    <View className="gap-1">
      <Pressable
        accessibilityRole={multiSelect ? "checkbox" : "button"}
        accessibilityState={multiSelect ? { checked: selected } : { selected }}
        className={cn(
          "min-h-14 justify-center gap-0.5 rounded-2xl border px-4 py-3 active:opacity-70",
          primary ? "bg-primary" : "bg-secondary",
          primary || selected ? "border-primary" : "border-border",
        )}
        onPress={() => onPick(option.value ?? option.label.trim())}
      >
        <AppText textRole="body" className={cn("font-t3-medium", textClassName)}>
          {label}
        </AppText>
        {description !== "" ? (
          <AppText textRole="footnote" className={cn("opacity-80", textClassName)}>
            {description}
          </AppText>
        ) : null}
      </Pressable>
      {option.preview ? (
        <View className="px-4 pb-1">
          <QuestionText
            {...place}
            markdown={option.preview}
            setDirection={textDirection(option.preview)}
          />
        </View>
      ) : null}
    </View>
  );
}
