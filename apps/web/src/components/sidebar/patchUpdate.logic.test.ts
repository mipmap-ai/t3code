import type { DesktopPatchUpdateState, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "vite-plus/test";

import {
  offeredAppVersion,
  patchUpdateProgress,
  patchUpdateRows,
  showsPatchUpdates,
} from "./patchUpdate.logic";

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

const picks = { id: "picks", title: "Picks", installedVersion: 1, availableVersion: 2 };
const brandNew = {
  id: "work-timestamps",
  title: "Work timestamps",
  installedVersion: null,
  availableVersion: 1,
};

const app = (status: DesktopUpdateState["status"], availableVersion: string | null) =>
  ({
    enabled: true,
    status,
    channel: "latest",
    currentVersion: "0.1.11",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion,
    downloadedVersion: null,
    releaseNotes: [],
    omittedReleaseCount: 0,
    downloadPercent: null,
    checkedAt: null,
    message: null,
    errorContext: null,
    canRetry: false,
  }) satisfies DesktopUpdateState;

describe("patch update pill", () => {
  it("shows on a patched build with a patch or T3 Code update, a run, or a failed run; never unpatched", () => {
    expect([
      showsPatchUpdates(null, app("available", "0.1.12")),
      showsPatchUpdates({ ...idle, status: "disabled" }, app("available", "0.1.12")),
      showsPatchUpdates(idle, app("up-to-date", null)),
      showsPatchUpdates({ ...idle, status: "error", errorContext: "check" }, null),
      showsPatchUpdates({ ...idle, status: "available", updates: [picks] }, null),
      showsPatchUpdates(idle, app("available", "0.1.12")),
      showsPatchUpdates({ ...idle, status: "updating" }, null),
      showsPatchUpdates({ ...idle, status: "error", errorContext: "update" }, null),
    ]).toEqual([false, false, false, false, true, true, true, true]);
  });

  it("lists T3 Code first, then each patch, from its version to the new one or as added when new", () => {
    expect([
      patchUpdateRows(
        { ...idle, status: "available", updates: [picks, brandNew] },
        app("available", "0.1.12"),
      ),
      patchUpdateRows(
        { ...idle, status: "updating", updates: [picks], t3Version: null },
        app("available", "0.1.12"),
      ),
      offeredAppVersion(app("downloading", "0.1.12")),
    ]).toEqual([
      [
        {
          key: "t3code",
          name: "T3 Code",
          from: "0.1.11",
          to: "0.1.12",
          added: false,
          removed: false,
        },
        { key: "patch:picks", name: "Picks", from: "1", to: "2", added: false, removed: false },
        {
          key: "patch:work-timestamps",
          name: "Work timestamps",
          from: "",
          to: "1",
          added: true,
          removed: false,
        },
      ],
      [{ key: "patch:picks", name: "Picks", from: "1", to: "2", added: false, removed: false }],
      null,
    ]);
  });

  it("once a run says what it updates, lists that instead of the offer, removals included", () => {
    const changes = [
      { name: "T3 Code", from: "0.1.11", to: "0.1.13" },
      { name: "picks", from: "1", to: "3" },
      { name: "journey-kit", from: "1", to: "removed" },
    ];
    const expected = [
      {
        key: "change:T3 Code",
        name: "T3 Code",
        from: "0.1.11",
        to: "0.1.13",
        added: false,
        removed: false,
      },
      { key: "change:picks", name: "Picks", from: "1", to: "3", added: false, removed: false },
      {
        key: "change:journey-kit",
        name: "journey-kit",
        from: "1",
        to: "removed",
        added: false,
        removed: true,
      },
    ];
    const offered = { ...idle, updates: [picks], t3Version: "0.1.12" };
    expect([
      patchUpdateRows({ ...offered, status: "updating", changes }, app("available", "0.1.12")),
      patchUpdateRows({ ...offered, status: "error", errorContext: "update", changes }, null),
      patchUpdateRows({ ...offered, status: "updating" }, app("available", "0.1.12")),
      patchUpdateRows({ ...offered, status: "updating", changes: [] }, app("available", "0.1.12")),
      patchUpdateRows(
        { ...offered, status: "updating", changes: [{ name: "notes", from: "", to: "2" }] },
        null,
      ),
    ]).toEqual([
      expected,
      expected,
      [
        {
          key: "t3code",
          name: "T3 Code",
          from: "0.1.11",
          to: "0.1.12",
          added: false,
          removed: false,
        },
        { key: "patch:picks", name: "Picks", from: "1", to: "2", added: false, removed: false },
      ],
      [],
      [{ key: "change:notes", name: "notes", from: "", to: "2", added: true, removed: false }],
    ]);
  });

  it("counts finished steps out of all of them", () => {
    const step = (status: "pending" | "running" | "passed" | "failed" | "skipped") => ({
      kind: "check",
      name: status,
      status,
      note: "",
    });
    expect(
      patchUpdateProgress([
        step("passed"),
        step("failed"),
        step("skipped"),
        step("running"),
        step("pending"),
      ]),
    ).toEqual({ done: 3, total: 5 });
  });
});
