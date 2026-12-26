import type { DesktopConnectionProbe } from "@t3tools/contracts/ipc";
import { useEffect, useState } from "react";

/**
 * Probes desktop Tailscale / interface health only while `active` is true (an environment is
 * disconnected or reconnecting), and re-probes when the window regains focus or comes online.
 */
export function useDesktopConnectionProbe(active: boolean): DesktopConnectionProbe | null {
  const [probe, setProbe] = useState<DesktopConnectionProbe | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to desktop IPC health probe and window focus/online events while disconnected
  useEffect(() => {
    if (!active) return;
    const readProbe = window.desktopBridge?.probeConnectionHealth;
    if (!readProbe) return;

    let cancelled = false;
    const run = () => {
      void readProbe().then(
        (result) => {
          if (!cancelled) setProbe(result);
        },
        () => undefined,
      );
    };

    run();
    window.addEventListener("focus", run);
    window.addEventListener("online", run);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", run);
      window.removeEventListener("online", run);
    };
  }, [active]);

  return active ? probe : null;
}
