import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_QUESTION,
  userInputDraftKey,
  type PendingThreadRequests,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  waitingCard,
  type WaitingEntry,
  type WaitingThread,
} from "@t3tools/client-runtime/state/waiting-on-you";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { useContext } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useNowMinute } from "../../hooks/useNowMinute";
import { cn } from "../../lib/utils";
import {
  questionAttachmentDraftId,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { waitingOnYou } from "../../state/waitingOnYou";
import { textDirection } from "../../textDirection";
import { ApprovalText } from "../chat/ApprovalText";
import { ComposerPendingApprovalActions } from "../chat/ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "../chat/PushHooksApprovalDetails";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button, InlineButton } from "../ui/button";
import { answerWaitingApproval, answerWaitingQuestion, openWaitingEntry } from "./waitingAnswer";
import { WaitingHeading, WaitingQuestion, type WaitingLayout } from "./WaitingQuestion";

interface WaitingCardProps {
  readonly entry: WaitingEntry;
  readonly layout: WaitingLayout;
  /** Runs a change that replaces what the card shows, then puts focus back in the list. */
  readonly onChange: (change: () => void) => void;
  readonly onOpened: () => void;
}

export function WaitingCard({ entry, layout, onChange, onOpened }: WaitingCardProps) {
  const registry = useContext(RegistryContext);
  const router = useRouter();
  const open = () => {
    openWaitingEntry({ registry, router }, entry);
    onOpened();
  };
  return (
    <div className={cn("flex flex-col", layout === "page" ? "gap-4" : "gap-2")}>
      <WaitingMeta entry={entry} onOpen={open} />
      {entry.type === "picks" ? (
        <>
          <WaitingHeading
            text={entry.prompt}
            layout={layout}
            threadRef={scopeThreadRef(entry.environmentId, entry.threadId)}
          />
          <OpenButton layout={layout} onClick={open}>
            <T>Open picks</T>
          </OpenButton>
        </>
      ) : (
        <WaitingThreadBody entry={entry} layout={layout} onChange={onChange} onOpen={open} />
      )}
    </div>
  );
}

function WaitingMeta({
  entry,
  onOpen,
}: {
  readonly entry: WaitingEntry;
  readonly onOpen: () => void;
}) {
  const messages = useMessages();
  const nowMinute = useNowMinute();
  const picksThread = useQuietThreadShell(
    entry.type === "picks" ? scopeThreadRef(entry.environmentId, entry.threadId) : null,
  );
  const projectId = entry.type === "picks" ? picksThread?.projectId : entry.projectId;
  const project = useProject(
    projectId == null ? null : scopeProjectRef(entry.environmentId, projectId),
  );
  const machine = useEnvironment(entry.environmentId)?.label;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
      <div className="flex min-w-0 items-center gap-1.5">
        {project ? (
          <>
            <ProjectFavicon project={project} className="size-3 shrink-0" />
            <span className="truncate">{project.title}</span>
          </>
        ) : null}
        {project && machine ? <span aria-hidden>·</span> : null}
        {machine ? <span className="truncate">{machine}</span> : null}
        <span className="ms-auto shrink-0 tabular-nums">
          {formatRelativeTimeLabel(
            new Date(entry.askedAt).toISOString(),
            messages,
            Date.parse(`${nowMinute}:59.999Z`),
          )}
        </span>
      </div>
      <InlineButton tone="muted" className="min-w-0 shrink self-start" onClick={onOpen}>
        <span className="truncate" dir={textDirection(entry.title)}>
          {entry.title}
        </span>
      </InlineButton>
    </div>
  );
}

function OpenButton({
  layout,
  onClick,
  children,
}: {
  readonly layout: WaitingLayout;
  readonly onClick: () => void;
  readonly children: React.ReactNode;
}) {
  return (
    <Button
      size={layout === "page" ? "default" : "sm"}
      variant="outline"
      className={layout === "page" ? undefined : "self-start"}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

function OpenBody({
  layout,
  onOpen,
}: {
  readonly layout: WaitingLayout;
  readonly onOpen: () => void;
}) {
  return (
    <>
      <p className={cn("text-muted-foreground", layout === "page" ? "text-base" : "text-sm")}>
        <T>Answer this one in its thread.</T>
      </p>
      <OpenButton layout={layout} onClick={onOpen}>
        <T>Open thread</T>
      </OpenButton>
    </>
  );
}

interface ThreadBodyProps {
  readonly entry: WaitingThread;
  readonly layout: WaitingLayout;
  readonly onChange: (change: () => void) => void;
  readonly onOpen: () => void;
}

function WaitingThreadBody(props: ThreadBodyProps) {
  const canAnswer = useEnvironmentScope(props.entry.environmentId, AuthOrchestrationOperateScope);
  if (!canAnswer || props.entry.requestId === null) {
    return <OpenBody layout={props.layout} onOpen={props.onOpen} />;
  }
  return <AnswerableBody {...props} />;
}

/** The questions that carry files, as one string so the store hooks compare it by value. */
function useQuestionsWithFiles(
  entry: WaitingThread,
  pending: PendingThreadRequests | null,
): ReadonlySet<string> {
  const keys = (pending?.userInputs ?? []).flatMap((request) =>
    request.questions.map((question) => ({
      requestId: request.requestId,
      draftId: questionAttachmentDraftId(
        entry.environmentId,
        entry.threadId,
        request.requestId,
        question.id,
      ),
    })),
  );
  const attached = useComposerDraftStore((state) =>
    JSON.stringify(
      keys.flatMap(({ requestId, draftId }) => {
        const draft = state.draftsByThreadKey[draftId];
        return draft && draft.images.length + draft.files.length > 0 ? [requestId] : [];
      }),
    ),
  );
  const preparing = useQuestionAttachmentPreparation((state) =>
    JSON.stringify(
      keys.flatMap(({ requestId, draftId }) =>
        (state.counts[draftId] ?? 0) > 0 ? [requestId] : [],
      ),
    ),
  );
  return new Set<string>([...JSON.parse(attached), ...JSON.parse(preparing)]);
}

function AnswerableBody({ entry, layout, onChange, onOpen }: ThreadBodyProps) {
  const registry = useContext(RegistryContext);
  const router = useRouter();
  const messages = useMessages();
  const pending = useAtomValue(
    environmentThreadDetails.pendingRequestsAtom(
      scopeThreadRef(entry.environmentId, entry.threadId),
    ),
  );
  const answers = useAtomValue(waitingOnYou.answersAtom);
  const withFiles = useQuestionsWithFiles(entry, pending);
  const card = waitingCard(entry, pending, {
    canAnswer: true,
    answeredKeys: new Set(
      answers.flatMap((answer) => (answer.status === "failed" ? [] : [answer.key])),
    ),
    hasAttachments: ({ requestId }) => withFiles.has(requestId),
  });
  if (card.type === "open") return <OpenBody layout={layout} onOpen={onOpen} />;
  if (card.type === "loading") {
    return (
      <p className="text-sm text-muted-foreground">
        <T>Loading the question…</T>
      </p>
    );
  }
  const context = { registry, router, resolve: messages };
  const requestKey = userInputDraftKey(entry.environmentId, entry.threadId, card.request.requestId);
  const error = answers.find((answer) => answer.key === requestKey)?.error ?? null;
  return (
    <>
      {card.type === "question" ? (
        <WaitingQuestion
          key={card.request.requestId}
          entry={entry}
          request={card.request}
          layout={layout}
          onStep={onChange}
          onSend={(answer) =>
            onChange(() =>
              answerWaitingQuestion(context, entry, card.request, answer, card.finishesThread),
            )
          }
        />
      ) : (
        <WaitingApproval
          key={card.request.requestId}
          entry={entry}
          approval={card.request}
          layout={layout}
          onDecide={(decision) =>
            onChange(() =>
              answerWaitingApproval(context, entry, card.request, decision, card.finishesThread),
            )
          }
        />
      )}
      {error !== null ? (
        <p role="alert" className="text-sm text-destructive wrap-anywhere">
          {error}
        </p>
      ) : null}
    </>
  );
}

function WaitingApproval({
  entry,
  approval,
  layout,
  onDecide,
}: {
  readonly entry: WaitingThread;
  readonly approval: ThreadPendingApproval;
  readonly layout: WaitingLayout;
  readonly onDecide: (decision: ProviderApprovalDecision) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { pushHooks, fullAccessOverride } = approval;
  return (
    <div className={cn("flex flex-col gap-2", layout === "page" ? "text-sm" : "text-xs")}>
      <h3
        className={cn(
          "font-semibold text-foreground",
          layout === "page" ? "text-2xl leading-tight" : "text-sm",
        )}
      >
        {pushHooks ? messages(PUSH_HOOKS_APPROVAL_QUESTION) : gt`Approval needed`}
      </h3>
      {pushHooks ? (
        <PushHooksApprovalDetails pushHooks={pushHooks} />
      ) : (
        <ApprovalText text={approval.detail || approval.requestKind} />
      )}
      {approval.appName ? <p className="text-muted-foreground">{approval.appName}</p> : null}
      {approval.reason ? <p className="text-muted-foreground">{approval.reason}</p> : null}
      {fullAccessOverride ? (
        <p className="text-muted-foreground">
          {fullAccessOverrideExplanation(fullAccessOverride, messages)}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <ComposerPendingApprovalActions
          environmentId={entry.environmentId}
          requestId={approval.requestId}
          isResponding={false}
          canRespond
          options={approval.options}
          onRespondToApproval={async (_requestId, decision) => onDecide(decision)}
        />
      </div>
    </div>
  );
}
