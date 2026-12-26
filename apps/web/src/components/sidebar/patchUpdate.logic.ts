import type {
  DesktopPatchUpdateState,
  DesktopPatchUpdateStep,
  DesktopUpdateState,
} from "@t3tools/contracts/ipc";

/** One thing the patcher's update changes: T3 Code or a patch, from one version to another, added or removed. */
export interface PatchUpdateRow {
  readonly key: string;
  readonly name: string;
  readonly from: string;
  readonly to: string;
  readonly added: boolean;
  readonly removed: boolean;
}

/** What to run when the installed record has no update command. */
export const COMMAND_LINE_UPDATE = "python3 scripts/patcher.py update";

/** The T3 Code version the app's own check offers, or null when it offers none. */
export function offeredAppVersion(app: DesktopUpdateState | null): string | null {
  if (app === null || (app.status !== "available" && app.status !== "downloaded")) return null;
  return app.downloadedVersion ?? app.availableVersion;
}

/**
 * Whether a patched build's pill shows the patcher's update: a patch or T3 Code update is offered, one is running,
 * or the last one failed. Unpatched builds (disabled) keep the app's own pill.
 */
export function showsPatchUpdates(
  patch: DesktopPatchUpdateState | null,
  app: DesktopUpdateState | null,
): patch is DesktopPatchUpdateState {
  if (patch === null || patch.status === "disabled") return false;
  return (
    patch.updates.length > 0 ||
    patch.status === "updating" ||
    patch.errorContext === "update" ||
    offeredAppVersion(app) !== null
  );
}

/**
 * T3 Code first, when its version changes, then each patch: "Picks 1 → 2". Once a run has said what it updates
 * (which can differ from the offer: a newer version, or a patch removed since), that's what's listed.
 */
export function patchUpdateRows(
  patch: DesktopPatchUpdateState,
  app: DesktopUpdateState | null,
): ReadonlyArray<PatchUpdateRow> {
  const ran = patch.status === "updating" || patch.errorContext === "update";
  // A run's report says what it changes, even when that's nothing; until it does, the offer stands.
  if (ran && patch.changes !== null) {
    return patch.changes.map((change) => ({
      key: `change:${change.name}`,
      name: patch.updates.find((update) => update.id === change.name)?.title ?? change.name,
      from: change.from,
      to: change.to,
      added: change.from === "",
      removed: change.to === "removed",
    }));
  }
  const appVersion = patch.status === "updating" ? patch.t3Version : offeredAppVersion(app);
  return [
    ...(appVersion === null || app === null
      ? []
      : [
          {
            key: "t3code",
            name: "T3 Code",
            from: app.currentVersion,
            to: appVersion,
            added: false,
            removed: false,
          },
        ]),
    ...patch.updates.map((update) => ({
      key: `patch:${update.id}`,
      name: update.title,
      from: update.installedVersion === null ? "" : String(update.installedVersion),
      to: String(update.availableVersion),
      added: update.installedVersion === null,
      removed: false,
    })),
  ];
}

/** Steps finished (passed, failed or skipped) out of all the run's steps. */
export function patchUpdateProgress(steps: ReadonlyArray<DesktopPatchUpdateStep>): {
  readonly done: number;
  readonly total: number;
} {
  return {
    done: steps.filter(
      (step) => step.status === "passed" || step.status === "failed" || step.status === "skipped",
    ).length,
    total: steps.length,
  };
}
