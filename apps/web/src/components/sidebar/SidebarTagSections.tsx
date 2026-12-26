import type { ThreadTagColor } from "@t3tools/contracts/threadTags";
import { useGT } from "gt-react";
import { useTagWatch } from "../../state/threadTags";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ChevronDownIcon, EyeIcon, TagIcon } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";

import { cn } from "~/lib/utils";
import { attachSidebarTree } from "../../lib/sidebarTree";
import { THREAD_TAG_COLOR_VALUES } from "../threadTagColors";

function SidebarTagSectionHeader(props: {
  readonly sectionKey: string;
  readonly label: string;
  readonly color: ThreadTagColor;
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: (sectionKey: string) => void;
}) {
  const gt = useGT();
  const watch = useTagWatch(props.sectionKey);
  const label = (watch?.watching ? gt`Stop watching` : gt`Watch for changes`) + " #" + props.label;
  return (
    <li
      data-testid="sidebar-tag-header"
      data-thread-selection-safe
      data-tag-section={props.sectionKey}
      data-tag-color={props.color}
      data-tag-count={props.count}
      className="relative mx-0.5 flex h-8 list-none items-center"
      style={{ "--sidebar-tag-color": THREAD_TAG_COLOR_VALUES[props.color] } as CSSProperties}
    >
      <button
        type="button"
        data-sidebar-row={`tag:${props.sectionKey}`}
        data-testid="sidebar-tag-section-toggle"
        aria-expanded={props.expanded}
        onClick={() => props.onToggle(props.sectionKey)}
        className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs font-medium text-sidebar-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
      >
        <span className="flex min-w-0 items-center gap-1.5 uppercase tracking-wider">
          <TagIcon
            aria-hidden
            data-testid="sidebar-tag-icon"
            className="size-3 shrink-0"
            style={{ color: "var(--sidebar-tag-color)" }}
          />
          <span className="truncate">{props.label}</span>
        </span>
        <span aria-hidden className="h-px min-w-2 flex-1 bg-sidebar-border/50" />
        <span data-testid="sidebar-tag-count" className="font-normal tabular-nums">
          {props.count}
        </span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3 shrink-0 transition-transform", !props.expanded && "-rotate-90")}
        />
      </button>
      {watch && (
        <SharedTooltipTrigger
          label={label}
          render={
            <Button
              data-sidebar-action-for={`tag:${props.sectionKey}`}
              size="icon-xs"
              variant="ghost-muted"
              aria-label={label}
              aria-pressed={watch.watching}
              disabled={watch.pending}
              onClick={() => void watch.toggle()}
            />
          }
        >
          <EyeIcon
            aria-hidden
            className={watch.watching ? "text-primary" : undefined}
            fill={watch.watching ? "currentColor" : "none"}
            fillOpacity={0.25}
          />
        </SharedTooltipTrigger>
      )}
    </li>
  );
}

/** Tag sections sit in their own list so status sections' sibling-based theme rules stop above them. */
export function SidebarTagSections(props: {
  readonly sections: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly color: ThreadTagColor;
    readonly count: number;
    /** Rendered rows; empty while the section is collapsed. */
    readonly rows: ReadonlyArray<ReactNode>;
  }>;
  readonly collapsedKeys: ReadonlySet<string>;
  readonly onToggle: (sectionKey: string) => void;
}) {
  if (props.sections.length === 0) return null;
  return (
    <ul
      ref={attachSidebarTree}
      role="presentation"
      data-testid="sidebar-tag-sections"
      className="mt-2 flex flex-col gap-px"
    >
      {props.sections.flatMap((section) => [
        <SidebarTagSectionHeader
          key={`tag-header:${section.key}`}
          sectionKey={section.key}
          label={section.label}
          color={section.color}
          count={section.count}
          expanded={!props.collapsedKeys.has(section.key)}
          onToggle={props.onToggle}
        />,
        ...section.rows,
      ])}
    </ul>
  );
}
