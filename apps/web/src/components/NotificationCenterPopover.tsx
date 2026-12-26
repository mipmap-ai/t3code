import { RegistryContext } from "@effect/atom-react";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import {
  BellIcon,
  BookOpenIcon,
  CircleAlertIcon,
  CircleCheckIcon,
  GaugeIcon,
  MessageCircleQuestionIcon,
  ScaleIcon,
  ShieldQuestionIcon,
  XIcon,
} from "lucide-react";
import { memo, useContext, useState } from "react";

import { useNowMinute } from "../hooks/useNowMinute";
import { useFeatureEnabled } from "../featureControls";
import type { MessageResolver } from "../i18n/messages";
import { openSideThread } from "../lib/sideChatPane";
import { cn } from "../lib/utils";
import {
  type NotificationCategory,
  type NotificationCenterItem,
  type NotificationChildThread,
  type NotificationTarget,
  requestNotificationTimelineReveal,
  useNotificationCenter,
} from "../notificationCenter";
import { useProject, useQuietThreadShell } from "../state/entities";
import { environmentThreadShells } from "../state/threads";
import { textDirection } from "../textDirection";
import { forgetTimelinePosition } from "./chat/timelineScrollAnchoring";
import { ProjectFavicon } from "./ProjectFavicon";
import { useGuideRunStore } from "./pullRequest/guide/guideRunStore";
import { readPullRequestListPreferences } from "./pullRequest/pullRequestListPreferences";
import { Button } from "./ui/button";
import { showUsageLimitsNext } from "./usage/usagePagePreferences";
import { WaitingOnYouPill } from "./waitingOnYou/WaitingOnYouPill";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "./ui/popover";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

function categoryLabel(category: NotificationCategory, resolve: MessageResolver): string {
  switch (category) {
    case "completion":
      return resolve(msg("Thread completed"));
    case "approval":
      return resolve(msg("Approval needed"));
    case "limited":
      return resolve(msg("Usage limit reached"));
    case "failed":
      return resolve(msg("Thread failed"));
    case "request":
      return resolve(msg("Guest request"));
    case "input":
      return resolve(msg("Input needed"));
    case "guide-ready":
      return resolve(msg("Review guide ready"));
    case "guide-failed":
      return resolve(msg("Review guide failed"));
    case "picks":
      return resolve(msg("Picks requested"));
    case "usage-reset":
      return resolve(msg("Usage limit reset early"));
  }
}

function CategoryGlyph({ category }: { readonly category: NotificationCategory }) {
  switch (category) {
    case "completion":
      return (
        <span
          aria-hidden
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-success/15 text-success-foreground"
        >
          <CircleCheckIcon className="size-3.5" />
        </span>
      );
    case "guide-ready":
      return (
        <span
          aria-hidden
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-success/15 text-success-foreground"
        >
          <BookOpenIcon className="size-3.5" />
        </span>
      );
    case "guide-failed":
      return (
        <span
          aria-hidden
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-error-surface text-error-foreground"
        >
          <BookOpenIcon className="size-3.5" />
        </span>
      );
    case "picks":
      return (
        <span
          aria-hidden
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-info/15 text-info-foreground"
        >
          <ScaleIcon className="size-3.5" />
        </span>
      );
    case "usage-reset":
      return (
        <span
          aria-hidden
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-success/15 text-success-foreground"
        >
          <GaugeIcon className="size-3.5" />
        </span>
      );
    case "approval":
      return (
        <span
          aria-hidden
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-warning-surface text-warning-foreground"
        >
          <ShieldQuestionIcon className="size-3.5" />
        </span>
      );
    case "limited":
      return (
        <span
          aria-hidden
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-warning-surface text-warning-foreground"
        >
          <CircleAlertIcon className="size-3.5" />
        </span>
      );
    case "failed":
      return (
        <span
          aria-hidden
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-error-surface text-error-foreground"
        >
          <CircleAlertIcon className="size-3.5" />
        </span>
      );
    case "request":
    case "input":
      return (
        <span
          aria-hidden
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-info/15 text-info-foreground"
        >
          <MessageCircleQuestionIcon className="size-3.5" />
        </span>
      );
  }
}

function rowSubjectAndDetail(
  item: NotificationCenterItem,
  liveThreadTitle: string | null,
  target: NotificationTarget | undefined,
): { readonly subject: string; readonly detail: string | null } {
  const threadTitle = liveThreadTitle ?? item.threadTitle;
  if (target?.kind === "picks") {
    return {
      subject: target.batchTitle,
      detail: threadTitle,
    };
  }
  if (target?.kind === "pull-request-guide") {
    return {
      subject: item.threadTitle,
      detail: `#${target.number}`,
    };
  }
  if (target?.kind === "thread" && target.childThread !== null) {
    return {
      subject: threadTitle,
      detail: target.childThread.title,
    };
  }
  return {
    subject: threadTitle,
    detail: null,
  };
}

const NotificationRelativeAge = memo(function NotificationRelativeAge({
  isoDate,
}: {
  readonly isoDate: string;
}) {
  // Subscribe to the minute clock so relative ages advance without re-rendering the whole popover.
  const nowMinute = useNowMinute();
  const messages = useMessages();
  const nowMs = Date.parse(`${nowMinute}:59.999Z`);
  return (
    <span className="shrink-0 text-2xs text-muted-foreground tabular-nums">
      {formatRelativeTimeLabel(isoDate, messages, nowMs)}
    </span>
  );
});

const NotificationCenterRow = memo(function NotificationCenterRow({
  item,
  onSelect,
  onDismiss,
}: {
  readonly item: NotificationCenterItem;
  readonly onSelect: (item: NotificationCenterItem) => void;
  readonly onDismiss: (id: string) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const liveThread = useQuietThreadShell(
    item.threadId === null ? null : scopeThreadRef(item.environmentId, item.threadId),
  );
  const project = useProject(scopeProjectRef(item.environmentId, item.projectId));
  const { subject, detail } = rowSubjectAndDetail(item, liveThread?.title ?? null, item.target);
  const unread = item.readAt === null;
  const statusText = categoryLabel(item.category, messages);

  return (
    <li className="group/notif-row relative flex items-stretch">
      <button
        type="button"
        data-testid="notification-center-item"
        data-unread={unread ? "true" : "false"}
        onClick={() => onSelect(item)}
        className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 px-3 py-2.5 pr-8 text-left outline-none transition-colors hover:bg-accent/60 focus-visible:bg-accent/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <CategoryGlyph category={item.category} />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-center justify-between gap-2">
            <span
              className={cn(
                "truncate text-xs",
                unread ? "font-semibold text-foreground" : "font-medium text-muted-foreground",
              )}
            >
              {statusText}
            </span>
            <NotificationRelativeAge isoDate={item.createdAt} />
          </span>
          <span
            dir={textDirection(subject)}
            className={cn(
              "truncate text-xs",
              unread ? "font-medium text-foreground" : "text-muted-foreground",
            )}
          >
            {subject}
          </span>
          {project || detail !== null ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
              {project ? (
                <>
                  <ProjectFavicon project={project} className="size-3 shrink-0" />
                  <span className="truncate">{project.title}</span>
                </>
              ) : null}
              {project && detail !== null ? <span aria-hidden>·</span> : null}
              {detail !== null ? <span className="truncate">{detail}</span> : null}
            </span>
          ) : null}
        </span>
      </button>
      {unread ? (
        <span
          aria-hidden
          data-testid="notification-center-unread-dot"
          className="pointer-events-none absolute top-1/2 right-3 size-2 -translate-y-1/2 rounded-full bg-primary transition-opacity group-hover/notif-row:opacity-0 group-focus-within/notif-row:opacity-0"
        />
      ) : null}
      <button
        type="button"
        data-testid="notification-center-dismiss"
        aria-label={gt`Dismiss notification`}
        onClick={(event) => {
          event.stopPropagation();
          onDismiss(item.id);
        }}
        className="absolute top-1/2 right-1.5 inline-flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 outline-none transition-opacity hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover/notif-row:opacity-100"
      >
        <XIcon className="size-3" />
      </button>
    </li>
  );
});

interface NotificationCenterButtonProps {
  readonly onBackdrop?: boolean;
  readonly onNavigate?: () => void;
  readonly className?: string;
  readonly inSidebar?: boolean;
}

export const NotificationCenterButton = memo(function NotificationCenterButton({
  inSidebar = false,
  ...props
}: NotificationCenterButtonProps) {
  const notificationCenterEnabled = useFeatureEnabled("notificationCenter");
  const bell = notificationCenterEnabled ? <NotificationCenterButtonInner {...props} /> : null;
  // In the title bar the count comes last, so the bell stays put as it appears.
  return inSidebar ? (
    <>
      <WaitingOnYouPill inSidebar onToggle={props.onNavigate} />
      {bell}
    </>
  ) : (
    <>
      {bell}
      <WaitingOnYouPill inSidebar={false} />
    </>
  );
});

const NotificationCenterButtonInner = memo(function NotificationCenterButtonInner({
  onBackdrop = false,
  onNavigate,
  className,
}: NotificationCenterButtonProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const [open, setOpen] = useState(false);
  const {
    items,
    unreadCount,
    markRead,
    markThreadRead,
    markGuideRead,
    markPickBatchRead,
    markAllRead,
    dismiss,
    clearAll,
  } = useNotificationCenter();

  const label =
    unreadCount === 0 ? gt`Notifications` : gt`Notifications, ${{ count: unreadCount }} unread`;

  const handleSelect = (item: NotificationCenterItem) => {
    setOpen(false);
    onNavigate?.();

    if (item.target?.kind === "pull-request-guide") {
      const { runKey, repository, number, host } = item.target;
      markGuideRead(runKey);
      useGuideRunStore.getState().showPageDetailTab(runKey, "guide");
      void navigate({
        to: "/pull-requests",
        search: {
          ...readPullRequestListPreferences(),
          repository,
          number,
          selectedProjectId: item.projectId,
          selectedEnvironmentId: item.environmentId,
          ...(host === null ? {} : { selectedHost: host }),
        },
      });
      return;
    }

    if (item.target?.kind === "picks") {
      markPickBatchRead(item.environmentId, item.target.batchId);
      void navigate({
        to: "/picks",
        search:
          item.threadId === null
            ? {}
            : {
                environmentId: item.environmentId,
                threadId: item.threadId,
                batchId: item.target.batchId,
              },
      });
      return;
    }

    if (item.category === "usage-reset") {
      markRead(item.id);
      showUsageLimitsNext();
      void navigate({ to: "/usage" });
      return;
    }

    if (item.threadId === null) {
      markRead(item.id);
      return;
    }

    const parentRef = scopeThreadRef(item.environmentId, item.threadId);
    markThreadRead(item.environmentId, item.threadId);

    const storedChild: NotificationChildThread | null =
      item.target?.kind === "thread" ? item.target.childThread : null;
    const liveAskingChild =
      item.category === "approval" || item.category === "input" || item.category === "request"
        ? (registry
            .get(environmentThreadShells.childThreadInputsAtom(parentRef))
            .find((candidate) => Reflect.get(candidate.lineage, "hidden") !== true) ?? null)
        : null;
    const resolvedChild =
      liveAskingChild !== null
        ? {
            environmentId: liveAskingChild.environmentId,
            threadId: liveAskingChild.id,
          }
        : storedChild !== null
          ? {
              environmentId: storedChild.environmentId,
              threadId: storedChild.threadId,
            }
          : null;
    const runId = item.target?.kind === "thread" ? item.target.runId : null;

    if (resolvedChild !== null) {
      const childRef = scopeThreadRef(resolvedChild.environmentId, resolvedChild.threadId);
      const childKey = scopedThreadKey(childRef);
      forgetTimelinePosition(childKey);
      requestNotificationTimelineReveal({ threadKey: childKey, runId });
      if (childRef.environmentId === parentRef.environmentId) {
        const place = openSideThread({
          threadRef: childRef,
          panelRef: parentRef,
          intent: "primary",
          navigate: (ref) => {
            void navigate({
              to: "/$environmentId/$threadId",
              params: { environmentId: ref.environmentId, threadId: ref.threadId },
            });
          },
        });
        if (place === "panel") {
          void navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: parentRef.environmentId, threadId: parentRef.threadId },
          });
        }
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: childRef.environmentId, threadId: childRef.threadId },
      });
      return;
    }

    const parentKey = scopedThreadKey(parentRef);
    forgetTimelinePosition(parentKey);
    requestNotificationTimelineReveal({ threadKey: parentKey, runId });
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: parentRef.environmentId, threadId: parentRef.threadId },
    });
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <div className="relative inline-flex shrink-0 [-webkit-app-region:no-drag]">
        <SharedTooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  aria-label={label}
                  data-testid="notification-center-trigger"
                  size="icon-sm"
                  variant={onBackdrop ? "media-navigation" : "ghost"}
                  className={cn(
                    "size-[var(--workspace-titlebar-control-size)]! [-webkit-app-region:no-drag]",
                    onBackdrop && "relative top-auto translate-y-0",
                    className,
                  )}
                />
              }
            />
          }
          label={label}
          side="bottom"
        >
          <BellIcon className="size-3.5" />
        </SharedTooltipTrigger>
        {unreadCount > 0 ? (
          <span
            aria-hidden
            data-testid="notification-center-badge"
            className="pointer-events-none absolute -top-0.5 -right-0.5 min-w-4 rounded-full bg-primary px-1 text-center text-3xs leading-4 font-medium text-primary-foreground tabular-nums"
          >
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        ) : null}
      </div>
      <PopoverPopup
        align="start"
        padding="none"
        side="bottom"
        sideOffset={6}
        width="md"
        data-testid="notification-center-popover"
      >
        <div className="bg-popover/95">
          <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <PopoverTitle>
                <T>Notifications</T>
              </PopoverTitle>
              {unreadCount > 0 ? (
                <span className="rounded-full bg-primary/15 px-1.5 py-0.5 text-3xs leading-none font-semibold text-primary tabular-nums">
                  {unreadCount}
                </span>
              ) : null}
            </div>
            {items.length > 0 ? (
              <div className="flex shrink-0 items-center gap-1">
                {unreadCount > 0 ? (
                  <button
                    type="button"
                    data-testid="notification-center-mark-all-read"
                    onClick={() => markAllRead()}
                    className="cursor-pointer rounded-sm px-1.5 py-0.5 text-2xs font-medium text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <T>Mark all read</T>
                  </button>
                ) : null}
                <button
                  type="button"
                  data-testid="notification-center-clear-all"
                  onClick={() => clearAll()}
                  className="cursor-pointer rounded-sm px-1.5 py-0.5 text-2xs font-medium text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <T>Clear all</T>
                </button>
              </div>
            ) : null}
          </div>
          {items.length === 0 ? (
            <div
              data-testid="notification-center-empty"
              className="flex flex-col items-center justify-center px-4 py-8 text-center"
            >
              <BellIcon aria-hidden className="mb-2 size-5 text-muted-foreground/60" />
              <p className="text-xs font-medium text-foreground">
                <T>No notifications yet</T>
              </p>
              <p className="mt-0.5 max-w-56 text-2xs text-muted-foreground">
                <T>Alerts appear here when another thread finishes, fails, or needs input.</T>
              </p>
            </div>
          ) : (
            <ul
              data-testid="notification-center-list"
              className="max-h-96 divide-y divide-border/50 overflow-y-auto"
            >
              {items.map((item) => (
                <NotificationCenterRow
                  key={item.id}
                  item={item}
                  onSelect={handleSelect}
                  onDismiss={dismiss}
                />
              ))}
            </ul>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
});
