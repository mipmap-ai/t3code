import { msg, useGT, useMessages } from "gt-react-native";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { ProjectFavicon } from "../../components/ProjectFavicon";
import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText } from "../../components/ui/AppText";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { IconButton } from "../../components/ui/IconButton";
import { Toast } from "../../components/ui/Toast";
import { cn } from "../../lib/cn";
import { useProjects } from "../../state/entities";
import {
  clearAllStoredNotifications,
  countActionNotifications,
  countUnreadNotifications,
  dismissStoredNotification,
  filterNotificationItems,
  groupNotificationItemsByDay,
  markAllStoredNotificationsRead,
  type NotificationCategory,
  type NotificationCenterItem,
  type NotificationFilter,
  restoreAllStoredNotifications,
  restoreStoredNotification,
  useNotificationCenterItems,
} from "./notificationCenter";
import { openNotificationCenterTarget } from "./NotificationCenterCoordinator";

const UNDO_TIMEOUT_MS = 4_000;

type UndoNotice =
  | {
      readonly kind: "dismiss";
      readonly item: NotificationCenterItem;
      readonly index: number;
    }
  | {
      readonly kind: "clear";
      readonly items: ReadonlyArray<NotificationCenterItem>;
    };

function categoryLabel(
  category: NotificationCategory,
  resolve: ReturnType<typeof useMessages>,
): string {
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
  }
}

function categoryVisual(category: NotificationCategory): {
  readonly icon: AppSymbolName;
  readonly containerClassName: string;
  readonly tintClassName: string;
} {
  switch (category) {
    case "completion":
      return {
        icon: "checkmark.circle",
        containerClassName: "bg-success/15",
        tintClassName: "accent-success-foreground",
      };
    case "guide-ready":
      return {
        icon: "doc.text",
        containerClassName: "bg-success/15",
        tintClassName: "accent-success-foreground",
      };
    case "guide-failed":
      return {
        icon: "doc.text",
        containerClassName: "bg-danger/15",
        tintClassName: "accent-danger-foreground",
      };
    case "picks":
      return {
        icon: "square.split.2x1",
        containerClassName: "bg-primary/15",
        tintClassName: "accent-primary",
      };
    case "approval":
      return {
        icon: "exclamationmark.shield",
        containerClassName: "bg-warning/15",
        tintClassName: "accent-warning-foreground",
      };
    case "limited":
      return {
        icon: "exclamationmark.triangle",
        containerClassName: "bg-warning/15",
        tintClassName: "accent-warning-foreground",
      };
    case "failed":
      return {
        icon: "exclamationmark.circle",
        containerClassName: "bg-danger/15",
        tintClassName: "accent-danger-foreground",
      };
    case "request":
    case "input":
      return {
        icon: "questionmark.bubble",
        containerClassName: "bg-primary/15",
        tintClassName: "accent-primary",
      };
  }
}

function rowSubjectAndDetail(item: NotificationCenterItem): {
  readonly subject: string;
  readonly detail: string | null;
} {
  if (item.target?.kind === "picks") {
    return {
      subject: item.target.batchTitle || item.threadTitle,
      detail: item.target.firstPrompt || null,
    };
  }
  if (item.target?.kind === "pull-request-guide") {
    return {
      subject: `${item.target.repository} #${item.target.number}`,
      detail: item.threadTitle || null,
    };
  }
  if (item.target?.kind === "thread" && item.target.childThread !== null) {
    return {
      subject: item.threadTitle,
      detail: item.target.childThread.title,
    };
  }
  return { subject: item.threadTitle, detail: null };
}

export function NotificationCenterContent(props: {
  readonly variant: "sheet" | "side-sheet";
  readonly onClose?: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const items = useNotificationCenterItems();
  const projects = useProjects();
  const [filter, setFilter] = useState<NotificationFilter>("all");
  const [renderedAt] = useState(() => Date.now());
  const [undo, setUndo] = useState<UndoNotice | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const projectByKey = useMemo(() => {
    const map = new Map<string, (typeof projects)[number]>();
    for (const project of projects) {
      map.set(`${project.environmentId}:${project.id}`, project);
    }
    return map;
  }, [projects]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the pending Undo snackbar timer on unmount
  useEffect(() => {
    return () => {
      if (undoTimerRef.current !== null) clearTimeout(undoTimerRef.current);
    };
  }, []);

  const scheduleUndo = (next: UndoNotice) => {
    if (undoTimerRef.current !== null) clearTimeout(undoTimerRef.current);
    setUndo(next);
    undoTimerRef.current = setTimeout(() => {
      undoTimerRef.current = null;
      setUndo(null);
    }, UNDO_TIMEOUT_MS);
  };

  const unreadCount = countUnreadNotifications(items);
  const actionCount = countActionNotifications(items);
  const filtered = useMemo(() => filterNotificationItems(items, filter), [items, filter]);
  const sections = useMemo(
    () => groupNotificationItemsByDay(filtered, renderedAt),
    [filtered, renderedAt],
  );

  const handleDismiss = (id: string) => {
    const removed = dismissStoredNotification(id);
    if (removed !== null) {
      scheduleUndo({ kind: "dismiss", item: removed.item, index: removed.index });
    }
  };

  const handleClearAll = () => {
    const previous = clearAllStoredNotifications();
    if (previous.length > 0) {
      scheduleUndo({ kind: "clear", items: previous });
    }
  };

  const handleUndo = () => {
    if (undoTimerRef.current !== null) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    if (undo?.kind === "dismiss") {
      restoreStoredNotification(undo.item, undo.index);
    } else if (undo?.kind === "clear") {
      restoreAllStoredNotifications(undo.items);
    }
    setUndo(null);
  };

  const renderItem = (item: NotificationCenterItem) => {
    const unread = item.readAt === null;
    const visual = categoryVisual(item.category);
    const { subject, detail } = rowSubjectAndDetail(item);
    const project = projectByKey.get(`${item.environmentId}:${item.projectId}`) ?? null;
    const statusText = categoryLabel(item.category, resolve);

    return (
      <Pressable
        key={item.id}
        accessibilityRole="button"
        accessibilityLabel={`${statusText}, ${subject}`}
        onPress={() => {
          openNotificationCenterTarget(item, {
            closeAfterSelect: props.variant === "sheet",
          });
        }}
        className={cn(
          "flex-row items-start gap-3 rounded-2xl border px-3 py-2.5 active:opacity-80",
          unread ? "border-primary/25 bg-grouped-card" : "border-transparent bg-grouped-card/65",
        )}
      >
        <View
          className={cn(
            "mt-0.5 h-9 w-9 shrink-0 items-center justify-center rounded-xl",
            visual.containerClassName,
          )}
        >
          <SymbolView name={visual.icon} size={18} tintColorClassName={visual.tintClassName} />
        </View>
        <View className="min-w-0 flex-1 gap-0.5">
          <View className="flex-row items-center justify-between gap-2">
            <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
              {unread ? <View className="h-2 w-2 shrink-0 rounded-full bg-primary" /> : null}
              <AppText
                textRole="caption"
                numberOfLines={1}
                className={cn(
                  "shrink",
                  unread
                    ? "font-t3-semibold text-foreground"
                    : "font-t3-medium text-foreground-muted",
                )}
              >
                {statusText}
              </AppText>
            </View>
            <AppText textRole="caption" className="shrink-0 text-foreground-muted">
              <RelativeTime timestamp={item.createdAt} />
            </AppText>
          </View>
          <AppText
            textRole="body"
            numberOfLines={1}
            className={unread ? "font-t3-semibold text-foreground" : "text-foreground"}
          >
            {subject}
          </AppText>
          {project !== null || detail !== null ? (
            <View className="mt-0.5 flex-row items-center gap-1.5">
              {project !== null ? (
                <View className="flex-row items-center gap-1 rounded-md bg-subtle px-1.5 py-0.5">
                  <ProjectFavicon
                    environmentId={project.environmentId}
                    projectTitle={project.title}
                    workspaceRoot={project.workspaceRoot}
                    faviconPath={project.faviconPath}
                    projectIcon={project.projectIcon}
                    size={12}
                  />
                  <AppText
                    textRole="caption"
                    numberOfLines={1}
                    className="max-w-[120px] font-t3-medium text-foreground"
                  >
                    {project.title}
                  </AppText>
                </View>
              ) : null}
              {detail !== null ? (
                <AppText
                  textRole="caption"
                  numberOfLines={1}
                  className="min-w-0 flex-1 text-foreground-muted"
                >
                  {detail}
                </AppText>
              ) : null}
            </View>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Dismiss notification`}
          hitSlop={8}
          onPress={(event) => {
            event.stopPropagation();
            handleDismiss(item.id);
          }}
          className="h-7 w-7 shrink-0 items-center justify-center rounded-full active:bg-subtle"
        >
          <SymbolView name="xmark" size={14} tintColorClassName="accent-icon-muted" />
        </Pressable>
      </Pressable>
    );
  };

  return (
    <View className="flex-1 bg-screen">
      {/* M3 Header Row */}
      <View className="flex-row items-center justify-between gap-2 px-4 pt-2 pb-2">
        <View className="min-w-0 flex-1 flex-row items-center gap-2">
          <AppText textRole="title" numberOfLines={1} className="font-t3-semibold text-foreground">
            {gt`Notifications`}
          </AppText>
          {unreadCount > 0 ? (
            <View className="rounded-full bg-primary/15 px-2 py-0.5">
              <AppText textRole="caption" className="font-t3-semibold text-primary">
                {props.variant === "side-sheet"
                  ? unreadCount > 99
                    ? "99+"
                    : String(unreadCount)
                  : gt`${{ count: unreadCount }} unread`}
              </AppText>
            </View>
          ) : null}
        </View>
        <View className="flex-row items-center gap-1">
          {unreadCount > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Mark all read`}
              onPress={() => markAllStoredNotificationsRead()}
              className="rounded-full px-2.5 py-1.5 active:bg-subtle"
            >
              <AppText textRole="footnote" className="font-t3-semibold text-primary">
                {props.variant === "side-sheet" ? gt`Read all` : gt`Mark all read`}
              </AppText>
            </Pressable>
          ) : null}
          {items.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Clear all`}
              onPress={handleClearAll}
              className="rounded-full px-2 py-1.5 active:bg-subtle"
            >
              <AppText textRole="footnote" className="font-t3-medium text-foreground-muted">
                {props.variant === "side-sheet" ? gt`Clear` : gt`Clear all`}
              </AppText>
            </Pressable>
          ) : null}
          {props.variant === "side-sheet" && props.onClose !== undefined ? (
            <IconButton
              icon="xmark"
              accessibilityLabel={gt`Close notifications`}
              onPress={props.onClose}
            />
          ) : null}
        </View>
      </View>

      {/* M3 Filter Chips */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        className="grow-0"
        contentContainerClassName="flex-row items-center gap-2 px-4 pb-3"
      >
        <Chip
          label={gt`All (${{ count: items.length }})`}
          selected={filter === "all"}
          icon={filter === "all" ? "checkmark" : undefined}
          onPress={() => setFilter("all")}
        />
        <Chip
          label={gt`Unread (${{ count: unreadCount }})`}
          selected={filter === "unread"}
          icon={filter === "unread" ? "checkmark" : undefined}
          onPress={() => setFilter("unread")}
        />
        <Chip
          label={gt`Needs action (${{ count: actionCount }})`}
          selected={filter === "action"}
          icon={filter === "action" ? "checkmark" : undefined}
          onPress={() => setFilter("action")}
        />
      </ScrollView>

      {/* Grouped M3 Notification List or Empty State */}
      {filtered.length === 0 ? (
        <View className="flex-1 items-center justify-center px-6 pb-10">
          <View className="mb-1 h-13 w-13 items-center justify-center rounded-2xl bg-grouped-card">
            <SymbolView name="bell.badge" size={24} tintColorClassName="accent-icon-muted" />
          </View>
          <EmptyState
            variant="plain"
            title={items.length === 0 ? gt`No notifications yet` : gt`All caught up`}
            detail={
              items.length === 0
                ? gt`Alerts appear here when another thread finishes, fails, or needs input.`
                : gt`No notifications match this filter.`
            }
            actionLabel={items.length > 0 && filter !== "all" ? gt`Show all` : undefined}
            onAction={items.length > 0 && filter !== "all" ? () => setFilter("all") : undefined}
          />
        </View>
      ) : (
        <ScrollView
          className="flex-1"
          contentContainerClassName="gap-2 px-3 pb-12"
          showsVerticalScrollIndicator={false}
        >
          {sections.today.length > 0 ? (
            <View className="gap-2">
              <AppText
                textRole="caption"
                className="px-2 pt-1 font-t3-semibold text-foreground-muted"
              >
                {gt`Today`}
              </AppText>
              {sections.today.map(renderItem)}
            </View>
          ) : null}
          {sections.earlier.length > 0 ? (
            <View className="gap-2 pt-1">
              <AppText
                textRole="caption"
                className="px-2 pt-1 font-t3-semibold text-foreground-muted"
              >
                {gt`Earlier`}
              </AppText>
              {sections.earlier.map(renderItem)}
            </View>
          ) : null}
        </ScrollView>
      )}

      {/* M3 Undo Snackbar */}
      {undo !== null ? (
        <View pointerEvents="box-none" className="absolute right-3 bottom-3 left-3 z-20">
          <Toast
            message={
              undo.kind === "clear" ? gt`Cleared all notifications` : gt`Notification dismissed`
            }
            action={{ label: gt`Undo`, onPress: handleUndo }}
            dismissMode="swipe"
            onDismiss={() => setUndo(null)}
          />
        </View>
      ) : null}
    </View>
  );
}
