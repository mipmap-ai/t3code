import { provideAtomRuntime, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { userInputDraftKey } from "@t3tools/client-runtime/state/thread-requests";
import { resolveUltraNotificationReply } from "./ultraNotificationReply";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import * as Effect from "effect/Effect";
import { connectionAtomRuntime } from "../../connection/runtime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as Notifications from "expo-notifications";
import { getMessages, msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";
import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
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
import type {
  BotPushActionIntent,
  UltraNotificationAction,
  OutcomeRecheck,
} from "./notificationPayload";
import { directPushBase, requestBotPushAction, requestRecheck } from "./ultraPushHttp";
import { isUltraPushProfile } from "./ultraPushProfile";

function connectionReadiness({
  environmentId,
  threadId,
}: UltraNotificationAction["target"] | OutcomeRecheck | BotPushActionIntent) {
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
    return prepared;
  });
}

function readinessAtom(action: UltraNotificationAction) {
  const { target } = action;
  const { environmentId, threadId, requestId } = target;
  const ready = connectionReadiness(target);
  return Atom.make((get) => {
    const connection = get(ready);
    if (typeof connection === "string") return connection;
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

function alertMessage(message: Parameters<MessageResolver>[0]) {
  void getMessages().then((m) => Dialog.alert(m(message)));
}

function replyWarning() {
  alertMessage(msg("Could not confirm your reply. Check the thread before trying again."));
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
      alertMessage(msg("This request is no longer pending."));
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

export function handleOutcomeRecheck(input: OutcomeRecheck, signal: AbortSignal) {
  if (signal.aborted || !isUltraPushProfile()) return;
  const connection = connectionReadiness(input);
  const readiness = Atom.make((get) => {
    const prefs = get(savedPushPreferencesAtom);
    if (!prefs) return "waiting";
    if (!prefs.enabled || !(input.kind === "completed" ? prefs.completion : prefs.failure))
      return "blocked";
    return get(connection);
  });
  const warn = () => {
    if (!signal.aborted)
      alertMessage(msg("Could not start the check. Open the thread to review it."));
  };
  let finished = false;
  const stop = () => {
    finished = true;
    unsubscribe();
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  };
  const timer = setTimeout(() => {
    stop();
    warn();
  }, 20000);
  const check = () => {
    if (finished) return;
    const prepared = appAtomRegistry.get(readiness);
    if (prepared === "waiting") return;
    stop();
    if (typeof prepared === "string") return warn();
    void requestRecheck(prepared, input.threadId, input.runId)
      .pipe(provideAtomRuntime(appAtomRegistry, connectionAtomRuntime), (effect) =>
        Effect.runPromise(effect, { signal }),
      )
      .then((ok) => {
        if (!ok) warn();
      }, warn);
  };
  const unsubscribe = appAtomRegistry.subscribe(readiness, check);
  signal.addEventListener("abort", stop, { once: true });
  check();
}

export function handleBotPushAction(input: BotPushActionIntent, signal: AbortSignal) {
  if (signal.aborted || !isUltraPushProfile()) return;
  const connection = connectionReadiness(input);
  const readiness = Atom.make((get) => {
    const prefs = get(savedPushPreferencesAtom);
    if (!prefs) return "waiting";
    if (!prefs.enabled || !prefs.failure) return "blocked";
    return get(connection);
  });
  const warn = () => {
    if (!signal.aborted)
      alertMessage(msg("Could not run that bot action. Open the thread to review it."));
  };
  let finished = false;
  const stop = () => {
    finished = true;
    unsubscribe();
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  };
  const timer = setTimeout(() => {
    stop();
    warn();
  }, 20000);
  const check = () => {
    if (finished) return;
    const prepared = appAtomRegistry.get(readiness);
    if (prepared === "waiting") return;
    stop();
    if (typeof prepared === "string") return warn();
    void requestBotPushAction(prepared, {
      threadId: input.threadId,
      botId: input.botId,
      action: input.action,
      eventId: input.eventId,
    })
      .pipe(provideAtomRuntime(appAtomRegistry, connectionAtomRuntime), (effect) =>
        Effect.runPromise(effect, { signal }),
      )
      .then((ok) => {
        if (!ok) warn();
      }, warn);
  };
  const unsubscribe = appAtomRegistry.subscribe(readiness, check);
  signal.addEventListener("abort", stop, { once: true });
  check();
}
