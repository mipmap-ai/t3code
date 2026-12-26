import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { cn } from "../../lib/utils";
import { buildThreadRouteParams } from "../../threadRoutes";
import { summarizeTstackFleet } from "../../tstackLoops/tstackLoops.logic";
import {
  tstackLoopsPopoverOpenAtom,
  tstackLoopsStatusAtom,
} from "../../tstackLoops/tstackLoopsStore";
import { TstackFleetOverview, TstackThreeRingsIcon } from "../../tstackLoops/TstackLoopsVisuals";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";

export function SidebarTstackLoopsPill() {
  const gt = useGT();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const open = useAtomValue(tstackLoopsPopoverOpenAtom);
  const setOpen = useAtomSet(tstackLoopsPopoverOpenAtom);
  const { runs } = useAtomValue(tstackLoopsStatusAtom);

  if (runs.length === 0) return null;

  const summary = summarizeTstackFleet(runs);
  const badgeCount = summary.activeCount + summary.pausedCount;
  const label =
    summary.pausedCount > 0
      ? gt`TStack Loops, ${{ count: summary.pausedCount }} paused`
      : badgeCount > 0
        ? gt`TStack Loops, ${{ count: badgeCount }} active`
        : gt`TStack Loops`;

  const badgeToneClass =
    summary.attentionTone === "stopped"
      ? "bg-destructive text-destructive-foreground"
      : summary.attentionTone === "retrying"
        ? "bg-warning text-warning-foreground"
        : "bg-primary text-primary-foreground";

  const handleSelectThread = (environmentId: EnvironmentId, threadId: ThreadId) => {
    setOpen(false);
    if (isMobile) {
      setOpenMobile(false);
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  };

  return (
    <SidebarMenuItem className="relative shrink-0">
      <Popover open={open} onOpenChange={setOpen}>
        <SharedTooltipTrigger
          label={label}
          render={
            <PopoverTrigger
              render={
                <SidebarMenuButton aria-label={label} data-testid="tstack-loops-pill" size="icon">
                  <TstackThreeRingsIcon />
                </SidebarMenuButton>
              }
            />
          }
        />
        {badgeCount > 0 ? (
          <span
            aria-hidden
            data-testid="tstack-loops-pill-count"
            className={cn(
              "pointer-events-none absolute -top-0.5 -right-0.5 min-w-4 rounded-full px-1 text-center text-3xs leading-4 font-medium tabular-nums",
              badgeToneClass,
            )}
          >
            {badgeCount}
          </span>
        ) : null}
        <PopoverPopup
          align="start"
          aria-label={label}
          padding="none"
          side="top"
          sideOffset={6}
          width="md"
          data-testid="tstack-loops-popover"
        >
          <div className="flex flex-col bg-popover/95 text-left text-xs">
            <div className="flex items-center justify-between gap-2 border-b border-border/60 px-3 py-2">
              <PopoverTitle>{gt`TStack Loops (${{ count: runs.length }})`}</PopoverTitle>
            </div>
            <div className="p-2.5">
              <TstackFleetOverview runs={runs} onSelectThread={handleSelectThread} />
            </div>
          </div>
        </PopoverPopup>
      </Popover>
    </SidebarMenuItem>
  );
}
