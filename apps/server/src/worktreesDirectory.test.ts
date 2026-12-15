import { assert, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- fixtures use POSIX paths on every platform.
import * as NodePath from "node:path";
import { worktreeSpaceWarning } from "./worktreesDirectory.ts";

it("checks free space on the closest existing ancestor of a new worktree", async () => {
  const warning = await worktreeSpaceWarning(
    "/external/repo/topic",
    NodePath.posix.dirname,
    async (directory) => {
      if (directory === "/external") return { bavail: 1024 ** 2, bsize: 4096 };
      if (directory === "/") return { bavail: 100 * 1024 ** 2, bsize: 4096 };
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    },
  );
  assert.include(warning ?? "", "4.0 GiB");
  assert.isNull(
    await worktreeSpaceWarning("/repo", NodePath.posix.dirname, async () => ({
      bavail: 10 * 1024 ** 2,
      bsize: 1024,
    })),
  );
  assert.isNull(
    await worktreeSpaceWarning("/repo", NodePath.posix.dirname, async () => {
      throw new Error("unavailable");
    }),
  );
});
