import type { PickSaveQueue } from "@t3tools/client-runtime/picks";
import { useGT } from "gt-react";
import { type ReactNode, Suspense, use, useState } from "react";

import { Skeleton } from "../ui/skeleton";
import { Spinner } from "../ui/spinner";

const STILL_SAVING_AFTER_MS = 10_000;

/**
 * Holds a reopened batch until every save and Done queued for it has landed, then asks for a
 * fresh read and passes on when it opened. For display only: the queue keeps saves in order
 * whatever this shows, so after a while it opens anyway and says they are still saving.
 */
export function PickBatchGate(props: {
  readonly saveQueue: PickSaveQueue;
  readonly onSettled: () => void;
  readonly children: (openedAt: number) => ReactNode;
  readonly stillSavingAfterMs?: number;
}) {
  const gt = useGT();
  // Made once per mount, outside the boundary that waits on it, so waiting can't remake it.
  const [opened] = useState(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), props.stillSavingAfterMs ?? STILL_SAVING_AFTER_MS);
    });
    return Promise.race([props.saveQueue.settled().then(() => false), timedOut]).then(
      (stillSaving) => {
        clearTimeout(timer);
        const openedAt = Date.now();
        props.onSettled();
        return { openedAt, stillSaving };
      },
    );
  });
  return (
    <Suspense
      fallback={
        <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-center gap-4 p-6">
          <div className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner aria-hidden className="size-4" />
            <p>{gt`Saving…`}</p>
          </div>
          <div className="flex justify-center gap-4">
            <Skeleton className="size-64" />
            <Skeleton className="size-64" />
          </div>
        </div>
      }
    >
      <PickBatchOpened opened={opened}>{props.children}</PickBatchOpened>
    </Suspense>
  );
}

function PickBatchOpened(props: {
  readonly opened: Promise<{ readonly openedAt: number; readonly stillSaving: boolean }>;
  readonly children: (openedAt: number) => ReactNode;
}) {
  const gt = useGT();
  const { openedAt, stillSaving } = use(props.opened);
  return (
    <>
      {stillSaving ? (
        <div
          role="status"
          className="flex items-center justify-center gap-2 border-b border-warning/30 bg-warning-surface px-6 py-1.5 text-xs font-medium text-warning-foreground"
        >
          <Spinner aria-hidden className="size-3.5" />
          <span>{gt`Earlier answers are still saving…`}</span>
        </div>
      ) : null}
      {props.children(openedAt)}
    </>
  );
}
