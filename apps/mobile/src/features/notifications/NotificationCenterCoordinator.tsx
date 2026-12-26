import { StackActions } from "@react-navigation/native";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useEffect } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { appAtomRegistry } from "../../state/atom-registry";
import { picksEnvironment } from "../../state/picks";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells, startOpeningEnvironmentThread } from "../../state/threads";
import {
  buildNotificationCenterItemId,
  closeNotificationCenter,
  hydrateNotificationCenter,
  markStoredGuideNotificationsRead,
  markStoredNotificationRead,
  markStoredPickBatchNotificationsRead,
  markStoredThreadNotificationsRead,
  type NotificationCategory,
  type NotificationCenterItem,
  type NotificationChildThread,
  parseActiveNotificationPath,
  recordNotificationCenterItem,
} from "./notificationCenter";

type DerivedThreadStatus =
  | "approval"
  | "input"
  | "request"
  | "limited"
  | "failed"
  | "working"
  | "waiting"
  | "preparing"
  | "ready";

interface ObservedThreadState {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: DerivedThreadStatus;
  readonly attention: string | null;
  readonly completed: boolean;
  readonly completedAt: number | null;
}

let activeThreadRef: { readonly environmentId: string; readonly threadId: string } | null = null;
let activePickBatchRef: { readonly environmentId: string; readonly batchId: string } | null = null;

/** Called from App.tsx when root navigation state changes. */
export function setNotificationCenterActivePathname(pathname: string): void {
  const parsed = parseActiveNotificationPath(pathname);
  activeThreadRef = parsed.thread;
  activePickBatchRef = parsed.pickBatch;
  const nowIso = new Date().toISOString();
  if (parsed.thread !== null) {
    markStoredThreadNotificationsRead(
      EnvironmentId.make(parsed.thread.environmentId),
      ThreadId.make(parsed.thread.threadId),
      nowIso,
    );
  }
  if (parsed.pickBatch !== null) {
    markStoredPickBatchNotificationsRead(
      EnvironmentId.make(parsed.pickBatch.environmentId),
      TurnItemId.make(parsed.pickBatch.batchId),
      nowIso,
    );
  }
}

function resolveThreadStatus(thread: EnvironmentThreadShell): DerivedThreadStatus {
  if (thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval") {
    return "approval";
  }
  if (thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input") {
    return "input";
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return "request";
  }
  if (thread.runtime?.status === "running" && thread.blockedOnThreadWait === true) {
    return "waiting";
  }
  if (thread.runtime?.status === "preparing") {
    return "preparing";
  }
  if (
    thread.runtime !== null &&
    ["queued", "starting", "running", "waiting"].includes(thread.runtime.status)
  ) {
    return "working";
  }
  if (thread.runtime?.status === "idle") {
    return "waiting";
  }
  if (thread.runtime?.status === "failed") {
    return thread.runtime.lastErrorClass === "usage_limit" ? "limited" : "failed";
  }
  if (thread.latestRun?.status === "failed") {
    return "failed";
  }
  return "ready";
}

function categoryForStatus(
  kind: "completion" | "attention",
  status: DerivedThreadStatus,
): NotificationCategory {
  if (kind === "completion") return "completion";
  switch (status) {
    case "approval":
      return "approval";
    case "limited":
      return "limited";
    case "failed":
      return "failed";
    case "request":
      return "request";
    default:
      return "input";
  }
}

function isSnoozedNow(thread: EnvironmentThreadShell, nowIso: string): boolean {
  return effectiveSnoozed(thread, { now: nowIso });
}

export function openNotificationCenterTarget(
  item: NotificationCenterItem,
  options?: { readonly closeAfterSelect?: boolean },
): void {
  const nowIso = new Date().toISOString();
  markStoredNotificationRead(item.id, nowIso);
  if (options?.closeAfterSelect !== false) {
    closeNotificationCenter();
  }

  if (item.target?.kind === "picks" && item.threadId !== null) {
    const batchId = item.target.batchId;
    const threadId = item.threadId;
    markStoredPickBatchNotificationsRead(item.environmentId, batchId, nowIso);
    whenRootNavigationReady(() => {
      rootNavigationRef.navigate("PickBatch", {
        environmentId: item.environmentId,
        threadId,
        batchId,
      });
    });
    return;
  }

  if (item.target?.kind === "pull-request-guide") {
    const { runKey, repository, number } = item.target;
    markStoredGuideNotificationsRead(item.environmentId, runKey, nowIso);
    whenRootNavigationReady(() => {
      rootNavigationRef.dispatch(
        StackActions.push("PullRequest", {
          environmentId: item.environmentId,
          projectId: item.projectId,
          repository,
          number,
        }),
      );
    });
    return;
  }

  if (item.threadId === null) return;
  const targetRef =
    item.target?.kind === "thread" && item.target.childThread !== null
      ? {
          environmentId: item.target.childThread.environmentId,
          threadId: item.target.childThread.threadId,
        }
      : { environmentId: item.environmentId, threadId: item.threadId };

  markStoredThreadNotificationsRead(item.environmentId, item.threadId, nowIso);
  startOpeningEnvironmentThread(targetRef.environmentId, targetRef.threadId);
  whenRootNavigationReady(() => {
    rootNavigationRef.dispatch(
      StackActions.push("Thread", {
        environmentId: targetRef.environmentId,
        threadId: targetRef.threadId,
      }),
    );
  });
}

function startMobileNotificationCenterCoordinator(): () => void {
  void hydrateNotificationCenter();

  const startedAt = Date.now();
  const watchedEnvs = new Map<EnvironmentId, () => void>();

  const watchEnvironment = (environmentId: EnvironmentId): (() => void) => {
    let previousThreads: Map<ThreadId, ObservedThreadState> | null = null;
    let reconnecting = false;
    let latestRawThreads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const knownPickBatchIds = new Set<TurnItemId>();
    let picksBaselineLoaded = false;

    const observeThreads = (rawThreads: ReadonlyArray<OrchestrationV2ThreadShell>) => {
      const subagentRequests = appAtomRegistry.get(
        environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      );
      const delegatedUnderParent = appAtomRegistry.get(
        environmentThreadShells.delegatedUnderParentAtom,
      );
      const nowIso = new Date().toISOString();
      const nextMap = new Map<ThreadId, ObservedThreadState>();

      for (const rawThread of rawThreads) {
        if (
          isShownUnderParent(
            { environmentId, threadId: rawThread.id },
            rawThread.lineage,
            delegatedUnderParent,
          )
        ) {
          continue;
        }
        const prior = previousThreads?.get(rawThread.id);
        const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
        if (
          !reconnecting &&
          prior !== undefined &&
          prior.raw === rawThread &&
          prior.subagentRequest === subagentRequest
        ) {
          nextMap.set(rawThread.id, prior);
          continue;
        }
        const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
        const status = resolveThreadStatus(thread);
        const needsAttention =
          status === "approval" ||
          status === "input" ||
          status === "request" ||
          status === "limited" ||
          status === "failed";
        const attention = needsAttention ? `${thread.latestRun?.runId ?? ""}:${status}` : null;
        const completed =
          status === "ready" &&
          thread.latestRun?.status === "completed" &&
          !monitorHoldsWakeCompletion(rawThread);
        const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
        const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;

        const nextState: ObservedThreadState = {
          raw: rawThread,
          subagentRequest,
          thread,
          status,
          attention,
          completed,
          completedAt,
        };
        nextMap.set(rawThread.id, nextState);

        // Skip initial hydration snapshot so existing threads do not spam notifications.
        if (previousThreads === null || reconnecting) continue;
        if (thread.archivedAt !== null || rawThread.latestRunStopRequested === true) continue;
        if (isSnoozedNow(thread, nowIso)) continue;

        const viewingThread =
          activeThreadRef?.environmentId === environmentId &&
          activeThreadRef.threadId === thread.id;
        if (viewingThread) continue;

        const attentionTransition = attention !== null && attention !== prior?.attention;
        const completionTransition =
          completed &&
          prior !== undefined &&
          (!prior.completed || (completedAt !== null && completedAt !== prior.completedAt));

        if (!attentionTransition && !completionTransition) continue;

        const kind: "completion" | "attention" = attentionTransition ? "attention" : "completion";
        const askingChildRaw =
          subagentRequest !== null
            ? (rawThreads.find((candidate) => {
                if (candidate.lineage?.parentThreadId !== thread.id) return false;
                if (Reflect.get(candidate.lineage, "hidden") === true) return false;
                const presented = presentThreadShell(environmentId, candidate);
                return presented.hasPendingApprovals || presented.hasPendingUserInput;
              }) ?? null)
            : null;
        const childThread: NotificationChildThread | null =
          askingChildRaw === null
            ? null
            : {
                environmentId,
                threadId: askingChildRaw.id,
                title: askingChildRaw.title,
                sideChat: askingChildRaw.lineage?.sideChat === true,
              };

        recordNotificationCenterItem({
          id: buildNotificationCenterItemId({
            environmentId,
            threadId: thread.id,
            kind,
            attention,
            latestRunId: thread.latestRun?.runId,
            completedAt,
            createdAt: nowIso,
          }),
          environmentId,
          threadId: thread.id,
          projectId: thread.projectId,
          threadTitle: thread.title,
          category: categoryForStatus(kind, status),
          createdAt: nowIso,
          readAt: null,
          target: {
            kind: "thread",
            runId: askingChildRaw?.latestRunId ?? thread.latestRun?.runId ?? null,
            childThread,
          },
        });
      }

      reconnecting = false;
      previousThreads = nextMap;
    };

    const unsubscribeShell = appAtomRegistry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        latestRawThreads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (latestRawThreads !== null) {
          observeThreads(latestRawThreads);
        } else if (previousThreads !== null) {
          reconnecting = true;
        }
      },
      { immediate: true },
    );

    const reobserve = () => {
      if (latestRawThreads !== null) observeThreads(latestRawThreads);
    };

    const unsubscribeSubagent = appAtomRegistry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = appAtomRegistry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );

    // Observe Picks batches for this environment.
    const picksListAtom = picksEnvironment.list({ environmentId, input: {} });
    const unsubscribePicks = appAtomRegistry.subscribe(
      picksListAtom,
      (result) => {
        const value = AsyncResult.getOrElse(result, () => null);
        if (value === null) return;
        const batches = value.batches;
        const currentIds = new Set(batches.map((b) => b.batchId));
        const nowIso = new Date().toISOString();
        for (const previousId of knownPickBatchIds) {
          if (!currentIds.has(previousId)) {
            knownPickBatchIds.delete(previousId);
            markStoredPickBatchNotificationsRead(environmentId, previousId, nowIso);
          }
        }
        const shell = appAtomRegistry.get(environmentShell.stateValueAtom(environmentId));
        const threads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;

        for (const batch of batches) {
          if (knownPickBatchIds.has(batch.batchId)) continue;
          const createdMs = DateTime.toEpochMillis(batch.createdAt);
          if (!picksBaselineLoaded && createdMs < startedAt) {
            knownPickBatchIds.add(batch.batchId);
            continue;
          }
          const askingThread = threads?.find((thread) => thread.id === batch.threadId);
          if (!askingThread || Reflect.get(askingThread.lineage, "hidden") === true) continue;
          knownPickBatchIds.add(batch.batchId);
          const viewingBatch =
            activePickBatchRef?.environmentId === environmentId &&
            activePickBatchRef.batchId === batch.batchId;
          if (viewingBatch) continue;
          recordNotificationCenterItem({
            id: `${environmentId}:picks:${batch.batchId}`,
            environmentId,
            threadId: batch.threadId,
            projectId: askingThread.projectId,
            threadTitle: askingThread.title,
            category: "picks",
            createdAt: DateTime.formatIso(batch.createdAt),
            readAt: null,
            target: {
              kind: "picks",
              batchId: batch.batchId,
              batchTitle: batch.title,
              firstPrompt: batch.firstPrompt,
            },
          });
        }
        picksBaselineLoaded = true;
      },
      { immediate: true },
    );

    return () => {
      unsubscribeShell();
      unsubscribeSubagent();
      unsubscribeDelegated();
      unsubscribePicks();
    };
  };

  const syncEnvironments = () => {
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    const activeIds = new Set<EnvironmentId>();
    for (const [envId, entry] of catalog.entries) {
      if (entry.enabled !== false) {
        activeIds.add(envId);
      }
    }
    for (const [envId, dispose] of watchedEnvs) {
      if (!activeIds.has(envId)) {
        dispose();
        watchedEnvs.delete(envId);
      }
    }
    for (const envId of activeIds) {
      if (!watchedEnvs.has(envId)) {
        watchedEnvs.set(envId, watchEnvironment(envId));
      }
    }
  };

  const unsubscribeCatalog = appAtomRegistry.subscribe(
    environmentCatalog.catalogValueAtom,
    syncEnvironments,
    { immediate: true },
  );

  return () => {
    unsubscribeCatalog();
    for (const dispose of watchedEnvs.values()) dispose();
    watchedEnvs.clear();
  };
}

export function NotificationCenterCoordinator() {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to connected environment shells and picks batches for the app's lifetime
  useEffect(() => startMobileNotificationCenterCoordinator(), []);
  return null;
}
