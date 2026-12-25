import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  keepWaitingEntryFirst,
  orderWaitingEntries,
  type WaitingAnswer,
  type WaitingEntry,
  type WaitingThread,
} from "@t3tools/client-runtime/state/waiting-on-you";
import { useRouter } from "@tanstack/react-router";
import { T, useGT, Var } from "gt-react";
import { XIcon } from "lucide-react";
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { isElectron } from "../../env";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { requestWorkspaceContentFocus, workspaceAreaProps } from "../../lib/workspaceFocus";
import { useRightPanelStore } from "../../rightPanelStore";
import { environmentThreadDetails } from "../../state/threads";
import { waitingOnYou } from "../../state/waitingOnYou";
import { Button } from "../ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";
import { threadsOnScreen } from "./waitingAnswer";
import { WaitingCard } from "./WaitingCard";
import { setWaitingOnYouOpen } from "./waitingOnYouOpen";

const close = () => setWaitingOnYouOpen(false);

/** Loaded when the list first opens; its cards bring the markdown renderer with them. */
export default function WaitingOnYouView() {
  const registry = useContext(RegistryContext);
  const router = useRouter();
  const isPhone = useMediaQuery("max-md");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- held answers go out when the page hides, its thread opens or the list closes
  useEffect(() => {
    const flush = () => waitingOnYou.flush(registry);
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    const flushOpened = () => {
      for (const open of threadsOnScreen(router)) waitingOnYou.flush(registry, open);
    };
    const stopRoutes = router.subscribe("onResolved", flushOpened);
    const stopPanel = useRightPanelStore.subscribe(flushOpened);
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopRoutes();
      stopPanel();
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      flush();
    };
  }, [registry, router]);

  return isPhone ? <WaitingPage /> : <WaitingDrawer />;
}

/** Applies a change now, then focuses where the reader should go on. */
function changeAndFocus(
  root: HTMLElement | null,
  change: () => void,
  preferredKey?: () => string | undefined,
) {
  const cards = () => Array.from(root?.querySelectorAll<HTMLElement>("[data-waiting-card]") ?? []);
  const before = cards().findIndex((card) => card.contains(document.activeElement));
  flushSync(change);
  const after = cards();
  const key = preferredKey?.();
  const preferred = after.find((card) => card.dataset.waitingCard === key);
  (preferred ?? after[Math.min(Math.max(before, 0), after.length - 1)] ?? root)?.focus();
}

function restoreFocus(previous: Element | null) {
  const active = document.activeElement;
  if (active !== null && active !== document.body) return;
  if (previous instanceof HTMLElement && previous.isConnected && previous !== document.body) {
    previous.focus();
    return;
  }
  const pill = document.querySelector<HTMLElement>("[data-waiting-pill]");
  if (pill !== null) pill.focus();
  else requestWorkspaceContentFocus();
}

function WaitingDrawer() {
  const gt = useGT();
  const entries = useAtomValue(waitingOnYou.entriesAtom);
  const rootRef = useRef<HTMLElement>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focus moves in when the drawer opens and back when it closes
  useEffect(() => {
    const previous = document.activeElement;
    rootRef.current?.focus();
    return () => restoreFocus(previous);
  }, []);

  return (
    <aside
      ref={rootRef}
      {...workspaceAreaProps("waiting-on-you", 6, gt`Waiting on you`)}
      className="flex w-75 shrink-0 flex-col border-l border-border bg-card text-card-foreground outline-none max-lg:fixed max-lg:inset-y-0 max-lg:right-0 max-lg:z-40 max-lg:shadow-lg"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) {
          return;
        }
        // A menu opened from a card is a portal: its Escape is its own.
        if (!event.currentTarget.contains(event.target as Node)) return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      {/* The window's own controls keep this corner, as they do over the right panel. */}
      <div
        className={cn(
          "h-[var(--workspace-topbar-height)] shrink-0 border-b border-border",
          isElectron && "drag-region",
        )}
      />
      <div className="flex shrink-0 items-center justify-between border-b border-border py-2 ps-4 pe-2">
        <h2 className="text-sm font-semibold">
          <T>Waiting on you</T>
        </h2>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={gt`Close the waiting list`}
          onClick={close}
        >
          <XIcon />
        </Button>
      </div>
      {entries.length === 0 ? (
        <NothingWaiting />
      ) : (
        <ul className="min-h-0 flex-1 divide-y divide-border overflow-y-auto">
          {entries.map((entry) => (
            <li
              key={entry.key}
              data-waiting-card={entry.key}
              tabIndex={-1}
              className="p-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            >
              <WaitingCard
                entry={entry}
                layout="drawer"
                onChange={(change) => changeAndFocus(rootRef.current, change)}
                onOpened={() => {}}
              />
            </li>
          ))}
        </ul>
      )}
      <AnswerNotice rootRef={rootRef} />
    </aside>
  );
}

function WaitingPage() {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [readingKey, setReadingKey] = useState<string | null>(null);
  const entries = keepWaitingEntryFirst(
    orderWaitingEntries(
      useAtomValue(waitingOnYou.entriesAtom),
      useAtomValue(waitingOnYou.laterKeysAtom),
    ),
    readingKey,
  );
  const answers = useAtomValue(waitingOnYou.answersAtom);
  const rootRef = useRef<HTMLDivElement>(null);
  const [earlierKeys] = useState(
    () => new Set(registry.get(waitingOnYou.answersAtom).map((answer) => answer.key)),
  );
  const done = answers.filter(
    (answer) => answer.finishesThread && answer.status !== "failed" && !earlierKeys.has(answer.key),
  ).length;
  const [current, next] = entries;
  if (current !== undefined && current.key !== readingKey) setReadingKey(current.key);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the thread's fixed controls sit above every sheet; isolating the app keeps them under this page while it covers the screen
  useLayoutEffect(() => {
    const app = document.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]');
    if (app === null) return;
    app.style.isolation = "isolate";
    return () => {
      app.style.isolation = "";
    };
  }, []);

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <SheetPopup
        side="right"
        showCloseButton={false}
        initialFocus={rootRef}
        className="w-full max-w-none"
      >
        <SheetTitle className="sr-only">{gt`Waiting on you`}</SheetTitle>
        <div
          ref={rootRef}
          tabIndex={-1}
          className="flex min-h-0 flex-1 flex-col pt-safe pb-safe outline-none"
        >
          <div className="flex shrink-0 items-center gap-3 ps-5 pe-2 pt-2">
            <div aria-hidden className="flex min-w-0 flex-1 gap-1">
              {Array.from({ length: done }, (_, index) => (
                <span
                  key={`done-${index}`}
                  className="h-1 min-w-0 flex-1 rounded-full bg-success"
                />
              ))}
              {entries.map((entry, index) => (
                <span
                  key={entry.key}
                  className={cn(
                    "h-1 min-w-0 flex-1 rounded-full",
                    index === 0 ? "bg-warning" : "bg-border",
                  )}
                />
              ))}
            </div>
            <Button variant="ghost" onClick={close}>
              {gt({ context: "button, closes the panel" })`Close`}
            </Button>
          </div>
          {current === undefined ? (
            <NothingWaiting />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col scrollbar-gutter-both overflow-y-auto px-5 py-4">
              <div
                key={current.key}
                data-waiting-card={current.key}
                tabIndex={-1}
                className="mx-auto mt-auto flex w-full max-w-130 flex-col gap-4 outline-none"
              >
                <WaitingCard
                  entry={current}
                  layout="page"
                  onChange={(change) => changeAndFocus(rootRef.current, change)}
                  onOpened={close}
                />
                {next === undefined ? null : (
                  <Button
                    variant="ghost"
                    className="self-center"
                    onClick={() =>
                      changeAndFocus(rootRef.current, () => {
                        waitingOnYou.later(registry, current.key);
                        setReadingKey(null);
                      })
                    }
                  >
                    {gt({ context: "button, puts this question off" })`Later`}
                  </Button>
                )}
              </div>
            </div>
          )}
          {isAnswerable(next) ? <PreparedDetail entry={next} /> : null}
          <AnswerNotice rootRef={rootRef} onUndo={(answer) => setReadingKey(threadKey(answer))} />
        </div>
      </SheetPopup>
    </Sheet>
  );
}

const isAnswerable = (entry: WaitingEntry | undefined): entry is WaitingThread =>
  entry?.type === "thread" && entry.requestId !== null;

/** Loads the next question while this one is read, so answering does not show a wait. */
function PreparedDetail({ entry }: { readonly entry: WaitingThread }) {
  useAtomValue(
    environmentThreadDetails.pendingRequestsAtom(
      scopeThreadRef(entry.environmentId, entry.threadId),
    ),
  );
  return null;
}

function NothingWaiting() {
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyTitle>
          <T>Nothing is waiting on you</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>Questions and approvals from your threads show up here.</T>
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function AnswerNotice({
  rootRef,
  onUndo,
}: {
  readonly rootRef: React.RefObject<HTMLElement | null>;
  readonly onUndo?: (answer: WaitingAnswer) => void;
}) {
  const registry = useContext(RegistryContext);
  const latest = useAtomValue(waitingOnYou.answersAtom).findLast(
    ({ status }) => status === "held" || status === "sending" || status === "sent",
  );
  return (
    <div role="status" className="shrink-0">
      {latest === undefined ? null : (
        <div className="flex min-h-11 items-center gap-2 bg-success/15 px-4 py-2 text-sm text-success-foreground">
          <span className="line-clamp-2 min-w-0 flex-1 wrap-anywhere">
            {latest.status === "sent" ? (
              <T>
                Sent to <Var>{latest.title}</Var>
              </T>
            ) : (
              <T>
                Sending to <Var>{latest.title}</Var>
              </T>
            )}
          </span>
          {latest.status === "held" ? (
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                changeAndFocus(
                  rootRef.current,
                  () => {
                    waitingOnYou.undo(registry, latest.key);
                    onUndo?.(latest);
                  },
                  () =>
                    registry
                      .get(waitingOnYou.entriesAtom)
                      .find(
                        (entry) =>
                          entry.type === "thread" &&
                          entry.environmentId === latest.environmentId &&
                          entry.threadId === latest.threadId,
                      )?.key,
                )
              }
            >
              <T>Undo</T>
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}
