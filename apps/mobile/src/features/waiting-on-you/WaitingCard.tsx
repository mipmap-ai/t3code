import { useAtomValue } from "@effect/atom-react";
import { formatCompactRelativeTime } from "@t3tools/client-runtime/relative-time";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  userInputDraftKey,
  type PendingThreadRequests,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  waitingCard,
  type WaitingEntry,
  type WaitingThread,
} from "@t3tools/client-runtime/state/waiting-on-you";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { T, useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { ProjectFavicon } from "../../components/ProjectFavicon";
import { useNowMinuteMs } from "../../lib/clock";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import {
  questionAttachmentDraftKey,
  questionAttachmentDraftPrefix,
  questionAttachmentPreparationAtom,
} from "../../state/question-attachments";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { questionAttachmentDraftsAtom } from "../../state/use-composer-drafts";
import { waitingOnYou } from "../../state/waitingOnYou";
import { PendingApprovalCard } from "../threads/PendingApprovalCard";
import { answerWaitingApproval, answerWaitingQuestion } from "./waitingAnswer";
import { openWaitingEntry } from "./waitingNavigation";
import { WaitingHeading, WaitingQuestion } from "./WaitingQuestion";

export function WaitingCard({ entry }: { readonly entry: WaitingEntry }) {
  const gt = useGT();
  const picksThread = useQuietThreadShell(
    entry.type === "picks" ? scopeThreadRef(entry.environmentId, entry.threadId) : null,
  );
  const projectId = entry.type === "picks" ? picksThread?.projectId : entry.projectId;
  return (
    <View className="gap-4">
      <WaitingMeta entry={entry} projectId={projectId} />
      {entry.type === "picks" ? (
        <>
          <WaitingHeading
            text={entry.prompt}
            environmentId={entry.environmentId}
            threadId={entry.threadId}
            projectId={projectId}
          />
          <Button
            fullWidth
            tone="primary"
            label={gt`Open picks`}
            onPress={() => openWaitingEntry(entry)}
          />
        </>
      ) : (
        <WaitingThreadBody entry={entry} />
      )}
    </View>
  );
}

function WaitingMeta({
  entry,
  projectId,
}: {
  readonly entry: WaitingEntry;
  readonly projectId: WaitingThread["projectId"] | undefined;
}) {
  const messages = useMessages();
  const nowMs = useNowMinuteMs();
  const project = useProject(
    projectId === undefined ? null : scopeProjectRef(entry.environmentId, projectId),
  );
  const machine = useEnvironmentPresentation(entry.environmentId).presentation?.entry.target.label;
  return (
    <View className="gap-1">
      <View className="flex-row items-center gap-2">
        {project ? (
          <ProjectFavicon
            environmentId={project.environmentId}
            faviconPath={project.faviconPath}
            projectIcon={project.projectIcon}
            projectTitle={project.title}
            size={16}
            workspaceRoot={project.workspaceRoot}
          />
        ) : null}
        <AppText
          textRole="footnote"
          numberOfLines={1}
          className="min-w-0 flex-1 text-foreground-muted"
        >
          {[project?.title, machine].filter(Boolean).join(" · ")}
        </AppText>
        <AppText textRole="footnote" className="text-foreground-muted">
          {formatCompactRelativeTime(new Date(entry.askedAt).toISOString(), messages, nowMs)}
        </AppText>
      </View>
      <Pressable
        accessibilityRole="link"
        hitSlop={11}
        className="self-start py-1 active:opacity-70"
        onPress={() => openWaitingEntry(entry)}
      >
        <AppText
          textRole="footnote"
          numberOfLines={1}
          className="font-t3-medium text-foreground-secondary underline"
        >
          {entry.title}
        </AppText>
      </Pressable>
    </View>
  );
}

function OpenBody({ entry }: { readonly entry: WaitingThread }) {
  const gt = useGT();
  return (
    <>
      <AppText textRole="body" className="text-foreground-muted">
        <T>Answer this one in its thread.</T>
      </AppText>
      <Button
        fullWidth
        tone="primary"
        label={gt`Open thread`}
        onPress={() => openWaitingEntry(entry)}
      />
    </>
  );
}

function WaitingThreadBody({ entry }: { readonly entry: WaitingThread }) {
  const canAnswer = useEnvironmentScope(entry.environmentId, AuthOrchestrationOperateScope);
  return canAnswer && entry.requestId !== null ? (
    <AnswerableBody entry={entry} />
  ) : (
    <OpenBody entry={entry} />
  );
}

function useHasAttachments({ environmentId, threadId }: WaitingThread) {
  const drafts = useAtomValue(
    questionAttachmentDraftsAtom(questionAttachmentDraftPrefix(environmentId, threadId)),
  );
  const preparing = useAtomValue(questionAttachmentPreparationAtom);
  return ({ requestId, questions }: ThreadPendingUserInput) =>
    questions.some((question) => {
      const key = questionAttachmentDraftKey(environmentId, threadId, requestId, question.id);
      return (drafts[key]?.attachments.length ?? 0) > 0 || (preparing[key] ?? 0) > 0;
    });
}

function AnswerableBody({ entry }: { readonly entry: WaitingThread }) {
  const messages = useMessages();
  const pending: PendingThreadRequests | null = useAtomValue(
    environmentThreadDetails.pendingRequestsAtom(
      scopeThreadRef(entry.environmentId, entry.threadId),
    ),
  );
  const answers = useAtomValue(waitingOnYou.answersAtom);
  const hasAttachments = useHasAttachments(entry);
  const card = waitingCard(entry, pending, {
    canAnswer: true,
    answeredKeys: new Set(
      answers.flatMap((answer) => (answer.status === "failed" ? [] : [answer.key])),
    ),
    hasAttachments,
  });
  if (card.type === "open") return <OpenBody entry={entry} />;
  if (card.type === "loading") {
    return (
      <AppText textRole="body" className="text-foreground-muted">
        <T>Loading the question…</T>
      </AppText>
    );
  }
  const requestKey = userInputDraftKey(entry.environmentId, entry.threadId, card.request.requestId);
  const error = answers.find((answer) => answer.key === requestKey)?.error ?? null;
  return (
    <>
      {card.type === "question" ? (
        <WaitingQuestion
          key={card.request.requestId}
          entry={entry}
          request={card.request}
          onSend={(answer) =>
            answerWaitingQuestion(messages, entry, card.request, answer, card.finishesThread)
          }
        />
      ) : (
        <PendingApprovalCard
          key={card.request.requestId}
          environmentId={entry.environmentId}
          canOperateThread
          approval={card.request}
          respondingApprovalId={null}
          onRespond={async (_requestId, decision) =>
            answerWaitingApproval(messages, entry, card.request, decision, card.finishesThread)
          }
        />
      )}
      {error !== null ? (
        <AppText
          accessibilityRole="alert"
          accessibilityLiveRegion="assertive"
          textRole="footnote"
          className="text-danger-foreground"
        >
          {error}
        </AppText>
      ) : null}
    </>
  );
}
