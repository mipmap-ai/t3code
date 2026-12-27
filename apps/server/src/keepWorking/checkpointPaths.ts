import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

// Git records paths from the worktree root, even for a project opened below it.
// Keep outside files absolute so they count as other, even with the same name.
export const workspaceCheckpointPaths = Effect.fn("KeepWorking.workspaceCheckpointPaths")(
  function* (paths: Set<string>, cwd?: string | null) {
    if (!cwd || !paths.size) return paths;
    const registry = yield* Effect.serviceOption(VcsDriverRegistry.VcsDriverRegistry);
    if (Option.isNone(registry)) return paths;
    const handle = yield* registry.value.detect({ cwd }).pipe(
      Effect.timeout("2 seconds"),
      Effect.orElseSucceed(() => null),
    );
    // An unresolved root proves some edit, but cannot identify the requested file.
    if (!handle) return new Set([""]);
    const root = handle.repository.rootPath;
    let workspace = cwd;
    if (workspaceRelativeFilePath(cwd, root) === null) {
      const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
      if (Option.isSome(fs)) {
        workspace = yield* fs.value.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
      }
    }
    const result = new Set<string>();
    for (const path of paths) {
      const absolute = `${root}/${path}`;
      result.add(workspaceRelativeFilePath(absolute, workspace) ?? absolute);
    }
    return result;
  },
);
