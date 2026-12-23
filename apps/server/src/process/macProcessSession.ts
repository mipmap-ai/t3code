import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

let ffi: typeof import("ffi-rs") | undefined;

/** macOS `getsid(2)`, which `ps` cannot report there. Returns -1 once `pid` is gone. */
export function macProcessSession(pid: number): number {
  if (ffi === undefined) {
    const loaded = requireForFfi("ffi-rs") as typeof import("ffi-rs");
    loaded.open({ library: "t3-libsystem-session", path: "/usr/lib/libSystem.B.dylib" });
    ffi = loaded;
  }
  return ffi.load({
    library: "t3-libsystem-session",
    funcName: "getsid",
    retType: ffi.DataType.I32,
    paramsType: [ffi.DataType.I32],
    paramsValue: [pid],
  }) as number;
}
