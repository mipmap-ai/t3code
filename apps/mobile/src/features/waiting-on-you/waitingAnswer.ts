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
  type WaitingThread,
} from "@t3tools/client-runtime/state/waiting-on-you";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { useMessages } from "gt-react-native";

import { scopedThreadKey } from "../../lib/scopedEntities";
import { appAtomRegistry } from "../../state/atom-registry";
import { readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { composerDraftsAtom } from "../../state/use-composer-drafts";
import { collectAnsweredRequestDrafts } from "../../state/use-selected-thread-requests";
import { waitingOnYou } from "../../state/waitingOnYou";
import { isThreadBelow } from "./waitingNavigation";

type Resolve = ReturnType<typeof useMessages>;

export function answerWaitingQuestion(
  resolve: Resolve,
  entry: WaitingThread,
  request: ThreadPendingUserInput,
  answers: Record<string, PendingUserInputAnswer>,
  finishesThread: boolean,
): void {
  const { environmentId, threadId } = entry;
  const { requestId } = request;
  const threadRef = scopeThreadRef(environmentId, threadId);
  const pick =
    appAtomRegistry.get(composerDraftsAtom)[scopedThreadKey(environmentId, threadId)]
      ?.modelSelection;
  const input = {
    threadId,
    requestId,
    answers,
    ...questionAnswerModel(request, readThreadShell(threadRef)?.modelSelection, pick),
  };
  waitingOnYou.hold(
    appAtomRegistry,
    { environmentId, threadId, requestId, title: entry.title, finishesThread },
    async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.respondToUserInput,
        { environmentId, input },
        { reportFailure: false },
      );
      if (result._tag === "Success") {
        collectAnsweredRequestDrafts(environmentId, threadId, requestId);
      }
      return waitingSendResult(result, resolve);
    },
    // The open thread's own card could answer the same request during a hold.
    { immediate: isThreadBelow(threadRef) },
  );
}

export function answerWaitingApproval(
  resolve: Resolve,
  entry: WaitingThread,
  { requestId }: ThreadPendingApproval,
  decision: ProviderApprovalDecision,
  finishesThread: boolean,
): void {
  const { environmentId, threadId } = entry;
  waitingOnYou.hold(
    appAtomRegistry,
    { environmentId, threadId, requestId, title: entry.title, finishesThread },
    async () =>
      waitingSendResult(
        await runAtomCommand(
          appAtomRegistry,
          threadEnvironment.respondToApproval,
          { environmentId, input: { threadId, requestId, decision } },
          { reportFailure: false },
        ),
        resolve,
      ),
    { immediate: isThreadBelow(scopeThreadRef(environmentId, threadId)) },
  );
}
