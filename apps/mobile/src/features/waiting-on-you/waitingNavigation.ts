import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { WaitingEntry } from "@t3tools/client-runtime/state/waiting-on-you";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { StackActions, type NavigationState } from "@react-navigation/native";

import { rootNavigationRef } from "../../lib/rootNavigation";
import { startOpeningEnvironmentThread } from "../../state/threads";
import { isThreadBelowList } from "./threadBelowList";

export function isThreadBelow(ref: ScopedThreadRef): boolean {
  const state = rootNavigationRef.getRootState() as NavigationState | undefined;
  return isThreadBelowList(state, ref);
}

/** A thread takes the list's place; picks open over it, so finishing them returns to the rest. */
export function openWaitingEntry(entry: WaitingEntry): void {
  const { environmentId, threadId } = entry;
  if (entry.type === "picks") {
    rootNavigationRef.navigate("PickBatch", { environmentId, threadId, batchId: entry.batchId });
    return;
  }
  startOpeningEnvironmentThread(environmentId, threadId);
  rootNavigationRef.dispatch(
    isThreadBelow(scopeThreadRef(environmentId, threadId))
      ? StackActions.pop()
      : StackActions.replace("Thread", { environmentId, threadId }),
  );
}
