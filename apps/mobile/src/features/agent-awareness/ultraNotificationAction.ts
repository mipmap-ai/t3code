import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { resolveUltraNotificationReply } from "./ultraNotificationReply";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Notifications from "expo-notifications";
import { msg } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { savedPushPreferencesAtom } from "../../state/preferences";
import {
  questionAttachmentDraftKey,
  questionAttachmentPreparationAtom,
} from "../../state/question-attachments";
import { environmentSession } from "../../state/session";
import {
  threadRequestFocusAtom,
  userInputDraftsByRequestKeyAtom,
} from "../../state/thread-request-focus";
import {
  environmentThreadDetails,
  environmentThreads,
  threadEnvironment,
} from "../../state/threads";
import {
  composerDraftsAtom,
  composerDraftsLoadedAtom,
  ensureComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import type { UltraNotificationAction } from "./notificationPayload";
import { directPushBase } from "./ultraPushHttp";
import { isUltraPushProfile } from "./ultraPushProfile";

function readinessAtom(action: UltraNotificationAction) {
  const { target } = action;
  const { environmentId, threadId, requestId } = target;
  return Atom.make((get) => {
    const catalog = get(environmentCatalog.catalogValueAtom);
    if (!catalog.isReady) return "waiting";
    const entry = catalog.entries.get(environmentId);
    if (!entry?.enabled || entry.unsupportedReason !== undefined) return "blocked";
    const state = get(environmentCatalog.stateAtom(environmentId));
    if (!AsyncResult.isSuccess(state) || state.value.phase !== "connected") return "waiting";
    const prepared = Option.getOrNull(
      get(environmentSession.preparedConnectionValueAtom(environmentId)),
    );
    if (!prepared) return "waiting";
    if (
      prepared.environmentId !== environmentId ||
      prepared.target.environmentId !== environmentId ||
      !directPushBase(prepared)
    )
      return "blocked";
    const auth = get(environmentSession.sessionStateAtom(environmentId));
    if (!AsyncResult.isSuccess(auth) || auth.waiting) return "waiting";
    if (
      !auth.value.authenticated ||
      (auth.value.sessionMethod !== "dpop-access-token" &&
        auth.value.sessionMethod !== "bearer-access-token") ||
      !sessionGrantsScope(auth.value, AuthOrchestrationReadScope) ||
      !sessionGrantsScope(auth.value, AuthOrchestrationOperateScope)
    )
      return "blocked";
    const stateResult = get(environmentThreads.stateAtom(environmentId, threadId));
    if (!AsyncResult.isSuccess(stateResult)) return "waiting";
    if (stateResult.value.status === "deleted") return "stale";
    if (stateResult.value.status !== "live") return "waiting";
    const projection = Option.getOrNull(stateResult.value.data);
    if (!projection || projection.thread.id !== threadId || projection.thread.archivedAt !== null)
      return "stale";
    const pending = get(environmentThreadDetails.pendingRequestsAtom(target));
    if (!pending) return "waiting";
    const result = resolveUltraNotificationReply(action, pending);
    if (typeof result === "string") return result;
    const prefs = get(savedPushPreferencesAtom);
    if (!prefs || !get(composerDraftsLoadedAtom)) return "waiting";
    if (!prefs.enabled || !prefs.question) return "blocked";
    const draft = questionAttachmentDraftKey(environmentId, threadId, requestId, result.questionId);
    if (
      (get(questionAttachmentPreparationAtom)[draft] ?? 0) > 0 ||
      get(composerDraftsAtom)[draft]?.attachments.length ||
      get(userInputDraftsByRequestKeyAtom)[userInputDraftKey(environmentId, threadId, requestId)]
    )
      return "blocked";
    return result.command;
  });
}

function replyWarning() {
  Dialog.alert(m(msg("Could not confirm your reply. Check the thread before trying again.")));
}

// A cold start can restore a cached question before the paired environment reconnects.
// Only a live projection can authorize a reply, and no text goes into navigation state.
export function handleUltraNotificationAction(
  action: UltraNotificationAction,
  signal: AbortSignal,
) {
  if (signal.aborted || !isUltraPushProfile()) return;
  const { target, reply } = action;
  if (reply) ensureComposerDraftsLoaded();
  const readiness = readinessAtom(action);
  let finished = false;
  const stop = () => {
    finished = true;
    clearTimeout(timeout);
    unsubscribe();
    signal.removeEventListener("abort", stop);
  };
  const timeout = setTimeout(() => {
    stop();
    if (reply) replyWarning();
  }, 20_000);
  const check = () => {
    if (finished) return;
    const result = appAtomRegistry.get(readiness);
    if (result === "waiting") return;
    stop();
    if (result === "stale") {
      Dialog.alert(m(msg("This request is no longer pending.")));
      return;
    }
    if (result === "blocked") {
      if (reply) replyWarning();
      return;
    }
    appAtomRegistry.set(threadRequestFocusAtom, target);
    if (result === "review" || !reply) return;
    void runAtomCommand(appAtomRegistry, threadEnvironment.respondToUserInput, result, {
      signal,
      reportFailure: false,
      reportDefect: false,
    }).then(
      (outcome) => {
        if (outcome._tag === "Success") {
          void Notifications.dismissNotificationAsync(action.notificationId).catch(() => {});
        } else if (!signal.aborted) replyWarning();
      },
      () => {
        if (!signal.aborted) replyWarning();
      },
    );
  };
  const unsubscribe = appAtomRegistry.subscribe(readiness, check);
  signal.addEventListener("abort", stop, { once: true });
  check();
}
