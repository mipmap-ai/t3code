import { portalActivity, type PortalActivity } from "@t3tools/client-runtime/bot-portal";
import { type EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";
import { type M, mSource, msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export type ThreadContentPresentation =
  | { readonly kind: "ready" }
  | { readonly kind: "loading" }
  | {
      readonly kind: "unavailable";
      readonly title: string;
      readonly detail: string;
    };

// Shared so the thread screen's props keep their identity across renders.
export const THREAD_CONTENT_READY: ThreadContentPresentation = { kind: "ready" };
const THREAD_CONTENT_LOADING: ThreadContentPresentation = { kind: "loading" };

export function projectThreadContentPresentation(
  input: {
    readonly hasDetail: boolean;
    readonly detailError: string | null;
    readonly detailDeleted: boolean;
    readonly connectionState: EnvironmentConnectionPhase;
    readonly resolve?: MessageResolver;
  },
  m: M = mSource,
): ThreadContentPresentation {
  const resolve = input.resolve ?? m;
  if (input.hasDetail) {
    return THREAD_CONTENT_READY;
  }
  if (input.detailDeleted) {
    return {
      kind: "unavailable",
      title: resolve(msg("Thread unavailable")),
      detail: resolve(msg("This thread was deleted or is no longer available.")),
    };
  }
  if (input.detailError !== null) {
    return {
      kind: "unavailable",
      title: resolve(msg("Could not load conversation")),
      detail: input.detailError,
    };
  }
  if (
    input.connectionState === "connected" ||
    input.connectionState === "connecting" ||
    input.connectionState === "reconnecting"
  ) {
    return THREAD_CONTENT_LOADING;
  }
  return {
    kind: "unavailable",
    title: resolve(msg("Messages not cached")),
    detail: resolve(msg("Reconnect this environment to load the conversation.")),
  };
}

export function threadSyncStatusLabel(
  status: EnvironmentThreadStatus,
  presentation: ThreadContentPresentation["kind"],
  hasError: boolean,
  resolve: MessageResolver = mSource,
): string | null {
  if (status !== "empty" && status !== "cached" && status !== "synchronizing") return null;
  if (presentation === "ready") {
    return hasError ? resolve(msg("Could not sync messages")) : resolve(msg("Syncing messages…"));
  }
  return presentation === "loading" ? resolve(msg("Loading messages…")) : null;
}

/**
 * The thread's messages have not arrived yet, so an empty feed means "loading", not "no messages".
 * Ends with the connection or an error, so it cannot spin forever.
 */
export function threadMessagesPending(input: {
  readonly presentation: ThreadContentPresentation["kind"];
  readonly status: EnvironmentThreadStatus;
  readonly hasError: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
}): boolean {
  if (input.presentation !== "ready") return input.presentation === "loading";
  if (input.hasError) return false;
  if (input.status === "empty" || input.status === "synchronizing") return true;
  return (
    input.status === "cached" &&
    (input.connectionState === "connected" ||
      input.connectionState === "connecting" ||
      input.connectionState === "reconnecting")
  );
}

/**
 * A Bot's portal state. Until the thread's messages load, its requests and latest item are unknown:
 * the shell's pending request says whether it waits on the user, and no item is not "starting".
 */
export function threadPortalActivity(input: {
  readonly messagesPending: boolean;
  readonly working: boolean;
  readonly waiting: boolean;
  readonly waitingForCapacity?: boolean;
  readonly shellRequestPending: boolean;
  readonly cue: Parameters<typeof portalActivity>[2];
}): PortalActivity {
  if (!input.messagesPending)
    return portalActivity(input.working, input.waiting, input.cue, input.waitingForCapacity);
  if (input.waiting || input.shellRequestPending) return "waiting";
  if (input.waitingForCapacity) return "queue";
  if (!input.working) return "idle";
  return input.cue ? portalActivity(true, false, input.cue) : "working";
}

/**
 * Android's entering fade starts the approval or question panel transparent and stretches under
 * load, leaving a blank gap after the composer has already switched to it. Show it at once there.
 */
export function pendingRequestPanelAnimatesIn(platform: string): boolean {
  return platform !== "android";
}
