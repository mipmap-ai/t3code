import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadTagKey } from "@t3tools/contracts/threadTags";

export type SupernovaThreadFilter = "all" | "running" | "favorites";

export interface SupernovaFilterCounts {
  readonly all: number;
  readonly running: number;
  readonly favorites: number;
}

export type SupernovaStatusBandKind = "active" | "activeBots" | "working" | "snoozed" | "settled";

export interface SupernovaStatusBandStyle {
  readonly accent: string;
  readonly wash: string;
  readonly badgeText: string;
}

export const SUPERNOVA_STATUS_BANDS: Readonly<
  Record<"light" | "dark", Readonly<Record<SupernovaStatusBandKind, SupernovaStatusBandStyle>>>
> = {
  dark: {
    active: { accent: "#80d8ae", wash: "rgba(128, 216, 174, 0.11)", badgeText: "#a4ebd0" },
    activeBots: { accent: "#6f9bff", wash: "rgba(111, 155, 255, 0.11)", badgeText: "#a9c2ff" },
    working: { accent: "#ffca78", wash: "rgba(255, 202, 120, 0.11)", badgeText: "#ffe0ab" },
    snoozed: { accent: "#c4a7ff", wash: "rgba(196, 167, 255, 0.11)", badgeText: "#ddc9ff" },
    settled: { accent: "#ff938a", wash: "rgba(255, 147, 138, 0.10)", badgeText: "#ffb8b2" },
  },
  light: {
    active: { accent: "#187453", wash: "rgba(24, 116, 83, 0.08)", badgeText: "#135d42" },
    activeBots: { accent: "#2557e0", wash: "rgba(37, 87, 224, 0.08)", badgeText: "#1d46b4" },
    working: { accent: "#965a04", wash: "rgba(150, 90, 4, 0.08)", badgeText: "#724402" },
    snoozed: { accent: "#6844b6", wash: "rgba(104, 68, 182, 0.08)", badgeText: "#513494" },
    settled: { accent: "#b63834", wash: "rgba(182, 56, 52, 0.08)", badgeText: "#8f2a27" },
  },
};

export type SupernovaFilterCandidate = Pick<
  EnvironmentThreadShell,
  "latestRun" | "runningSubagentCount" | "remoteWorking" | "tags"
>;

export function threadIsRunning(thread: SupernovaFilterCandidate): boolean {
  return (
    thread.latestRun?.status === "running" ||
    thread.latestRun?.status === "queued" ||
    (thread.runningSubagentCount ?? 0) > 0 ||
    thread.remoteWorking === true
  );
}

export function computeSupernovaFilterCounts<T extends SupernovaFilterCandidate>(
  threads: ReadonlyArray<T>,
  isFavorite?: (thread: T) => boolean,
): SupernovaFilterCounts {
  let running = 0;
  let favorites = 0;
  for (const thread of threads) {
    if (isFavorite?.(thread)) favorites += 1;
    if (threadIsRunning(thread)) running += 1;
  }
  return {
    all: threads.length,
    favorites,
    running,
  };
}

export function threadMatchesTagKey(
  thread: Pick<EnvironmentThreadShell, "tags">,
  tagKey: string | null,
): boolean {
  if (tagKey === null) return true;
  const normalizedTarget = threadTagKey(tagKey);
  if (normalizedTarget.length === 0) return true;
  return (thread.tags ?? []).some((tag) => threadTagKey(tag) === normalizedTarget);
}

export function filterThreadsBySupernovaFilter<T extends SupernovaFilterCandidate>(
  threads: ReadonlyArray<T>,
  filter: SupernovaThreadFilter,
  selectedTagKey: string | null = null,
  isFavorite?: (thread: T) => boolean,
): ReadonlyArray<T> {
  return threads.filter((thread) => {
    if (!threadMatchesTagKey(thread, selectedTagKey)) return false;
    if (filter === "favorites") return isFavorite?.(thread) === true;
    if (filter === "running") return threadIsRunning(thread);
    return true;
  });
}

export function shouldFlattenSupernovaThreadList(
  filter: SupernovaThreadFilter,
  selectedTagKey: string | null,
): boolean {
  return filter === "favorites" || filter === "running" || selectedTagKey !== null;
}

export interface SupernovaFilterBarLayout {
  readonly horizontalPadding: number;
  readonly row1PaddingTop: number;
  readonly hasActiveFilter: boolean;
  readonly showTagMenu: boolean;
  readonly showResetButton: boolean;
  readonly showSecondaryTagRow: boolean;
  readonly showInlineControls: boolean;
  readonly showWatchButton: boolean;
}

export function deriveSupernovaFilterBarLayout(input: {
  readonly filter: SupernovaThreadFilter;
  readonly tagCount: number;
  readonly selectedTagKey: string | null;
  readonly hasMatchedSelectedTag: boolean;
  readonly hasWatch: boolean;
  readonly sidebarSurface?: boolean;
  readonly gutter?: number;
  readonly platformOS: "android" | "ios" | "web" | "macos" | "windows";
}): SupernovaFilterBarLayout {
  const hasActiveFilter = input.filter !== "all" || input.selectedTagKey !== null;
  const showTagMenu = input.tagCount > 0;
  const showResetButton = hasActiveFilter;
  const showSecondaryTagRow = input.hasMatchedSelectedTag;
  return {
    horizontalPadding: (input.sidebarSurface ? 12 : 16) + (input.gutter ?? 0),
    row1PaddingTop: input.platformOS === "android" ? 6 : 2,
    hasActiveFilter,
    showTagMenu,
    showResetButton,
    showSecondaryTagRow,
    showInlineControls: !showSecondaryTagRow && (showTagMenu || showResetButton),
    showWatchButton: showSecondaryTagRow && input.hasWatch,
  };
}
