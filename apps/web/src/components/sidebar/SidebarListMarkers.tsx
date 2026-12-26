import { CollapsibleSectionHeader } from "../ui/collapsible-section-header";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { type ReactNode, useLayoutEffect } from "react";
import { cn } from "~/lib/utils";
import { useFeatureEnabled } from "~/featureControls";
import {
  animateSidebarLayoutChanges,
  sidebarMarkerId,
  type SidebarListMarker,
} from "../Sidebar.logic";
import "./SidebarActiveHeader.css";
import { SIDEBAR_SORTABLE_DRAG_DISABLED } from "./SidebarThreadRow";

function SortableSidebarMarker(props: {
  marker: SidebarListMarker;
  className?: string;
  children?: ReactNode;
  revealOverflow?: boolean;
  "data-testid"?: string;
  "data-active-count"?: number | undefined;
}) {
  const { node, setNodeRef, transform, transition } = useSortable({
    id: sidebarMarkerId(props.marker),
    disabled: SIDEBAR_SORTABLE_DRAG_DISABLED,
    animateLayoutChanges: animateSidebarLayoutChanges,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the projected drop box inside the scroll viewport as drag transforms move it
  useLayoutEffect(() => {
    if (props.revealOverflow && transform?.y !== undefined) {
      node.current?.firstElementChild?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [node, props.revealOverflow, transform?.y]);
  return (
    <li
      ref={setNodeRef}
      data-thread-selection-safe
      data-testid={props["data-testid"]}
      data-active-count={props["data-active-count"]}
      className={cn("list-none", props.className)}
      style={{
        transform: CSS.Translate.toString(transform),
        transition: props.marker.endsWith("-placeholder") ? "none" : transition,
        visibility: transform?.scaleY === 0 ? "hidden" : undefined,
      }}
    >
      {props.children}
    </li>
  );
}

export function SidebarSectionPlaceholder(props: {
  marker: "active-placeholder" | "settled-placeholder";
  label: string;
  showHint: boolean;
  isDropTarget: boolean;
}) {
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className="relative mx-0.5 -mb-px h-0"
      // Revealing on every drag scrolls the list out from under the pointer.
      revealOverflow={
        props.marker === "settled-placeholder" && props.showHint && props.isDropTarget
      }
    >
      {props.showHint ? (
        <div
          className={cn(
            "absolute inset-x-0 top-0 flex h-9 items-center justify-center rounded-md border border-dashed border-sidebar-foreground/25 text-xs text-sidebar-foreground/80",
            props.isDropTarget && "border-primary/40 bg-primary/5 text-primary",
          )}
        >
          {props.label}
        </div>
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarDragBoundary(props: {
  marker: "pinned-header" | "pinned-divider";
  label: string;
  visible: boolean;
  isDropTarget: boolean;
  activeCount?: number | undefined;
  activeToggle?: { expanded: boolean; onToggle: () => void } | undefined;
}) {
  const stickySectionHeadersEnabled = useFeatureEnabled("stickySectionHeaders");
  const activeCount = stickySectionHeadersEnabled ? props.activeCount : undefined;
  const showActiveHeader = !props.visible && activeCount !== undefined;
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      data-active-count={activeCount}
      className={cn(
        "relative mx-0.5",
        props.visible
          ? "pointer-events-none -mb-px h-6"
          : showActiveHeader
            ? "h-8"
            : "pointer-events-none -mb-px h-0",
      )}
    >
      {props.visible ? (
        <div className="sidebar-drag-boundary-label absolute inset-x-2 top-1 flex h-4 items-center gap-2">
          <span
            className={cn(
              "shrink-0 text-xs font-medium",
              props.isDropTarget ? "text-primary" : "text-sidebar-foreground/80",
            )}
          >
            {props.label}
          </span>
          <span
            aria-hidden
            className={cn(
              "h-px flex-1",
              props.isDropTarget ? "bg-primary/50" : "bg-sidebar-foreground/25",
            )}
          />
          {activeCount !== undefined ? (
            <span
              data-testid="sidebar-active-count"
              className={cn(
                "shrink-0 text-xs font-normal tabular-nums",
                props.isDropTarget ? "text-primary" : "text-sidebar-foreground/80",
              )}
            >
              {activeCount}
            </span>
          ) : null}
        </div>
      ) : showActiveHeader ? (
        props.activeToggle ? (
          <CollapsibleSectionHeader
            data-sidebar-row="shelf:active"
            onClick={props.activeToggle.onToggle}
            expanded={props.activeToggle.expanded}
            tone={props.isDropTarget ? "accent" : "muted"}
            data-testid="sidebar-active-header-row"
            accessory={
              <span data-testid="sidebar-active-count" className="font-normal tabular-nums">
                {activeCount}
              </span>
            }
          >
            {props.label}
          </CollapsibleSectionHeader>
        ) : (
          <div
            data-testid="sidebar-active-header-row"
            className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs font-medium text-sidebar-muted-foreground"
          >
            <span className="min-w-0 truncate">{props.label}</span>
            <span aria-hidden className="invisible h-px min-w-2 flex-1 bg-sidebar-border/50" />
            <span data-testid="sidebar-active-count" className="font-normal tabular-nums">
              {activeCount}
            </span>
          </div>
        )
      ) : null}
    </SortableSidebarMarker>
  );
}

export function SidebarSectionHeader(props: {
  marker: "active-bots-header" | "working-header" | "snoozed-header" | "settled-header";
  label: string;
  /** A muted trailing count. */
  count: number;
  className?: string;
  dragging?: boolean;
  isDropTarget?: boolean;
  toggle: { expanded: boolean; onToggle: () => void };
}) {
  const shelf =
    props.marker === "active-bots-header"
      ? "active-bots"
      : props.marker === "working-header"
        ? "working"
        : props.marker === "snoozed-header"
          ? "snoozed"
          : "settled";
  return (
    <SortableSidebarMarker
      marker={props.marker}
      data-testid={`sidebar-${props.marker}`}
      className={cn("relative mx-0.5 h-8", props.className)}
    >
      <CollapsibleSectionHeader
        data-sidebar-row={props.count > 0 ? `shelf:${shelf}` : undefined}
        onClick={props.count > 0 ? props.toggle.onToggle : undefined}
        expanded={props.count > 0 ? props.toggle.expanded : undefined}
        tone={props.isDropTarget ? "accent" : props.dragging ? "emphasized" : "muted"}
        data-testid={props.count > 0 ? `sidebar-${shelf}-shelf-toggle` : undefined}
        accessory={<span className="font-normal tabular-nums">{props.count}</span>}
      >
        {props.label}
      </CollapsibleSectionHeader>
    </SortableSidebarMarker>
  );
}
