import { useSyncExternalStore } from "react";

export const FEATURE_CONTROLS_STORAGE_KEY = "mipmap:feature-controls:v1";
const FEATURE_CONTROLS_CHANGE_EVENT = "mipmap:feature_controls_change";

export const FEATURE_CONTROL_KEYS = [
  "turnBookmarks",
  "threadTags",
  "workTimestamps",
  "stickySectionHeaders",
  "musicVisualizer",
  "duplicateView",
  "notificationCenter",
  "supernovaWorkspace",
  "modelEvalsSidebarPill",
  "environmentPatchDetails",
  "waitingOnYou",
] as const;

export type FeatureControlKey = (typeof FEATURE_CONTROL_KEYS)[number];

export type FeatureControls = Readonly<Record<FeatureControlKey, boolean>>;

export const DEFAULT_FEATURE_CONTROLS: FeatureControls = {
  turnBookmarks: true,
  threadTags: true,
  workTimestamps: true,
  stickySectionHeaders: true,
  musicVisualizer: true,
  duplicateView: true,
  notificationCenter: true,
  supernovaWorkspace: true,
  modelEvalsSidebarPill: true,
  environmentPatchDetails: true,
  waitingOnYou: true,
};

let fallbackSerialized: string | null = null;
let cachedSerialized: string | null | undefined;
let cachedSnapshot: FeatureControls = DEFAULT_FEATURE_CONTROLS;
const listeners = new Set<() => void>();
let windowListenersAttached = false;

function hasWindow(): boolean {
  return typeof window !== "undefined";
}

function readRawSerialized(): string | null {
  if (!hasWindow()) {
    return fallbackSerialized;
  }
  try {
    return window.localStorage.getItem(FEATURE_CONTROLS_STORAGE_KEY);
  } catch {
    return fallbackSerialized;
  }
}

function writeRawSerialized(serialized: string | null): void {
  fallbackSerialized = serialized;
  if (!hasWindow()) {
    return;
  }
  try {
    if (serialized === null) {
      window.localStorage.removeItem(FEATURE_CONTROLS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(FEATURE_CONTROLS_STORAGE_KEY, serialized);
    }
  } catch {
    // Keep in-memory fallback snapshot when storage writes are blocked.
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalizes any persisted or partial payload into a complete FeatureControls object.
 * Missing or non-boolean keys safely fall back to their default (`true`), and unknown
 * keys are ignored.
 */
export function parseFeatureControls(raw: unknown): FeatureControls {
  if (!isPlainRecord(raw)) {
    return DEFAULT_FEATURE_CONTROLS;
  }

  let changedFromDefault = false;
  const next: Record<FeatureControlKey, boolean> = { ...DEFAULT_FEATURE_CONTROLS };
  for (const key of FEATURE_CONTROL_KEYS) {
    const candidate = raw[key];
    if (typeof candidate === "boolean") {
      next[key] = candidate;
      if (candidate !== DEFAULT_FEATURE_CONTROLS[key]) {
        changedFromDefault = true;
      }
    }
  }

  return changedFromDefault ? next : DEFAULT_FEATURE_CONTROLS;
}

function decodeSerialized(serialized: string | null): FeatureControls {
  if (serialized === null) {
    return DEFAULT_FEATURE_CONTROLS;
  }
  try {
    return parseFeatureControls(JSON.parse(serialized));
  } catch {
    return DEFAULT_FEATURE_CONTROLS;
  }
}

function areControlsEqual(left: FeatureControls, right: FeatureControls): boolean {
  for (const key of FEATURE_CONTROL_KEYS) {
    if (left[key] !== right[key]) {
      return false;
    }
  }
  return true;
}

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

function syncSnapshotFromStorage(): FeatureControls {
  const serialized = readRawSerialized();
  if (serialized === cachedSerialized) {
    return cachedSnapshot;
  }
  const decoded = decodeSerialized(serialized);
  cachedSerialized = serialized;
  if (!areControlsEqual(cachedSnapshot, decoded)) {
    cachedSnapshot = decoded;
  }
  return cachedSnapshot;
}

function handleExternalStorageChange(event: StorageEvent): void {
  if (event.key !== null && event.key !== FEATURE_CONTROLS_STORAGE_KEY) {
    return;
  }
  const previous = cachedSnapshot;
  const next = syncSnapshotFromStorage();
  if (!areControlsEqual(previous, next)) {
    emitChange();
  }
}

function handleSameTabChange(): void {
  const previous = cachedSnapshot;
  const next = syncSnapshotFromStorage();
  if (!areControlsEqual(previous, next)) {
    emitChange();
  }
}

function ensureWindowListeners(): void {
  if (windowListenersAttached || !hasWindow()) {
    return;
  }
  windowListenersAttached = true;
  window.addEventListener("storage", handleExternalStorageChange);
  window.addEventListener(FEATURE_CONTROLS_CHANGE_EVENT, handleSameTabChange);
}

function maybeDetachWindowListeners(): void {
  if (!windowListenersAttached || listeners.size > 0 || !hasWindow()) {
    return;
  }
  windowListenersAttached = false;
  window.removeEventListener("storage", handleExternalStorageChange);
  window.removeEventListener(FEATURE_CONTROLS_CHANGE_EVENT, handleSameTabChange);
}

export function getFeatureControls(): FeatureControls {
  return syncSnapshotFromStorage();
}

export function isFeatureEnabled(key: FeatureControlKey): boolean {
  return getFeatureControls()[key];
}

export function hasModifiedFeatureControls(
  controls: FeatureControls = getFeatureControls(),
): boolean {
  return !areControlsEqual(controls, DEFAULT_FEATURE_CONTROLS);
}

export function getDisabledFeatureControlKeys(
  controls: FeatureControls = getFeatureControls(),
): ReadonlyArray<FeatureControlKey> {
  return FEATURE_CONTROL_KEYS.filter((key) => !controls[key]);
}

function commitFeatureControls(next: FeatureControls): FeatureControls {
  const current = syncSnapshotFromStorage();
  if (areControlsEqual(current, next)) {
    return current;
  }

  const normalized = areControlsEqual(next, DEFAULT_FEATURE_CONTROLS)
    ? DEFAULT_FEATURE_CONTROLS
    : next;
  const serialized = normalized === DEFAULT_FEATURE_CONTROLS ? null : JSON.stringify(normalized);
  writeRawSerialized(serialized);
  cachedSerialized = serialized;
  cachedSnapshot = normalized;
  emitChange();
  if (hasWindow()) {
    try {
      window.dispatchEvent(new Event(FEATURE_CONTROLS_CHANGE_EVENT));
    } catch {
      // Ignore synthetic dispatch failures in restricted environments.
    }
  }
  return normalized;
}

export function setFeatureControls(
  patch: Partial<Readonly<Record<FeatureControlKey, boolean>>>,
): FeatureControls {
  const current = syncSnapshotFromStorage();
  const next: Record<FeatureControlKey, boolean> = { ...current };
  for (const key of FEATURE_CONTROL_KEYS) {
    const candidate = patch[key];
    if (typeof candidate === "boolean") {
      next[key] = candidate;
    }
  }
  return commitFeatureControls(next);
}

export function setFeatureEnabled(key: FeatureControlKey, enabled: boolean): FeatureControls {
  return setFeatureControls({ [key]: enabled });
}

export function resetFeatureControls(): FeatureControls {
  return commitFeatureControls(DEFAULT_FEATURE_CONTROLS);
}

export function subscribeFeatureControls(listener: () => void): () => void {
  listeners.add(listener);
  ensureWindowListeners();
  return () => {
    listeners.delete(listener);
    maybeDetachWindowListeners();
  };
}

export function useFeatureControls(): FeatureControls {
  return useSyncExternalStore(
    subscribeFeatureControls,
    getFeatureControls,
    () => DEFAULT_FEATURE_CONTROLS,
  );
}

export function useFeatureEnabled(key: FeatureControlKey): boolean {
  return useSyncExternalStore(
    subscribeFeatureControls,
    () => getFeatureControls()[key],
    () => DEFAULT_FEATURE_CONTROLS[key],
  );
}

/** Test-only helper to clear the in-memory snapshot cache between reload simulations. */
export function resetFeatureControlsCacheForTests(): void {
  cachedSerialized = undefined;
  cachedSnapshot = DEFAULT_FEATURE_CONTROLS;
  fallbackSerialized = null;
}
