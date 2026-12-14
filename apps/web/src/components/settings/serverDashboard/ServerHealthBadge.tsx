import { useGT } from "gt-react";

import { cn } from "~/lib/utils";

import { durationParts, type ServerHealth } from "./serverDashboard.logic";

export function useDurationLabel() {
  const gt = useGT();
  return (ms: number) => {
    const { unit, value } = durationParts(ms);
    switch (unit) {
      case "s":
        return gt({ context: "duration in seconds, abbreviated" })`${{ value }}s`;
      case "m":
        return gt({ context: "duration in minutes, abbreviated" })`${{ value }}m`;
      case "h":
        return gt({ context: "duration in hours, abbreviated" })`${{ value }}h`;
      case "d":
        return gt({ context: "duration in days, abbreviated" })`${{ value }}d`;
    }
  };
}

const TONE: Record<ServerHealth, string> = {
  checking: "bg-muted-foreground/60",
  healthy: "bg-success",
  degraded: "bg-warning",
  unresponsive: "bg-destructive",
  connecting: "bg-muted-foreground/60",
  offline: "bg-muted-foreground/40",
  disabled: "bg-muted-foreground/30",
};

function useHealthLabel() {
  const gt = useGT();
  return (health: ServerHealth) => {
    switch (health) {
      case "checking":
        return gt({ context: "server health, waiting for its first reading" })`Checking…`;
      case "healthy":
        return gt({ context: "server health" })`Healthy`;
      case "degraded":
        return gt({ context: "server health" })`Under pressure`;
      case "unresponsive":
        return gt({ context: "server health" })`Not responding`;
      case "connecting":
        return gt({ context: "server health" })`Connecting…`;
      case "offline":
        return gt({ context: "server health" })`Offline`;
      case "disabled":
        return gt({ context: "server health" })`Turned off`;
    }
  };
}

export function ServerHealthBadge({
  health,
  className,
}: {
  readonly health: ServerHealth;
  readonly className?: string;
}) {
  const label = useHealthLabel()(health);
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs font-medium", className)}>
      <span aria-hidden className={cn("size-2 rounded-full", TONE[health])} />
      {label}
    </span>
  );
}
