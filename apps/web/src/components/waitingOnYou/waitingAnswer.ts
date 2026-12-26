import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { PendingUserInputAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  questionAnswerModel,
  type ThreadPendingApproval,
  type ThreadPendingUserInput,
} from "@t3tools/client-runtime/state/thread-requests";
import {
  waitingSendResult,
  type WaitingEntry,
  type WaitingThread,
} from "@t3tools/client-runtime/state/waiting-on-you";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { AnyRouter } from "@tanstack/react-router";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { useComposerDraftStore } from "../../composerDraftStore";
import type { MessageResolver } from "../../i18n/messages";
import { openSideThread } from "../../lib/sideChatPane";
import { answerContextRecords, projectPendingUserInputAnswer } from "../../pendingUserInput";
import { questionAttachmentDraftId } from "../../questionAttachments";
import {
  rightPanelHostRef,
  selectActiveRightPanelSurface,
  useRightPanelStore,
} from "../../rightPanelStore";
import { readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { waitingOnYou } from "../../state/waitingOnYou";
import { buildThreadRouteParams, resolveThreadRouteRef } from "../../threadRoutes";

interface AnswerContext {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly router: AnyRouter;
  readonly resolve: MessageResolver;
}

/** The open thread and the one beside it: their own composers could answer during a hold. */
export function threadsOnScreen(router: AnyRouter): ReadonlyArray<ScopedThreadRef> {
  const open = resolveThreadRouteRef(router.state.matches.at(-1)?.params ?? {});
  if (open === null) return [];
  const beside = selectActiveRightPanelSurface(
    useRightPanelStore.getState().byThreadKey,
    rightPanelHostRef(open),
  );
  return beside?.kind === "thread"
    ? [open, scopeThreadRef(open.environmentId, beside.threadId)]
    : [open];
}

function isOnScreen(router: AnyRouter, entry: WaitingThread): boolean {
  return threadsOnScreen(router).some(
    ({ environmentId, threadId }) =>
      environmentId === entry.environmentId && threadId === entry.threadId,
  );
}

export function answerWaitingQuestion(
  { registry, router, resolve }: AnswerContext,
  entry: WaitingThread,
  request: ThreadPendingUserInput,
  answers: Record<string, PendingUserInputAnswer>,
  finishesThread: boolean,
): void {
  const { environmentId, threadId } = entry;
  const { requestId } = request;
  const threadRef = scopeThreadRef(environmentId, threadId);
  const drafts = useComposerDraftStore.getState();
  const threadDraft = drafts.getComposerDraft(threadRef);
  const pick =
    threadDraft?.modelSelectionExplicit && threadDraft.activeProvider
      ? threadDraft.modelSelectionByProvider[threadDraft.activeProvider]
      : undefined;
  const input = {
    threadId,
    requestId,
    answers: Object.fromEntries(
      Object.entries(answers).map(([questionId, answer]) => [
        questionId,
        projectPendingUserInputAnswer(
          answer,
          answerContextRecords(
            drafts.getComposerDraft(
              questionAttachmentDraftId(environmentId, threadId, requestId, questionId),
            ),
            threadDraft,
          ),
        ),
      ]),
    ),
    ...questionAnswerModel(request, readThreadShell(threadRef)?.modelSelection, pick),
  };
  waitingOnYou.hold(
    registry,
    { environmentId, threadId, requestId, title: entry.title, finishesThread },
    async () =>
      waitingSendResult(
        await runAtomCommand(
          registry,
          threadEnvironment.respondToUserInput,
          { environmentId, input },
          { reportFailure: false },
        ),
        resolve,
      ),
    { immediate: isOnScreen(router, entry) },
  );
}

export function answerWaitingApproval(
  { registry, router, resolve }: AnswerContext,
  entry: WaitingThread,
  { requestId }: ThreadPendingApproval,
  decision: ProviderApprovalDecision,
  finishesThread: boolean,
): void {
  const { environmentId, threadId } = entry;
  waitingOnYou.hold(
    registry,
    { environmentId, threadId, requestId, title: entry.title, finishesThread },
    async () =>
      waitingSendResult(
        await runAtomCommand(
          registry,
          threadEnvironment.respondToApproval,
          { environmentId, input: { threadId, requestId, decision } },
          { reportFailure: false },
        ),
        resolve,
      ),
    { immediate: isOnScreen(router, entry) },
  );
}

export function openWaitingEntry(
  { registry, router }: Pick<AnswerContext, "registry" | "router">,
  entry: WaitingEntry,
): void {
  const { environmentId, threadId } = entry;
  if (entry.type === "picks") {
    void router.navigate({
      to: "/picks",
      search: { environmentId, threadId, batchId: entry.batchId },
    });
    return;
  }
  const navigate = (ref: ScopedThreadRef) =>
    void router.navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  const threadRef = scopeThreadRef(environmentId, threadId);
  waitingOnYou.flush(registry, threadRef);
  const parentId = entry.isChild ? readThreadShell(threadRef)?.lineage.parentThreadId : null;
  const panelRef = parentId == null ? null : scopeThreadRef(environmentId, parentId);
  const place = openSideThread({ threadRef, panelRef, intent: "primary", navigate });
  if (place === "panel" && panelRef !== null) navigate(panelRef);
}
