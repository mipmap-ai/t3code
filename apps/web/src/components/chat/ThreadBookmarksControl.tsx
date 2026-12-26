import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { T, useGT, useMessages } from "gt-react";
import { BookmarkIcon, XIcon } from "lucide-react";
import { memo, useState } from "react";

import "../../state/turnBookmarks";
import { useClientSettings } from "../../hooks/useSettings";
import { shortcutLabelForCommand } from "../../keybindings";
import { useTimelineVisibleTurnItems } from "../../state/entities";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { useEnvironmentScopeDenied } from "../../state/session";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import {
  requestTurnBookmarkReveal,
  resolveOrderedThreadBookmarks,
  type TurnBookmark,
  useThreadTurnBookmarks,
  useTurnBookmarkStore,
} from "../../turnBookmarkStore";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function TheoBookmarkEmblem({ className }: { readonly className?: string }) {
  return (
    <svg
      aria-hidden="true"
      className={className}
      data-testid="theo-bookmark-emblem"
      viewBox="0 0 64 64"
      fill="none"
      stroke="currentColor"
      strokeWidth={3.2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path
        d={[
          "M17 33 C11.5 27, 10.5 17, 14.5 10.5",
          "C18 5, 26 2.5, 33.5 3.2",
          "C41 2.2, 49.5 5.5, 52.5 13",
          "C54.8 18.5, 52.5 27, 47.5 32.5",
          "L44.5 44.5 C42.2 49.2, 37.5 52, 32.5 52",
          "C27.5 52, 22.8 49.2, 20.5 44.5 Z",
        ].join(" ")}
      />
      <path
        d={[
          "M18.5 26 C20.5 19.5, 28.5 18.5, 32.5 20.5",
          "C35 22.5, 35.5 26.5, 34 29.5",
          "C37.5 26.8, 39.5 23, 40.2 20",
          "C43.5 20.8, 46 23.2, 46.8 26.5",
        ].join(" ")}
      />
      <path d="M19.5 47.5 L13.5 57.5 M45.5 47.5 L51.5 57.5 M25 51 L29 58.5 M40 51 L36 58.5" />
    </svg>
  );
}

function ThreadBookmarksPopoverContent({
  threadRef,
  bookmarks,
  onSelectBookmark,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly bookmarks: ReadonlyArray<TurnBookmark>;
  readonly onSelectBookmark: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const visibleTurnItems = useTimelineVisibleTurnItems(threadRef);
  const operateDenied = useEnvironmentScopeDenied(
    threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const orderedBookmarks = resolveOrderedThreadBookmarks(bookmarks, visibleTurnItems);

  const prevShortcut = shortcutLabelForCommand(keybindings, "chat.previousBookmark");
  const nextShortcut = shortcutLabelForCommand(keybindings, "chat.nextBookmark");
  const shortcutSummary =
    prevShortcut && nextShortcut
      ? `${prevShortcut} / ${nextShortcut}`
      : (prevShortcut ?? nextShortcut);

  const threadKey = scopedThreadKey(threadRef);

  return (
    <div className="flex max-h-88 w-full flex-col bg-popover/95">
      <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <TheoBookmarkEmblem className="size-[23px] shrink-0 text-warning" />
          <PopoverTitle>
            <T>Bookmarks in thread</T>
          </PopoverTitle>
        </div>
        {shortcutSummary ? (
          <span className="shrink-0 rounded border border-border bg-secondary px-1.5 py-0.5 font-mono text-muted-foreground text-3xs">
            {shortcutSummary}
          </span>
        ) : null}
      </div>
      <div className="flex max-h-72 flex-col gap-0.5 overflow-y-auto p-1.5">
        {orderedBookmarks.map((item) => {
          const timeLabel = formatDayAwareTimestamp(
            item.updatedAt,
            timestampFormat,
            undefined,
            undefined,
            m,
          );
          const heading = item.userPrompt ?? gt`Assistant response`;
          const metaLabel =
            item.turnNumber !== null
              ? timeLabel.length > 0
                ? gt`Turn ${{ turn: item.turnNumber }} · ${{ time: timeLabel }}`
                : gt`Turn ${{ turn: item.turnNumber }}`
              : timeLabel;
          return (
            <div
              key={item.messageId}
              className="group/bookmark-item flex items-start gap-1 rounded-md px-2 py-1.5 transition-colors hover:bg-accent focus-within:bg-accent"
              data-testid="thread-bookmark-item"
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-sm text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                onClick={() => {
                  requestTurnBookmarkReveal({
                    threadKey,
                    messageId: item.messageId,
                  });
                  onSelectBookmark();
                }}
              >
                <BookmarkIcon
                  aria-hidden="true"
                  className="mt-0.5 size-3 shrink-0 fill-warning text-warning"
                />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate font-medium text-foreground text-xs">{heading}</span>
                    {metaLabel.length > 0 ? (
                      <span className="shrink-0 text-muted-foreground text-2xs tabular-nums">
                        {metaLabel}
                      </span>
                    ) : null}
                  </span>
                  {item.assistantPreview ? (
                    <span className="mt-0.5 line-clamp-2 text-muted-foreground text-xs leading-4">
                      {item.assistantPreview}
                    </span>
                  ) : null}
                </span>
              </button>
              {operateDenied ? null : (
                <button
                  type="button"
                  aria-label={gt`Remove bookmark`}
                  data-testid="thread-bookmark-remove"
                  className="mt-0.5 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground opacity-70 transition-colors hover:bg-secondary hover:text-foreground hover:opacity-100 focus-visible:opacity-100 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() => {
                    useTurnBookmarkStore.getState().remove(threadRef, item.messageId);
                  }}
                >
                  <XIcon className="size-3" />
                </button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const ThreadBookmarksControl = memo(function ThreadBookmarksControl({
  threadRef,
}: {
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const bookmarks = useThreadTurnBookmarks(threadRef);
  const [open, setOpen] = useState(false);

  if (open && bookmarks.length === 0) {
    setOpen(false);
  }

  if (bookmarks.length === 0) {
    const emptyLabel = gt`No bookmarks in thread`;
    return (
      <SharedTooltipTrigger
        render={<span className="inline-flex shrink-0 [-webkit-app-region:no-drag]" />}
        label={emptyLabel}
        side="bottom"
      >
        <button
          type="button"
          disabled
          aria-label={emptyLabel}
          data-testid="thread-bookmarks-pill"
          className="inline-flex h-8 min-w-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground opacity-45 disabled:pointer-events-none sm:h-7 sm:min-w-7"
        >
          <BookmarkIcon aria-hidden="true" className="size-4 shrink-0" />
        </button>
      </SharedTooltipTrigger>
    );
  }

  const isOpen = open && bookmarks.length > 0;
  const label = gt`Bookmarks in thread (${{ count: bookmarks.length }})`;

  return (
    <Popover open={isOpen} onOpenChange={setOpen}>
      <SharedTooltipTrigger
        disabled={isOpen}
        render={
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={label}
                data-testid="thread-bookmarks-pill"
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-warning/40 bg-warning/10 px-2.5 font-medium text-foreground text-xs tabular-nums transition-colors [-webkit-app-region:no-drag] hover:border-warning/60 hover:bg-warning/20 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:border-warning/60 data-popup-open:bg-warning/20"
              />
            }
          />
        }
        label={label}
        side="bottom"
      >
        <BookmarkIcon aria-hidden="true" className="size-3 shrink-0 fill-warning text-warning" />
        <span>{bookmarks.length}</span>
      </SharedTooltipTrigger>
      <PopoverPopup
        align="end"
        side="bottom"
        sideOffset={6}
        padding="none"
        width="md"
        data-testid="thread-bookmarks-popover"
      >
        {isOpen ? (
          <ThreadBookmarksPopoverContent
            threadRef={threadRef}
            bookmarks={bookmarks}
            onSelectBookmark={() => setOpen(false)}
          />
        ) : null}
      </PopoverPopup>
    </Popover>
  );
});
