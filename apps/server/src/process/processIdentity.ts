import * as NodeModule from "node:module";

import * as PosixProcessTree from "@t3tools/provider-acp/server/posixProcessTree";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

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
  /** Runs with every process table read, whose times follow a clock that was set since. */
  readonly refresh: Effect.Effect<void>;
}

export const noProcessReader: ProcessReader = {
  startedAt: () => undefined,
  sessionOf: () => undefined,
  refresh: Effect.void,
};

// USER_HZ, which every architecture Node supports fixes at 100.
const LINUX_CLOCK_TICKS = 100;

/** Linux counts a process's start from boot, whose own time moves when the clock is set. */
const makeLinuxProcessReader = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { identity } = PosixProcessTree.makePosixProcessTreeController("linux");
  let bootSeconds: number | undefined;
  const reader: ProcessReader = {
    startedAt: (pid) => {
      const exact = identity(pid)?.startTime;
      if (exact === undefined || bootSeconds === undefined) return undefined;
      return {
        exact,
        epochSeconds: bootSeconds + Math.floor(Number(exact) / LINUX_CLOCK_TICKS),
      };
    },
    sessionOf: () => undefined,
    refresh: fs.readFileString("/proc/stat").pipe(
      Effect.map((stat) => {
        const boot = /^btime (\d+)$/m.exec(stat)?.[1];
        if (boot !== undefined) bootSeconds = Number(boot);
      }),
      Effect.ignore,
    ),
  };
  yield* reader.refresh;
  return reader;
});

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
    refresh: Effect.void,
  };
};

const openMacProcessReader = () => {
  try {
    return makeMacProcessReader();
  } catch {
    return noProcessReader;
  }
};

/** A platform without a reader proves nothing about a process, so its caller must leave it alone. */
export const makeProcessReader = Effect.fn("makeProcessReader")(function* (
  platform: NodeJS.Platform,
) {
  if (platform === "linux") return yield* makeLinuxProcessReader();
  if (platform !== "darwin") return noProcessReader;
  return openMacProcessReader();
});
