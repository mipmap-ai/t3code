import * as ReactNavigation from "@react-navigation/native";
import type { NavigationProp, ParamListBase, RouteProp } from "@react-navigation/native";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useId,
  useRef,
  useSyncExternalStore,
} from "react";

import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";

const EMPTY_NAVIGATION_CONTEXT = createContext<NavigationProp<ParamListBase> | undefined>(
  undefined,
);
const EMPTY_ROUTE_CONTEXT = createContext<RouteProp<ParamListBase> | undefined>(undefined);

export const IOS_VOICE_PILL_CHROME_CLEARANCE = 64;
const VOICE_PILL_DEFAULT_CLEARANCE = 12;

export type VoicePillBottomClearance =
  | { readonly kind: "window"; readonly bottom: number }
  | { readonly kind: "safeArea"; readonly offset: number }
  | { readonly kind: "sticky"; readonly bottom: number; readonly keyboardOffset: number };

const entries = new Map<string, VoicePillBottomClearance>();
const listeners = new Set<() => void>();
let snapshot: ReadonlyArray<VoicePillBottomClearance> = [];

function clearancesEqual(a: VoicePillBottomClearance, b: VoicePillBottomClearance): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "window":
      return b.kind === "window" && a.bottom === b.bottom;
    case "safeArea":
      return b.kind === "safeArea" && a.offset === b.offset;
    case "sticky":
      return b.kind === "sticky" && a.bottom === b.bottom && a.keyboardOffset === b.keyboardOffset;
  }
}

export function setVoicePillBottomClearance(
  id: string,
  clearance: VoicePillBottomClearance | null,
): void {
  const previous = entries.get(id);
  if (clearance === null) {
    if (!entries.delete(id)) return;
  } else {
    if (previous !== undefined && clearancesEqual(previous, clearance)) return;
    entries.set(id, clearance);
  }
  snapshot = Array.from(entries.values());
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): ReadonlyArray<VoicePillBottomClearance> {
  return snapshot;
}

export function resolveVoicePillBottom(input: {
  readonly platform: string;
  readonly safeAreaBottom: number;
  readonly keyboardHeight: number;
  readonly clearances: ReadonlyArray<VoicePillBottomClearance>;
}): number {
  const safeFloor = Math.max(input.safeAreaBottom, VOICE_PILL_DEFAULT_CLEARANCE);
  const keyboardFloor =
    input.keyboardHeight > 0 ? input.keyboardHeight + VOICE_PILL_DEFAULT_CLEARANCE : 0;
  if (input.clearances.length === 0) {
    const fallback =
      input.platform === "ios"
        ? safeFloor + IOS_VOICE_PILL_CHROME_CLEARANCE
        : safeFloor + VOICE_PILL_DEFAULT_CLEARANCE;
    return Math.max(fallback, keyboardFloor);
  }
  let resolved = Math.max(safeFloor + VOICE_PILL_DEFAULT_CLEARANCE, keyboardFloor);
  for (const entry of input.clearances) {
    const height =
      entry.kind === "window"
        ? entry.bottom
        : entry.kind === "safeArea"
          ? input.safeAreaBottom + entry.offset
          : entry.bottom +
            (input.keyboardHeight > 0
              ? Math.max(0, input.keyboardHeight - entry.keyboardOffset)
              : 0);
    if (height > resolved) resolved = height;
  }
  return resolved;
}

function useVoicePillOwnerActive(active: boolean): boolean {
  const navigation = use(
    "NavigationContext" in ReactNavigation
      ? ReactNavigation.NavigationContext
      : EMPTY_NAVIGATION_CONTEXT,
  );
  const route = use(
    "NavigationRouteContext" in ReactNavigation
      ? ReactNavigation.NavigationRouteContext
      : EMPTY_ROUTE_CONTEXT,
  );
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active !== false;
  const hasScreenRoute = route !== undefined && navigation !== undefined;
  const subscribeFocus = useCallback(
    (onStoreChange: () => void) => {
      if (!hasScreenRoute) return () => {};
      const unsubFocus = navigation.addListener("focus", onStoreChange);
      const unsubBlur = navigation.addListener("blur", onStoreChange);
      return () => {
        unsubFocus();
        unsubBlur();
      };
    },
    [hasScreenRoute, navigation],
  );
  const routeFocused = useSyncExternalStore(subscribeFocus, () =>
    hasScreenRoute ? navigation.isFocused() : true,
  );

  return active && tabActive && routeFocused;
}

export function useVoicePillBottomClearance(clearance: VoicePillBottomClearance | null): void {
  const id = useId();
  const ownerActive = useVoicePillOwnerActive(clearance !== null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the active screen's bottom chrome clearance to the global voice pill overlay store
  useEffect(() => {
    setVoicePillBottomClearance(id, ownerActive ? clearance : null);
  }, [clearance, id, ownerActive]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the registered clearance when the screen unmounts
  useEffect(() => () => setVoicePillBottomClearance(id, null), [id]);
}

export function useVoicePillStickyClearance(input: {
  readonly active: boolean;
  readonly fallbackHeight: number;
  readonly baseBottom: number;
  readonly keyboardOffset: number;
}): (measuredHeight: number) => void {
  const id = useId();
  const ownerActive = useVoicePillOwnerActive(input.active);
  const measuredHeightRef = useRef<number | null>(null);
  const latestRef = useRef({
    ownerActive,
    baseBottom: input.baseBottom,
    keyboardOffset: input.keyboardOffset,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes sticky composer clearance without re-rendering the screen on layout updates
  useEffect(() => {
    latestRef.current = {
      ownerActive,
      baseBottom: input.baseBottom,
      keyboardOffset: input.keyboardOffset,
    };
    if (!ownerActive) {
      setVoicePillBottomClearance(id, null);
      return;
    }
    setVoicePillBottomClearance(id, {
      kind: "sticky",
      bottom: input.baseBottom + (measuredHeightRef.current ?? input.fallbackHeight),
      keyboardOffset: input.keyboardOffset,
    });
  }, [id, input.baseBottom, input.fallbackHeight, input.keyboardOffset, ownerActive]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the registered clearance when the screen unmounts
  useEffect(() => () => setVoicePillBottomClearance(id, null), [id]);

  return useCallback(
    (measuredHeight: number) => {
      measuredHeightRef.current = measuredHeight;
      const latest = latestRef.current;
      if (!latest.ownerActive) return;
      setVoicePillBottomClearance(id, {
        kind: "sticky",
        bottom: latest.baseBottom + measuredHeight,
        keyboardOffset: latest.keyboardOffset,
      });
    },
    [id],
  );
}

export function useResolvedVoicePillBottom(input: {
  readonly platform: string;
  readonly safeAreaBottom: number;
  readonly keyboardHeight: number;
}): number {
  const clearances = useSyncExternalStore(subscribe, getSnapshot);
  return resolveVoicePillBottom({ ...input, clearances });
}
