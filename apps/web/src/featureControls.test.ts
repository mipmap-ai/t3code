import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  DEFAULT_FEATURE_CONTROLS,
  FEATURE_CONTROL_KEYS,
  FEATURE_CONTROLS_STORAGE_KEY,
  getDisabledFeatureControlKeys,
  getFeatureControls,
  hasModifiedFeatureControls,
  isFeatureEnabled,
  parseFeatureControls,
  resetFeatureControls,
  resetFeatureControlsCacheForTests,
  setFeatureControls,
  setFeatureEnabled,
  subscribeFeatureControls,
} from "./featureControls";
import {
  NOTIFICATION_CENTER_STORAGE_KEY,
  type NotificationCenterItem,
  NotificationCenterItemsSchema,
  recordNotificationCenterItem,
} from "./notificationCenter";
import { readLocalStorageValue } from "./hooks/useLocalStorage";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function makeNotification(id: string): NotificationCenterItem {
  return {
    id,
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
    projectId: ProjectId.make("proj-1"),
    threadTitle: "Feature control test thread",
    category: "completion",
    createdAt: "2026-12-12T20:00:00.000Z",
    readAt: null,
  };
}

describe("featureControls", () => {
  beforeEach(() => {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(FEATURE_CONTROLS_STORAGE_KEY);
      window.localStorage.removeItem(NOTIFICATION_CENTER_STORAGE_KEY);
    }
    resetFeatureControlsCacheForTests();
  });

  afterEach(() => {
    resetFeatureControls();
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(FEATURE_CONTROLS_STORAGE_KEY);
      window.localStorage.removeItem(NOTIFICATION_CENTER_STORAGE_KEY);
    }
    resetFeatureControlsCacheForTests();
    vi.unstubAllGlobals();
  });

  it("enables every optional local feature by default", () => {
    expect(getFeatureControls()).toEqual(DEFAULT_FEATURE_CONTROLS);
    for (const key of FEATURE_CONTROL_KEYS) {
      expect(isFeatureEnabled(key)).toBe(true);
    }
    expect(hasModifiedFeatureControls()).toBe(false);
    expect(getDisabledFeatureControlKeys()).toEqual([]);
  });

  it("toggles each feature independently without affecting sibling controls", () => {
    for (const targetKey of FEATURE_CONTROL_KEYS) {
      resetFeatureControls();
      setFeatureEnabled(targetKey, false);

      expect(isFeatureEnabled(targetKey)).toBe(false);
      expect(hasModifiedFeatureControls()).toBe(true);
      expect(getDisabledFeatureControlKeys()).toEqual([targetKey]);

      for (const otherKey of FEATURE_CONTROL_KEYS) {
        if (otherKey !== targetKey) {
          expect(isFeatureEnabled(otherKey)).toBe(true);
        }
      }

      setFeatureEnabled(targetKey, true);
      expect(isFeatureEnabled(targetKey)).toBe(true);
      expect(hasModifiedFeatureControls()).toBe(false);
    }
  });

  it("supports arbitrary multi-feature combinations and restores cleanly", () => {
    setFeatureControls({
      turnBookmarks: false,
      threadTags: false,
      supernovaWorkspace: false,
      musicVisualizer: false,
    });

    expect(getFeatureControls()).toEqual({
      ...DEFAULT_FEATURE_CONTROLS,
      turnBookmarks: false,
      threadTags: false,
      supernovaWorkspace: false,
      musicVisualizer: false,
    });
    expect(getDisabledFeatureControlKeys()).toEqual([
      "turnBookmarks",
      "threadTags",
      "musicVisualizer",
      "supernovaWorkspace",
    ]);

    setFeatureControls({
      threadTags: true,
      duplicateView: false,
      workTimestamps: false,
      stickySectionHeaders: false,
      notificationCenter: false,
      modelEvalsSidebarPill: false,
      environmentPatchDetails: false,
    });

    expect(getFeatureControls()).toEqual({
      turnBookmarks: false,
      threadTags: true,
      workTimestamps: false,
      stickySectionHeaders: false,
      musicVisualizer: false,
      duplicateView: false,
      notificationCenter: false,
      supernovaWorkspace: false,
      modelEvalsSidebarPill: false,
      environmentPatchDetails: false,
      waitingOnYou: true,
    });

    resetFeatureControls();
    expect(getFeatureControls()).toEqual(DEFAULT_FEATURE_CONTROLS);
    expect(hasModifiedFeatureControls()).toBe(false);
  });

  it("persists changes in localStorage across simulated reloads and clears storage on default restore", () => {
    const storage = createMemoryStorage();
    const targetWindow = new EventTarget();
    vi.stubGlobal("window", Object.assign(targetWindow, { localStorage: storage }));

    setFeatureControls({
      turnBookmarks: false,
      duplicateView: false,
      workTimestamps: false,
    });

    const persisted = storage.getItem(FEATURE_CONTROLS_STORAGE_KEY);
    expect(persisted).not.toBeNull();

    // Simulate a fresh renderer reload with empty in-memory cache.
    resetFeatureControlsCacheForTests();
    expect(getFeatureControls()).toEqual({
      ...DEFAULT_FEATURE_CONTROLS,
      turnBookmarks: false,
      duplicateView: false,
      workTimestamps: false,
    });

    // Restoring defaults removes the override entry cleanly.
    resetFeatureControls();
    expect(storage.getItem(FEATURE_CONTROLS_STORAGE_KEY)).toBeNull();
    resetFeatureControlsCacheForTests();
    expect(getFeatureControls()).toEqual(DEFAULT_FEATURE_CONTROLS);
  });

  it("recovers safely from partial, unknown-key, or corrupted storage payloads", () => {
    expect(
      parseFeatureControls({
        turnBookmarks: false,
        unknownFutureKey: false,
        threadTags: "not-a-boolean",
      }),
    ).toEqual({
      ...DEFAULT_FEATURE_CONTROLS,
      turnBookmarks: false,
    });

    expect(parseFeatureControls(null)).toEqual(DEFAULT_FEATURE_CONTROLS);
    expect(parseFeatureControls(["turnBookmarks"])).toEqual(DEFAULT_FEATURE_CONTROLS);

    const storage = createMemoryStorage();
    const targetWindow = new EventTarget();
    vi.stubGlobal("window", Object.assign(targetWindow, { localStorage: storage }));

    storage.setItem(FEATURE_CONTROLS_STORAGE_KEY, "{not valid json");
    resetFeatureControlsCacheForTests();
    expect(getFeatureControls()).toEqual(DEFAULT_FEATURE_CONTROLS);
  });

  it("notifies subscribers on local writes and cross-tab storage events", () => {
    const storage = createMemoryStorage();
    const targetWindow = new EventTarget();
    vi.stubGlobal("window", Object.assign(targetWindow, { localStorage: storage }));

    const listener = vi.fn();
    const unsubscribe = subscribeFeatureControls(listener);

    setFeatureEnabled("musicVisualizer", false);
    expect(listener).toHaveBeenCalledTimes(1);

    // No-op write should not notify again.
    setFeatureEnabled("musicVisualizer", false);
    expect(listener).toHaveBeenCalledTimes(1);

    // Simulate another tab updating localStorage.
    storage.setItem(
      FEATURE_CONTROLS_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_FEATURE_CONTROLS, stickySectionHeaders: false }),
    );
    const storageEvent = Object.assign(new Event("storage"), {
      key: FEATURE_CONTROLS_STORAGE_KEY,
    });
    targetWindow.dispatchEvent(storageEvent);
    expect(listener).toHaveBeenCalledTimes(2);
    expect(isFeatureEnabled("stickySectionHeaders")).toBe(false);
    expect(isFeatureEnabled("musicVisualizer")).toBe(true);

    // Simulate another tab clearing localStorage (event.key === null).
    storage.clear();
    const clearEvent = Object.assign(new Event("storage"), { key: null });
    targetWindow.dispatchEvent(clearEvent);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(getFeatureControls()).toEqual(DEFAULT_FEATURE_CONTROLS);

    unsubscribe();
  });

  it("gates notification center recording without deleting existing items and restores on re-enable", () => {
    const storage = createMemoryStorage();
    const targetWindow = new EventTarget();
    vi.stubGlobal("window", Object.assign(targetWindow, { localStorage: storage }));

    const first = makeNotification("env-1:thread-1:completion:run-1");
    const whileDisabled = makeNotification("env-1:thread-1:completion:run-2");
    const afterReenable = makeNotification("env-1:thread-1:completion:run-3");

    recordNotificationCenterItem(first);
    expect(
      readLocalStorageValue(NOTIFICATION_CENTER_STORAGE_KEY, [], NotificationCenterItemsSchema),
    ).toEqual([first]);

    setFeatureEnabled("notificationCenter", false);
    recordNotificationCenterItem(whileDisabled);

    // Existing inbox data is preserved; new alert while disabled is not recorded.
    expect(
      readLocalStorageValue(NOTIFICATION_CENTER_STORAGE_KEY, [], NotificationCenterItemsSchema),
    ).toEqual([first]);

    setFeatureEnabled("notificationCenter", true);
    recordNotificationCenterItem(afterReenable);
    expect(
      readLocalStorageValue(NOTIFICATION_CENTER_STORAGE_KEY, [], NotificationCenterItemsSchema),
    ).toEqual([afterReenable, first]);
  });
});
