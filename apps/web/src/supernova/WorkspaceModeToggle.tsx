import { T, useGT } from "gt-react";
import { useEffect, useRef } from "react";

import { useSidebar } from "../components/ui/sidebar";
import { cn } from "../lib/utils";
import "./workspace.css";
import { useWorkspaceMode } from "./workspaceState";

/**
 * Studio keeps the sidebar; Focus hides it and the side panels, and sets reading type. Focus holds only while the
 * sidebar stays hidden, so opening it any other way reads as Studio. Switching never remounts the
 * conversation, so the draft and scroll position stay where they were.
 */
export function WorkspaceModeToggle({ onEnterFocus }: { onEnterFocus: () => void }) {
  const gt = useGT();
  const [chosen, setChosen] = useWorkspaceMode();
  const { open, setOpen, isMobile } = useSidebar();
  const sidebarBeforeFocus = useRef(true);
  const mode = chosen === "focus" && !open && !isMobile ? "focus" : "studio";

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the document's reading-type attribute in step with the layout while the conversation is mounted
  useEffect(() => {
    document.documentElement.dataset.workspaceMode = mode;
    return () => {
      delete document.documentElement.dataset.workspaceMode;
    };
  }, [mode]);

  const choose = (next: "studio" | "focus") => {
    if (next === mode) return;
    setChosen(next);
    if (next === "focus") {
      sidebarBeforeFocus.current = open;
      setOpen(false);
      onEnterFocus();
    } else if (sidebarBeforeFocus.current) {
      setOpen(true);
    }
  };

  // A phone-width sidebar is a sheet over the conversation, so there is no layout to switch.
  if (isMobile) return null;

  return (
    <div
      role="group"
      aria-label={gt`Working layout`}
      className="flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5 [-webkit-app-region:no-drag]"
      data-testid="supernova-workspace-mode"
    >
      {(["studio", "focus"] as const).map((value) => (
        <button
          key={value}
          type="button"
          aria-pressed={mode === value}
          data-testid={`supernova-workspace-mode-${value}`}
          onClick={() => choose(value)}
          className={cn(
            "rounded-md px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring motion-reduce:transition-none",
            mode === value && "bg-background text-foreground shadow-xs",
          )}
        >
          {value === "studio" ? <T>Studio</T> : <T>Focus</T>}
        </button>
      ))}
    </div>
  );
}
