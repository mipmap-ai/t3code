// oxlint-disable-next-line effecttsgo/node-builtin-import -- a check right before a signal cannot wait for an asynchronous read
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

export interface ProcessStart {
  /** The kernel's own start time, finer than a second. A process that takes over a pid has another. */
  readonly exact: string;
  readonly epochSeconds: number;
}

/** Synchronous reads of one process, so that nothing can change between a check and a signal. */
export interface ProcessReader {
  /** Undefined once the process is gone or unreadable. */
  readonly startedAt: (pid: number) => ProcessStart | undefined;
  /** The id of the process's session. Undefined where the platform or the process hides it. */
  readonly sessionOf: (pid: number) => number | undefined;
}

export const noProcessReader: ProcessReader = {
  startedAt: () => undefined,
  sessionOf: () => undefined,
};

// USER_HZ, which every architecture Node supports fixes at 100.
const LINUX_CLOCK_TICKS = 100;

const linuxProcessReader: ProcessReader = {
  startedAt: (pid) => {
    try {
      const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command in field 2 may hold spaces and parentheses; `starttime` is field 22.
      const exact = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const bootSeconds = /^btime (\d+)$/m.exec(NodeFS.readFileSync("/proc/stat", "utf8"))?.[1];
      if (exact === undefined || bootSeconds === undefined) return undefined;
      const epochSeconds = Number(bootSeconds) + Math.floor(Number(exact) / LINUX_CLOCK_TICKS);
      return { exact, epochSeconds };
    } catch {
      return undefined;
    }
  },
  sessionOf: () => undefined,
};

// `struct proc_bsdinfo` from <sys/proc_info.h>, read with PROC_PIDTBSDINFO.
const BSD_INFO_FLAVOR = 3;
const BSD_INFO_BYTES = 136;
const START_SECONDS_OFFSET = 120;
const START_MICROS_OFFSET = 128;

const makeMacProcessReader = (): ProcessReader => {
  const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
  const library = "t3-libsystem-process";
  open({ library, path: "/usr/lib/libSystem.B.dylib" });
  return {
    startedAt: (pid) => {
      const info = Buffer.alloc(BSD_INFO_BYTES);
      const bytes = load({
        library,
        funcName: "proc_pidinfo",
        retType: DataType.I32,
        paramsType: [DataType.I32, DataType.I32, DataType.U64, DataType.U8Array, DataType.I32],
        paramsValue: [pid, BSD_INFO_FLAVOR, 0, info, BSD_INFO_BYTES],
      });
      if (bytes !== BSD_INFO_BYTES) return undefined;
      const seconds = info.readBigUInt64LE(START_SECONDS_OFFSET);
      const micros = info.readBigUInt64LE(START_MICROS_OFFSET);
      return { exact: `${seconds}.${micros}`, epochSeconds: Number(seconds) };
    },
    sessionOf: (pid) => {
      const session = load({
        library,
        funcName: "getsid",
        retType: DataType.I32,
        paramsType: [DataType.I32],
        paramsValue: [pid],
      }) as number;
      return session > 0 ? session : undefined;
    },
  };
};

/** A platform without a reader proves nothing about a process, so its caller must leave it alone. */
export const makeProcessReader = (platform: NodeJS.Platform): ProcessReader => {
  if (platform === "linux") return linuxProcessReader;
  if (platform !== "darwin") return noProcessReader;
  try {
    return makeMacProcessReader();
  } catch {
    return noProcessReader;
  }
};
