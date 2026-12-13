import { T, useGT } from "gt-react";

import { cn } from "../lib/utils";
import type { ThreadFilter, ThreadFilterCounts } from "./workspace.logic";
import { useThreadFilter } from "./workspaceState";

/** All, Needs you and Running views of the open threads, each with its count. */
export function SidebarThreadFilters({ counts }: { counts: ThreadFilterCounts }) {
  const gt = useGT();
  const [filter, setFilter] = useThreadFilter();
  const options: ReadonlyArray<{ value: ThreadFilter; label: React.ReactNode; count: number }> = [
    { value: "all", label: <T>All</T>, count: counts.all },
    { value: "needs", label: <T>Needs you</T>, count: counts.needs },
    { value: "running", label: <T>Running</T>, count: counts.running },
  ];
  return (
    // Below the header in its group, so the header buttons' wider touch targets reach over this row.
    <div
      role="group"
      aria-label={gt`Show threads`}
      className="relative -z-1 mx-1 mt-1 flex items-center justify-between gap-px border-b border-sidebar-border"
      data-testid="supernova-thread-filters"
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={filter === option.value}
          data-testid={`supernova-thread-filter-${option.value}`}
          data-filter={option.value}
          onClick={() => setFilter(option.value)}
          className={cn(
            "relative inline-flex h-8 items-center gap-1 rounded-sm px-1.5 text-xs text-sidebar-muted-foreground hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
            filter === option.value &&
              "font-semibold text-sidebar-foreground after:absolute after:inset-x-0 after:-bottom-px after:h-0.5 after:rounded-full after:bg-primary",
          )}
        >
          {option.label}
          <b
            className={cn(
              "font-mono text-3xs font-medium tabular-nums",
              option.value === "needs" && option.count > 0 && "text-warning",
              option.value === "running" && option.count > 0 && "text-info",
            )}
          >
            {option.count}
          </b>
        </button>
      ))}
    </div>
  );
}
