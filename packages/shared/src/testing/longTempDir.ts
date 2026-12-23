// oxlint-disable effecttsgo/node-builtin-import -- runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

// Windows runner temp paths use 8.3 names and macOS's temp folder is a symlink; canonicalize both
// before equality checks.
// oxlint-disable-next-line t3code/no-global-process-runtime -- test bootstrap needs the real host before Effect is loaded.
const platform = process.platform;
if (platform === "win32") {
  try {
    const longForm = NodeFS.realpathSync.native(NodeOS.tmpdir());
    process.env.TEMP = longForm;
    process.env.TMP = longForm;
  } catch {}
} else if (platform === "darwin") {
  try {
    process.env.TMPDIR = NodeFS.realpathSync.native(NodeOS.tmpdir());
  } catch {}
}
