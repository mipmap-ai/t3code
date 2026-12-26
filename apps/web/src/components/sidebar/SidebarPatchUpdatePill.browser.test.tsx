import type {
  DesktopPatchUpdateActionResult,
  DesktopPatchUpdateState,
  DesktopUpdateState,
} from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarPatchUpdatePill } from "./SidebarPatchUpdatePill";

const idle: DesktopPatchUpdateState = {
  status: "idle",
  updates: [],
  runnable: true,
  t3Version: null,
  changes: null,
  steps: [],
  message: null,
  errorContext: null,
  logPath: null,
  checkedAt: null,
};

const t3Available: DesktopUpdateState = {
  enabled: true,
  status: "available",
  channel: "latest",
  currentVersion: "0.1.11",
  hostArch: "arm64",
  appArch: "arm64",
  runningUnderArm64Translation: false,
  availableVersion: "0.1.12",
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

/** The desktop bridge's runPatchUpdate on the window, until disposed. */
function bridgeWith(runPatchUpdate: () => Promise<DesktopPatchUpdateActionResult>) {
  Object.assign(window, { desktopBridge: { runPatchUpdate } });
  return {
    [Symbol.dispose]: () => {
      Reflect.deleteProperty(window, "desktopBridge");
    },
  };
}

const texts = (testId: string) =>
  [...document.querySelectorAll(`[data-testid="${testId}"]`)].map((element) =>
    element.textContent?.trim(),
  );

describe("SidebarPatchUpdatePill", () => {
  it("lists the T3 Code and patch updates, and Update runs the patcher for all of them", async () => {
    const app = t3Available;
    const patch: DesktopPatchUpdateState = {
      ...idle,
      status: "available",
      updates: [
        { id: "picks", title: "Picks", installedVersion: 1, availableVersion: 2 },
        {
          id: "work-timestamps",
          title: "Work timestamps",
          installedVersion: null,
          availableVersion: 1,
        },
      ],
    };
    const runPatchUpdate = vi.fn<() => Promise<DesktopPatchUpdateActionResult>>(() =>
      Promise.resolve({ accepted: true, state: { ...idle, status: "updating" } }),
    );
    using _bridge = bridgeWith(runPatchUpdate);
    await using screen = await render(<SidebarPatchUpdatePill patch={patch} app={app} />);

    await userEvent.click(screen.getByRole("button", { name: "Updates available" }));
    await expect.element(page.getByTestId("patch-update-popover")).toBeVisible();
    expect(texts("patch-update-row")).toEqual([
      "T3 Code0.1.11 → 0.1.12",
      "Picks1 → 2",
      "Work timestampsadded, version 1",
    ]);

    await userEvent.click(page.getByRole("button", { name: "Update", exact: true }));
    await vi.waitFor(() => expect(runPatchUpdate.mock.calls).toEqual([[]]));
  });

  it("shows each step of the run in words with its progress, and the failed step with the log", async () => {
    const app = null;
    const patch: DesktopPatchUpdateState = {
      ...idle,
      status: "error",
      errorContext: "update",
      t3Version: "0.1.12",
      updates: [{ id: "picks", title: "Picks", installedVersion: 1, availableVersion: 2 }],
      steps: [
        { kind: "pull", name: "patches", status: "passed", note: "" },
        { kind: "source", name: "T3 Code source", status: "passed", note: "0.1.12 (v0.1.12)" },
        { kind: "patch", name: "picks", status: "passed", note: "applied" },
        { kind: "patch", name: "journey-kit", status: "passed", note: "applied" },
        { kind: "check", name: "changed files", status: "passed", note: "" },
        { kind: "build", name: "app", status: "failed", note: "boom" },
        { kind: "journey", name: "picks: answers", status: "skipped", note: "" },
        { kind: "save", name: "save patches", status: "skipped", note: "" },
        { kind: "install", name: "install", status: "skipped", note: "" },
      ],
      message: "failed at app: boom",
      logPath: "/home/.t3/userdata/patcher/update.log",
    };
    await using screen = await render(<SidebarPatchUpdatePill patch={patch} app={app} />);

    await userEvent.click(screen.getByRole("button", { name: "Updates available" }));
    await expect.element(page.getByText("Step 9 of 9")).toBeVisible();
    expect(texts("patch-update-step")).toEqual([
      "✓Get patches",
      "✓Get T3 Code 0.1.12 source",
      "✓Apply Picks",
      "✓Apply journey-kit",
      "✓Check changed files",
      "✕Build app",
      "–Run journey picks: answers",
      "–Save rebased patches",
      "–Install",
    ]);
    await expect
      .element(page.getByRole("alert"))
      .toHaveTextContent("failed at app: boomLog: /home/.t3/userdata/patcher/update.log");
  });

  it("lists what the running update itself changes, removals included", async () => {
    const app = t3Available;
    const patch: DesktopPatchUpdateState = {
      ...idle,
      status: "updating",
      updates: [{ id: "picks", title: "Picks", installedVersion: 1, availableVersion: 2 }],
      changes: [
        { name: "picks", from: "1", to: "3" },
        { name: "notes", from: "", to: "2" },
        { name: "journey-kit", from: "1", to: "removed" },
      ],
    };
    await using screen = await render(<SidebarPatchUpdatePill patch={patch} app={app} />);
    await userEvent.click(screen.getByRole("button", { name: "Updating with T3 Patcher…" }));
    await expect.element(page.getByTestId("patch-update-popover")).toBeVisible();
    expect(texts("patch-update-row")).toEqual([
      "Picks1 → 3",
      "notesadded, version 2",
      "journey-kit1 → removed",
    ]);
  });

  it("without an update command, says to update from the command line instead of offering Update", async () => {
    const app = null;
    const patch: DesktopPatchUpdateState = {
      ...idle,
      status: "available",
      runnable: false,
      updates: [{ id: "picks", title: "Picks", installedVersion: 1, availableVersion: 2 }],
    };
    await using screen = await render(<SidebarPatchUpdatePill patch={patch} app={app} />);
    await userEvent.click(screen.getByRole("button", { name: "Updates available" }));
    await expect.element(page.getByTestId("patch-update-popover")).toBeVisible();
    expect([texts("patch-update-command"), texts("patch-update-button")]).toEqual([
      ["Update from the command line: python3 scripts/patcher.py update"],
      [],
    ]);
  });
});
