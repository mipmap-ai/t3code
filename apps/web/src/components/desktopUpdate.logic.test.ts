import { describe, expect, it } from "vite-plus/test";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";

import {
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateCardTitle,
  getDesktopUpdateActionError,
  getDesktopUpdateIdleTooltip,
  getDesktopUpdateInstallConfirmationMessage,
  installDesktopUpdate,
  resolveDesktopUpdateButtonAction,
} from "./desktopUpdate.logic";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

describe("desktop update button state", () => {
  it("explains a restart refused because the downloaded version changed", () => {
    const result = {
      accepted: false,
      completed: false,
      state: { ...baseState, status: "downloaded" as const, downloadedVersion: "1.2.0" },
    };
    expect(getDesktopUpdateActionError(result, "1.1.0")).toContain("1.2.0");
    expect(getDesktopUpdateActionError(result, "1.2.0")).toBeNull();
    expect(getDesktopUpdateActionError(result)).toBeNull();
  });

  it("keeps retry action available after a download error", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to retry");
  });

  it("reports an install the desktop refuses after accepting it", async () => {
    const downloaded: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
    };
    const failed: DesktopUpdateState = {
      ...downloaded,
      message: "OSStatus error -60006.",
      errorContext: "install",
      canRetry: true,
    };
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    const emit = (state: DesktopUpdateState) => listeners.forEach((listener) => listener(state));
    const install = installDesktopUpdate({
      onUpdateState: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      installUpdate: async () => {
        // A retry's pre-install check can restore the previous failure before the restart starts.
        emit(failed);
        return { accepted: true, completed: false, state: downloaded };
      },
    });
    let settled = false;
    void install.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    emit(failed);
    const result = await install;
    expect(getDesktopUpdateActionError(result)).toBe("OSStatus error -60006.");
    expect(listeners.size).toBe(0);
  });

  it("prefers a newly available release over a stale downloaded version", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.2.0",
      downloadedVersion: "1.1.0",
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
  });

  it("supports same-version Ultra updates and surfaces state.message across states", () => {
    const availableSameVersion: DesktopUpdateState = {
      ...baseState,
      status: "available",
      currentVersion: "0.1.16",
      availableVersion: "0.1.16",
      message: "Ultra revision 2026.12.13 is ready to download.",
    };
    expect(resolveDesktopUpdateButtonAction(availableSameVersion)).toBe("download");
    expect(getDesktopUpdateCardTitle(availableSameVersion)).toBe("Ultra update ready to download");
    expect(getDesktopUpdateButtonTooltip(availableSameVersion)).toBe(
      "Ultra update 0.1.16 ready to download\nUltra revision 2026.12.13 is ready to download.",
    );

    const pendingBuild: DesktopUpdateState = {
      ...baseState,
      status: "up-to-date",
      currentVersion: "0.1.16",
      message: "Upstream T3 Code 0.1.17 is available; Ultra build is pending.",
    };
    expect(getDesktopUpdateIdleTooltip(pendingBuild)).toEqual({
      title: "Check for Ultra updates",
      detail: "Upstream T3 Code 0.1.17 is available; Ultra build is pending.",
    });
    expect(getDesktopUpdateButtonTooltip(pendingBuild)).toBe(
      "Upstream T3 Code 0.1.17 is available; Ultra build is pending.",
    );

    const downloaded: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      currentVersion: "0.1.16",
      availableVersion: "0.1.16",
      downloadedVersion: "0.1.16",
      message: "Ultra revision 2026.12.13 is staged.",
    };
    expect(resolveDesktopUpdateButtonAction(downloaded)).toBe("install");
    expect(getDesktopUpdateCardTitle(downloaded)).toBe("Ultra update ready to install");
    expect(getDesktopUpdateInstallConfirmationMessage(downloaded)).toContain("restart Ultra?");
  });
});
