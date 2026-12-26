import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  setTurnBookmarkRemoteTransport,
  type TurnBookmarkRemoteTransport,
} from "../turnBookmarkStore";

const turnBookmarksLive = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:turn-bookmarks:live",
  tag: WS_METHODS.turnBookmarksSubscribe,
  idleTtlMs: 30_000,
});

const turnBookmarksUpsert = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:turn-bookmarks:upsert",
  tag: WS_METHODS.turnBookmarksUpsert,
});

const turnBookmarksRemove = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:turn-bookmarks:remove",
  tag: WS_METHODS.turnBookmarksRemove,
});

const turnBookmarksClearThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:turn-bookmarks:clear-thread",
  tag: WS_METHODS.turnBookmarksClearThread,
});

const silentCommandReporter = {
  error: () => {},
  warn: () => {},
};

const webTurnBookmarkRemoteTransport: TurnBookmarkRemoteTransport = {
  subscribe: (threadRef, onSnapshot) =>
    appAtomRegistry.subscribe(
      turnBookmarksLive({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId },
      }),
      (result) => {
        if (AsyncResult.isSuccess(result)) {
          onSnapshot({
            revision: result.value.revision,
            bookmarks: result.value.bookmarks,
          });
        }
      },
      { immediate: true },
    ),
  upsert: async (threadRef, bookmarks, options) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      turnBookmarksUpsert,
      {
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          bookmarks,
          ...(options?.preserveExisting === true ? { preserveExisting: true } : {}),
        },
      },
      { label: "save turn bookmark" },
      silentCommandReporter,
    );
    return AsyncResult.isSuccess(result)
      ? { revision: result.value.revision, bookmarks: result.value.bookmarks }
      : null;
  },
  remove: async (threadRef, messageId) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      turnBookmarksRemove,
      {
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          messageId,
        },
      },
      { label: "remove turn bookmark" },
      silentCommandReporter,
    );
    return AsyncResult.isSuccess(result)
      ? { revision: result.value.revision, bookmarks: result.value.bookmarks }
      : null;
  },
  clearThread: async (threadRef) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      turnBookmarksClearThread,
      {
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
        },
      },
      { label: "clear thread turn bookmarks" },
      silentCommandReporter,
    );
    return AsyncResult.isSuccess(result)
      ? { revision: result.value.revision, bookmarks: result.value.bookmarks }
      : null;
  },
};

setTurnBookmarkRemoteTransport(webTurnBookmarkRemoteTransport);
