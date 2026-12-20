import { MaximizeIcon, MinimizeIcon } from "lucide-react";
import { type KeyboardEvent, type PointerEvent, useEffect, useState } from "react";
import { useGT } from "gt-react";

import { TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR } from "~/components/chat/composerFocusRedirect";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

import { PREVIEW_MINI_PLAYER_GRIP_HEIGHT } from "./previewMiniPlayerLayout";

/** Expanded is view state only: the stored size and position stay put, so restoring is exact. */
export function usePreviewMiniPlayerExpansion(view: Window) {
  const [expanded, setExpanded] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- window keydown listener restores an expanded player on Escape
  useEffect(() => {
    if (!expanded) return;
    const restoreOnEscape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        view.document.querySelector(TYPE_TO_FOCUS_FLOATING_LAYER_SELECTOR)
      )
        return;
      // The focused composer consumes Escape before it bubbles to the window.
      event.stopPropagation();
      event.preventDefault();
      setExpanded(false);
    };
    view.addEventListener("keydown", restoreOnEscape, true);
    return () => view.removeEventListener("keydown", restoreOnEscape, true);
  }, [expanded, view]);
  return { expanded, toggleExpanded: () => setExpanded((value) => !value) };
}

interface GripHandlers {
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  readonly onLostPointerCapture: (event: PointerEvent<HTMLElement>) => void;
}

/**
 * The strip above a floating preview: a centered move grip (drag, arrow keys, double-click to
 * expand) and the expand/restore toggle over the right corner. Expanded, only the toggle shows.
 */
export function PreviewMiniPlayerGrips({
  expanded,
  onToggleExpanded,
  onNudge,
  grip,
}: {
  readonly expanded: boolean;
  readonly onToggleExpanded: () => void;
  readonly onNudge: (key: string) => boolean;
  readonly grip: GripHandlers;
}) {
  const gt = useGT();
  const toggleLabel = expanded ? gt`Restore size` : gt`Expand to conversation`;
  const onGripKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (onNudge(event.key)) event.preventDefault();
  };
  return (
    <div
      data-preview-mini-player-grips
      className="pointer-events-none absolute inset-x-0 z-[49] [-webkit-app-region:no-drag] flex items-center justify-center"
      style={{ top: -PREVIEW_MINI_PLAYER_GRIP_HEIGHT, height: PREVIEW_MINI_PLAYER_GRIP_HEIGHT - 4 }}
    >
      {expanded ? null : (
        <button
          type="button"
          data-preview-mini-player-grip
          aria-label={gt`Move preview with arrow keys`}
          className="pointer-events-auto flex h-5 w-16 max-w-[calc(100%-52px)] touch-none cursor-grab items-center justify-center surface-glass rounded-full border border-border/60 shadow-sm hover:border-border focus-visible:outline-2 focus-visible:outline-ring active:cursor-grabbing"
          onKeyDown={onGripKeyDown}
          onDoubleClick={onToggleExpanded}
          {...grip}
        >
          <span aria-hidden className="h-1 w-9 max-w-3/5 rounded-full bg-muted-foreground/70" />
        </button>
      )}
      <SharedTooltipTrigger
        render={
          <Button
            variant="glass"
            size="icon-xs"
            data-preview-mini-player-expand={expanded ? "restore" : "expand"}
            aria-label={toggleLabel}
            className="pointer-events-auto absolute right-0"
            onClick={onToggleExpanded}
          />
        }
        label={toggleLabel}
      >
        {expanded ? <MinimizeIcon /> : <MaximizeIcon />}
      </SharedTooltipTrigger>
    </div>
  );
}
