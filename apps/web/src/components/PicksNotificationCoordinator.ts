import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

import {
  markStoredPickBatchNotificationsRead,
  recordNotificationCenterItem,
} from "../notificationCenter";
import { environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";

interface ObservedPickBatch {
  readonly threadId: ThreadId;
  readonly batchId: TurnItemId;
  readonly title: string;
  readonly threadTitle: string;
  readonly firstPrompt: string;
  readonly createdAt: DateTime.Utc;
}

interface PicksEnvironmentAtoms {
  readonly list: (args: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<
    AsyncResult.AsyncResult<{ readonly batches: ReadonlyArray<ObservedPickBatch> }, unknown>
  >;
}

const optionalPicksModules = import.meta.glob<{
  readonly picksEnvironment?: PicksEnvironmentAtoms;
}>("../state/picks.ts");

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeTurnItemId = Schema.decodeUnknownOption(TurnItemId);

function activePickBatchRoute(
  router: AnyRouter,
): { readonly environmentId: EnvironmentId; readonly batchId: TurnItemId } | null {
  if (router.state.location.pathname !== "/picks") return null;
  const search: Record<string, unknown> = router.state.location.search;
  const environmentId = Option.getOrUndefined(decodeEnvironmentId(search.environmentId));
  const batchId = Option.getOrUndefined(decodeTurnItemId(search.batchId));
  if (environmentId === undefined || batchId === undefined) return null;
  return { environmentId, batchId };
}

/**
 * Observes open Picks batches across connected environments when the Picks patch is installed,
 * adds newly requested batches to the Notification Center, and marks them read when viewed or closed.
 */
export function startPicksNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const loader = optionalPicksModules["../state/picks.ts"];
  if (!loader) return () => {};

  const startedAt = Date.now();
  const watched = new Map<EnvironmentId, () => void>();
  let disposed = false;
  let picksAtoms: PicksEnvironmentAtoms | null = null;

  const markViewedBatchRead = () => {
    if (typeof document === "undefined" || document.visibilityState !== "visible") return;
    const active = activePickBatchRoute(router);
    if (!active) return;
    markStoredPickBatchNotificationsRead(
      active.environmentId,
      active.batchId,
      new Date().toISOString(),
    );
  };

  const watchEnvironment = (
    atoms: PicksEnvironmentAtoms,
    environmentId: EnvironmentId,
  ): (() => void) => {
    const listAtom = atoms.list({ environmentId, input: {} });
    const shellAtom = environmentShell.stateValueAtom(environmentId);
    const knownBatchIds = new Set<TurnItemId>();
    let baselineLoaded = false;
    let lastTotalItemCount: number | null = null;

    const observeBatches = (batches: ReadonlyArray<ObservedPickBatch>) => {
      const currentIds = new Set(batches.map((batch) => batch.batchId));
      const nowIso = new Date().toISOString();
      for (const previousId of knownBatchIds) {
        if (!currentIds.has(previousId)) {
          knownBatchIds.delete(previousId);
          markStoredPickBatchNotificationsRead(environmentId, previousId, nowIso);
        }
      }
      const shell = registry.get(shellAtom);
      const threads =
        shell.status === "live" && Option.isSome(shell.snapshot)
          ? shell.snapshot.value.threads
          : null;
      const active = activePickBatchRoute(router);
      const windowFocusedAndVisible =
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        document.hasFocus();

      for (const batch of batches) {
        if (knownBatchIds.has(batch.batchId)) continue;
        const createdMs = DateTime.toEpochMillis(batch.createdAt);
        if (!baselineLoaded && createdMs < startedAt) {
          knownBatchIds.add(batch.batchId);
          continue;
        }
        const askingThread = threads?.find((thread) => thread.id === batch.threadId);
        if (!askingThread || Reflect.get(askingThread.lineage, "hidden") === true) continue;
        knownBatchIds.add(batch.batchId);
        const viewingBatch =
          windowFocusedAndVisible &&
          active?.environmentId === environmentId &&
          active.batchId === batch.batchId;
        if (viewingBatch) continue;
        recordNotificationCenterItem({
          id: `${environmentId}:picks:${batch.batchId}`,
          environmentId,
          threadId: batch.threadId,
          projectId: askingThread.projectId,
          threadTitle: batch.threadTitle,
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
      baselineLoaded = true;
    };

    const unsubscribeList = registry.subscribe(
      listAtom,
      (result) => {
        if (!AsyncResult.isSuccess(result)) return;
        observeBatches(result.value.batches);
      },
      { immediate: true },
    );

    const unsubscribeShell = registry.subscribe(
      shellAtom,
      (shell) => {
        if (shell.status !== "live" || Option.isNone(shell.snapshot)) {
          lastTotalItemCount = null;
          return;
        }
        let totalItemCount = 0;
        for (const thread of shell.snapshot.value.threads) {
          totalItemCount += thread.itemCount;
        }
        if (lastTotalItemCount !== null && totalItemCount > lastTotalItemCount) {
          registry.refresh(listAtom);
        }
        lastTotalItemCount = totalItemCount;
        const currentList = registry.get(listAtom);
        if (AsyncResult.isSuccess(currentList)) {
          observeBatches(currentList.value.batches);
        }
      },
      { immediate: true },
    );

    return () => {
      unsubscribeList();
      unsubscribeShell();
    };
  };

  const syncEnvironments = () => {
    if (disposed || !picksAtoms) return;
    const environmentIds = registry.get(environmentSummaries.environmentIdsAtom);
    const activeIds = new Set(environmentIds);
    for (const [environmentId, stop] of watched) {
      if (activeIds.has(environmentId)) continue;
      stop();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) {
        watched.set(environmentId, watchEnvironment(picksAtoms, environmentId));
      }
    }
  };

  const unsubscribeEnvironments = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    syncEnvironments,
  );
  const unsubscribeRoute =
    typeof router.subscribe === "function"
      ? router.subscribe("onResolved", markViewedBatchRead)
      : undefined;
  if (typeof window !== "undefined") {
    window.addEventListener("focus", markViewedBatchRead);
  }

  void loader().then((loaded) => {
    if (disposed || !loaded.picksEnvironment) return;
    picksAtoms = loaded.picksEnvironment;
    syncEnvironments();
  });

  return () => {
    disposed = true;
    if (typeof window !== "undefined") {
      window.removeEventListener("focus", markViewedBatchRead);
    }
    unsubscribeRoute?.();
    unsubscribeEnvironments();
    for (const stop of watched.values()) stop();
    watched.clear();
  };
}
