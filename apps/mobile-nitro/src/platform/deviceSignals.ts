import type { NetworkPath } from "app-t3platform";
import { useSyncExternalStore } from "react";

import { t3Platform } from "./native.ts";
import { markPerf } from "./startupTrace.ts";

// T3Platform takes one native listener per signal; these fan each out to every subscriber.

type Listener<A> = (value: A) => void;

const appStateListeners = new Set<Listener<string>>();
const networkPathListeners = new Set<Listener<NetworkPath>>();

export function currentAppState(): string {
  return t3Platform().getAppState();
}

export function lastBackgroundDurationMs(): number | undefined {
  return t3Platform().getLastBackgroundDurationMs();
}

export function currentNetworkPath(): NetworkPath {
  return t3Platform().getNetworkPath();
}

/** Calls `listener` with each new app state (`active`, `inactive`, `background`). */
export function onAppStateChange(listener: Listener<string>): () => void {
  if (appStateListeners.size === 0) {
    t3Platform().setAppStateListener((state) => {
      // Once per change, however many subscribers there are.
      if (state !== "inactive") markPerf(`app:${state}`);
      // Refreshing an atom can synchronously replace its listener during dispatch.
      const snapshot = [...appStateListeners];
      for (const each of snapshot) {
        if (appStateListeners.has(each)) each(state);
      }
    });
  }
  appStateListeners.add(listener);
  return () => {
    appStateListeners.delete(listener);
    if (appStateListeners.size === 0) t3Platform().setAppStateListener(undefined);
  };
}

/** Calls `listener` with each network path change, including moves between interfaces. */
export function onNetworkPathChange(listener: Listener<NetworkPath>): () => void {
  if (networkPathListeners.size === 0) {
    t3Platform().setNetworkPathListener((path) => {
      for (const each of networkPathListeners) each(path);
    });
  }
  networkPathListeners.add(listener);
  return () => {
    networkPathListeners.delete(listener);
    if (networkPathListeners.size === 0) t3Platform().setNetworkPathListener(undefined);
  };
}

let cachedNetworkPath: NetworkPath | null = null;

function networkPathSnapshot(): NetworkPath {
  const next = currentNetworkPath();
  if (
    cachedNetworkPath !== null &&
    cachedNetworkPath.status === next.status &&
    cachedNetworkPath.kind === next.kind &&
    cachedNetworkPath.vpn === next.vpn
  ) {
    return cachedNetworkPath;
  }
  cachedNetworkPath = next;
  return next;
}

/** Reactive subscription to the device's current network path, including VPN state on Android. */
export function useNetworkPath(): NetworkPath {
  return useSyncExternalStore(onNetworkPathChange, networkPathSnapshot, networkPathSnapshot);
}
