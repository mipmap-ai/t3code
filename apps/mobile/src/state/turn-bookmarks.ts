import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { IsoDateTime, type MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { TurnBookmarkRecord, TurnBookmarksSnapshot } from "@t3tools/contracts/turnBookmarks";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useCallback, useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import {
  buildMobileTurnBookmarkRecord,
  sortMobileTurnBookmarks,
} from "../features/supernova/mobileTurnBookmarks.logic";
import { useAtomCommand } from "./use-atom-command";

const turnBookmarksLive = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "mobile:turn-bookmarks:live",
  tag: WS_METHODS.turnBookmarksSubscribe,
  idleTtlMs: 30_000,
});

const turnBookmarksUpsert = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:turn-bookmarks:upsert",
  tag: WS_METHODS.turnBookmarksUpsert,
});

const turnBookmarksRemove = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:turn-bookmarks:remove",
  tag: WS_METHODS.turnBookmarksRemove,
});

const turnBookmarksClearThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "mobile:turn-bookmarks:clear-thread",
  tag: WS_METHODS.turnBookmarksClearThread,
});

const emptyTurnBookmarksAtom = Atom.make(
  AsyncResult.initial<TurnBookmarksSnapshot, never>(false),
).pipe(Atom.keepAlive, Atom.withLabel("mobile:turn-bookmarks:empty"));

const EMPTY_BOOKMARKS: ReadonlyArray<TurnBookmarkRecord> = [];

export function useMobileThreadTurnBookmarks(threadRef: ScopedThreadRef | null) {
  const subscriptionAtom = useMemo<
    Atom.Atom<AsyncResult.AsyncResult<TurnBookmarksSnapshot, unknown>>
  >(
    () =>
      threadRef
        ? turnBookmarksLive({
            environmentId: threadRef.environmentId,
            input: { threadId: threadRef.threadId },
          })
        : emptyTurnBookmarksAtom,
    [threadRef],
  );
  const result = useAtomValue(subscriptionAtom);

  const bookmarks = useMemo(() => {
    if (!threadRef || !AsyncResult.isSuccess(result)) return EMPTY_BOOKMARKS;
    return sortMobileTurnBookmarks(result.value.bookmarks);
  }, [threadRef, result]);

  const bookmarkedIds = useMemo(
    () => new Set<MessageId>(bookmarks.map((bookmark) => bookmark.messageId)),
    [bookmarks],
  );

  const upsertCommand = useAtomCommand(turnBookmarksUpsert, { reportFailure: true });
  const removeCommand = useAtomCommand(turnBookmarksRemove, { reportFailure: true });
  const clearCommand = useAtomCommand(turnBookmarksClearThread, { reportFailure: true });

  const toggleBookmark = useCallback(
    async (input: {
      readonly messageId: MessageId;
      readonly userPrompt?: string | null;
      readonly assistantPreview?: string | null;
    }) => {
      if (!threadRef) return;
      if (bookmarkedIds.has(input.messageId)) {
        await removeCommand({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, messageId: input.messageId },
        });
      } else {
        const record = buildMobileTurnBookmarkRecord({
          messageId: input.messageId,
          userPrompt: input.userPrompt,
          assistantPreview: input.assistantPreview,
          now: IsoDateTime.make(new Date().toISOString()),
        });
        await upsertCommand({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, bookmarks: [record] },
        });
      }
    },
    [threadRef, bookmarkedIds, removeCommand, upsertCommand],
  );

  const removeBookmark = useCallback(
    async (messageId: MessageId) => {
      if (!threadRef) return;
      await removeCommand({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, messageId },
      });
    },
    [threadRef, removeCommand],
  );

  const clearBookmarks = useCallback(async () => {
    if (!threadRef) return;
    await clearCommand({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    });
  }, [threadRef, clearCommand]);

  return {
    bookmarks,
    bookmarkedIds,
    toggleBookmark,
    removeBookmark,
    clearBookmarks,
  };
}
