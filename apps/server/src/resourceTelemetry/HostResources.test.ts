import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import { Autopilot, predictWork, type Work } from "./Autopilot.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { hostPressureWarningKinds } from "@t3tools/contracts/resourceTelemetry";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as Config from "../config.ts";
import * as HostResources from "./HostResources.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
import * as WindowsFixedDrives from "./windowsFixedDrives.ts";

interface DiskFixture {
  readonly bavail: number;
  readonly blocks: number;
  readonly bsize: number;
}

interface HostProbeOptions {
  readonly busy?: number;
  readonly disk?: DiskFixture;
  readonly worktreesDisk?: DiskFixture | null;
  readonly disksByPath?: Readonly<Record<string, DiskFixture>>;
  readonly hungStatfsPaths?: ReadonlyArray<string>;
  readonly deferredStatfsPaths?: ReadonlyArray<string>;
  readonly onStatfsStart?: (path: string) => void;
  readonly realPaths?: Readonly<Record<string, string | null>>;
  readonly hangRealPath?: boolean;
  readonly hangStatfs?: boolean;
}

const DEFAULT_DISK: DiskFixture = {
  bavail: 512 * 1024 * 1024,
  blocks: 1024 * 1024 * 1024,
  bsize: 512,
};

// An 8-CPU host; every cpus() call advances each CPU by 100 ms at `busy` utilization.
function makeHostProbes(options: HostProbeOptions = {}) {
  const busy = options.busy ?? 0;
  const disk = options.disk ?? DEFAULT_DISK;
  const worktreesDisk = options.worktreesDisk ?? null;
  const disksByPath = options.disksByPath ?? {};
  const hungStatfsPaths = new Set(options.hungStatfsPaths ?? []);
  const deferredStatfs = new Map<string, () => void>(
    (options.deferredStatfsPaths ?? []).map((path) => [path, () => {}]),
  );
  const realPaths = options.realPaths ?? {};
  const hangRealPath = options.hangRealPath ?? false;
  const hangStatfs = options.hangStatfs ?? false;
  let reads = 0;
  let realpathCalls = 0;
  let statfsCalls = 0;

  const layer = Layer.succeed(HostResources.HostSystemProbes, {
    realpath: (path) => {
      realpathCalls++;
      if (hangRealPath) return new Promise(() => {});
      if (Object.hasOwn(realPaths, path)) {
        const resolved = realPaths[path];
        return resolved === null
          ? Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))
          : Promise.resolve(resolved!);
      }
      return Promise.resolve(path);
    },
    statfs: (path) => {
      statfsCalls++;
      options.onStatfsStart?.(path);
      if (hangStatfs || hungStatfsPaths.has(path)) return new Promise(() => {});
      const exact = disksByPath[path];
      const resolved = exact
        ? { ...exact }
        : { ...(path.endsWith("/worktrees") && worktreesDisk ? worktreesDisk : disk) };
      if (deferredStatfs.has(path)) {
        return new Promise<DiskFixture>((resolve) => {
          deferredStatfs.set(path, () => resolve(resolved));
        });
      }
      return Promise.resolve(resolved);
    },
    totalmem: () => 4 * 1024 ** 3,
    freemem: () => 2 * 1024 ** 3,
    loadavg: () => [0, 0, 0],
    availableParallelism: () => 8,
    cpus: () => {
      const elapsed = 100 * reads++;
      const times = {
        user: elapsed * busy,
        nice: 0,
        sys: 0,
        idle: elapsed * (1 - busy),
        irq: 0,
      };
      return Array.from({ length: 8 }, () => ({ times }));
    },
  });

  return {
    layer,
    realpathCalls: () => realpathCalls,
    statfsCalls: () => statfsCalls,
    resolveStatfs: (path: string) => deferredStatfs.get(path)?.(),
  };
}

const layerConfig = Config.layerTest(process.cwd(), { prefix: "host-resources-" }).pipe(
  Layer.provide(NodeServices.layer),
);

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
const cgroup = "/sys/fs/cgroup/t3.slice/server.scope";
const unlimitedCgroup = {
  "/proc/self/cgroup": ["0::/t3.slice/server.scope\n"],
  "/proc/meminfo": [`MemTotal: ${4 * 1024 * 1024} kB\nMemAvailable: ${2 * 1024 * 1024} kB\n`],
  [`${cgroup}/cpu.max`]: ["max 100000\n"],
  [`${cgroup}/cpu.stat`]: ["usage_usec 5000000\n"],
  [`${cgroup}/memory.max`]: ["max\n"],
  [`${cgroup}/memory.current`]: [`${600 * MiB}\n`],
  [`${cgroup}/memory.stat`]: [`anon ${450 * MiB}\ninactive_file ${100 * MiB}\n`],
};

// Each path serves its values in order and repeats the last one.
const linuxHost = (
  files: Record<string, ReadonlyArray<string>>,
  probes: ReturnType<typeof makeHostProbes> = makeHostProbes(),
) => {
  const reads = new Map<string, number>();
  return HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          readFileString: (path) => {
            const values = files[path];
            if (!values) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              );
            }
            const index = reads.get(path) ?? 0;
            reads.set(path, index + 1);
            return Effect.succeed(values[Math.min(index, values.length - 1)]!);
          },
        }),
        Layer.succeed(HostProcess.Platform, "linux"),
        probes.layer,
        NativeTelemetryClient.layerTest(),
        layerConfig,
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("HostResources spawned on linux")),
        ),
      ),
    ),
  );
};

const read = Effect.gen(function* () {
  const host = yield* HostResources.HostResources;
  const fiber = yield* Effect.forkChild(host.read);
  yield* TestClock.adjust("200 millis");
  return yield* Fiber.join(fiber);
});

const isMediaHelper = (command: ChildProcess.StandardCommand) =>
  command.args.some(
    (arg) => typeof arg === "string" && arg.includes("GlobalSystemMediaTransportControls"),
  );

describe("HostResources.layer", () => {
  it.effect("reports the CPU quota and usage of the server's cgroup since the last sample", () =>
    Effect.gen(function* () {
      const snapshot = yield* read;

      // One CPU of quota, 150 ms of it used during the 200 ms sample.
      assert.strictEqual(snapshot.cpuCount, 1);
      assert.strictEqual(snapshot.cpuUtilization, 0.75);

      // 2 s of it used in the next 10 s, however busy the moment it is read.
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual((yield* read).cpuUtilization, 1 - (1 - 2 / 10));
      // Then all of it: a machine that stays busy shows it on the next sample.
      yield* TestClock.adjust("6 seconds");
      assert.strictEqual((yield* read).cpuUtilization, 1);
      // Counters from before a long gap would average the new load away.
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual((yield* read).cpuUtilization, 1);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/cpu.max`]: ["100000 100000\n"],
          [`${cgroup}/cpu.stat`]: [
            "usage_usec 5000000\nuser_usec 4000000\nsystem_usec 1000000\n",
            "usage_usec 5150000\nuser_usec 4100000\nsystem_usec 1050000\n",
            "usage_usec 7150000\n",
            "usage_usec 13350000\n",
            "usage_usec 13350000\n",
            "usage_usec 13550000\n",
          ],
        }),
      ),
    ),
  );

  it.effect("reports memory against the server cgroup's memory.max", () =>
    Effect.gen(function* () {
      const snapshot = yield* read;

      assert.strictEqual(snapshot.totalMemoryBytes, GiB);
      // 600 MiB charged, of which 100 MiB is reclaimable page cache.
      assert.strictEqual(snapshot.availableMemoryBytes, GiB - 500 * MiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
        }),
      ),
    ),
  );

  it.effect("keeps host memory when agents run in a slice outside the server's capped cgroup", () =>
    Effect.gen(function* () {
      const snapshot = yield* read;

      // memory.max caps only the server; agents use the host's memory beside it.
      assert.strictEqual(snapshot.totalMemoryBytes, 4 * GiB);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(
      Effect.provide(
        linuxHost({
          ...unlimitedCgroup,
          [`${cgroup}/memory.max`]: [`${GiB}\n`],
        }).pipe(
          Layer.provide(
            Layer.succeed(AgentScope.AgentScope, {
              ...AgentScope.AgentScope.defaultValue(),
              controlGroups: Effect.succeed({ slice: "/t3-agents.slice", scopes: [] }),
            }),
          ),
        ),
      ),
    ),
  );

  it.effect("keeps host values when the cgroup has no limits", () =>
    Effect.gen(function* () {
      const snapshot = yield* read;

      assert.strictEqual(snapshot.cpuCount, 8);
      assert.closeTo(snapshot.cpuUtilization ?? Number.NaN, 0.25, 1e-9);
      assert.strictEqual(snapshot.availableMemoryBytes, 2 * GiB);
    }).pipe(Effect.provide(linuxHost(unlimitedCgroup, makeHostProbes({ busy: 0.25 })))),
  );

  it.effect("reports deduplicated local storage disks sorted with symlinked T3 storage first", () =>
    Effect.gen(function* () {
      const config = yield* Config.ServerConfig;
      const workDisk = { bavail: 750 * 1024 * 1024, blocks: 1500 * 1024 * 1024, bsize: 1024 };
      const probes = makeHostProbes({
        disksByPath: {
          "/": { bavail: 20 * 1024 * 1024, blocks: 100 * 1024 * 1024, bsize: 1024 },
          "/work": workDisk,
          [config.baseDir]: workDisk,
          "/run/media/theo/Backup": {
            bavail: 1000 * 1024 * 1024,
            blocks: 2000 * 1024 * 1024,
            bsize: 1024,
          },
        },
        realPaths: {
          [config.baseDir]: "/work/.t3",
          [config.worktreesDir]: "/work/.t3/worktrees",
        },
      });
      const mountInfo = [
        "34 48 0:30 / /run rw,nosuid,nodev - tmpfs tmpfs rw",
        "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
        "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
        "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/vg-work rw",
        "410 48 259:3 / /run/media/theo/Backup rw,noatime - exfat /dev/nvme1n1p1 rw",
        "440 48 0:70 / /windows/c rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/windows/",
      ].join("\n");

      const snapshot = yield* read.pipe(
        Effect.provide(
          linuxHost({ ...unlimitedCgroup, "/proc/self/mountinfo": [mountInfo] }, probes),
        ),
      );

      expect(snapshot.disks).toEqual([
        { mount: "/work", freeBytes: 750 * GiB, totalBytes: 1500 * GiB, isT3Storage: true },
        { mount: "/run/media/theo/Backup", freeBytes: 1000 * GiB, totalBytes: 2000 * GiB },
        { mount: "/windows/c", freeBytes: 256 * GiB, totalBytes: 512 * GiB, isWslDrive: true },
        { mount: "/", freeBytes: 20 * GiB, totalBytes: 100 * GiB },
      ]);
    }).pipe(Effect.provide(layerConfig)),
  );

  it.effect("bounds total in-flight native FS probes when realpath and statfs stall", () => {
    const probes = makeHostProbes({ hangRealPath: true, hangStatfs: true });
    return Effect.gen(function* () {
      const hostResources = yield* HostResources.HostResources;
      const first = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* TestClock.adjust("3 seconds");
      const snapshot = yield* Fiber.join(first);
      expect(snapshot.cpuCount).toBe(8);
      // Primary T3 paths (2) + optional discovery (1) stay strictly below libuv's 4-worker default.
      expect(probes.statfsCalls()).toBe(3);
      expect(probes.realpathCalls() + probes.statfsCalls()).toBeLessThanOrEqual(3);
      yield* TestClock.adjust("6 seconds");
      const second = yield* Effect.forkChild(hostResources.read);
      yield* TestClock.adjust("200 millis");
      yield* Fiber.join(second);
      expect(probes.statfsCalls()).toBe(3);
      expect(probes.realpathCalls() + probes.statfsCalls()).toBeLessThanOrEqual(3);
    }).pipe(
      Effect.provide(
        linuxHost(
          {
            ...unlimitedCgroup,
            "/proc/self/mountinfo": ["48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw"],
          },
          probes,
        ),
      ),
    );
  });

  it.effect("keeps T3 pressure readable while discovery mounts are pending or stalled", () =>
    Effect.gen(function* () {
      const rootStarted = yield* Deferred.make<void>();
      const stalledStarted = yield* Deferred.make<void>();
      const probes = makeHostProbes({
        worktreesDisk: { bavail: 4 * 1024 * 1024, blocks: 2048 * 1024 * 1024, bsize: 512 },
        deferredStatfsPaths: ["/"],
        hungStatfsPaths: ["/mnt/stalled-1", "/mnt/stalled-2"],
        onStatfsStart: (path) => {
          if (path === "/") Deferred.doneUnsafe(rootStarted, Exit.void);
          if (path === "/mnt/stalled-1") Deferred.doneUnsafe(stalledStarted, Exit.void);
        },
      });
      yield* Effect.gen(function* () {
        const hostResources = yield* HostResources.HostResources;
        const sampleFiber = yield* Effect.forkChild(hostResources.read);
        yield* TestClock.adjust("200 millis");
        yield* Deferred.await(rootStarted);
        // Even while discovery is actively probing `/`, primary slots stay reserved for `readPressure`.
        const overlappingPressure = yield* hostResources.readPressure;
        expect(overlappingPressure).toMatchObject({
          disk: "severe",
          diskFreeBytes: 2 * GiB,
          diskRecoveryBytes: 23 * GiB,
        });
        probes.resolveStatfs("/");
        yield* Deferred.await(stalledStarted);
        yield* TestClock.adjust("2 seconds");
        const snapshot = yield* Fiber.join(sampleFiber);
        expect(snapshot.diskFreeBytes).toBe(2 * GiB);
        expect(snapshot.disks).toEqual([
          { mount: "/", freeBytes: 256 * GiB, totalBytes: 512 * GiB, isT3Storage: true },
        ]);
        const pressure = yield* hostResources.readPressure;
        expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 2 * GiB });
      }).pipe(
        Effect.provide(
          linuxHost(
            {
              ...unlimitedCgroup,
              "/proc/self/mountinfo": [
                [
                  "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
                  "50 48 259:1 / /mnt/stalled-1 rw,relatime - ext4 /dev/nvme1n1p1 rw",
                  "51 48 259:2 / /mnt/stalled-2 rw,relatime - ext4 /dev/nvme2n1p1 rw",
                ].join("\n"),
              ],
            },
            probes,
          ),
        ),
      );
    }),
  );

  it.effect("bounds total optional disk probing to one shared deadline across slow mounts", () =>
    Effect.gen(function* () {
      const slowMounts = Array.from({ length: 8 }, (_, index) => `/mnt/slow-${index + 1}`);
      const started1 = yield* Deferred.make<void>();
      const started2 = yield* Deferred.make<void>();
      const started3 = yield* Deferred.make<void>();
      const probes = makeHostProbes({
        deferredStatfsPaths: slowMounts,
        onStatfsStart: (path) => {
          if (path === "/mnt/slow-1") Deferred.doneUnsafe(started1, Exit.void);
          if (path === "/mnt/slow-2") Deferred.doneUnsafe(started2, Exit.void);
          if (path === "/mnt/slow-3") Deferred.doneUnsafe(started3, Exit.void);
        },
      });
      yield* Effect.gen(function* () {
        const hostResources = yield* HostResources.HostResources;
        const fiber = yield* Effect.forkChild(hostResources.read);
        yield* TestClock.adjust("200 millis");
        yield* Deferred.await(started1);
        yield* TestClock.adjust("700 millis");
        probes.resolveStatfs("/mnt/slow-1");
        yield* Deferred.await(started2);
        yield* TestClock.adjust("700 millis");
        probes.resolveStatfs("/mnt/slow-2");
        yield* Deferred.await(started3);
        yield* TestClock.adjust("100 millis");
        const snapshot = yield* Fiber.join(fiber);
        probes.resolveStatfs("/mnt/slow-3");
        expect(snapshot.cpuCount).toBe(8);
        expect(snapshot.disks?.map((disk) => disk.mount)).toEqual([
          "/",
          "/mnt/slow-1",
          "/mnt/slow-2",
        ]);
      }).pipe(
        Effect.provide(
          linuxHost(
            {
              ...unlimitedCgroup,
              "/proc/self/mountinfo": [
                [
                  "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/vg-root rw",
                  ...Array.from(
                    { length: 8 },
                    (_, index) =>
                      `${50 + index} 48 259:${index + 1} / /mnt/slow-${index + 1} rw,relatime - ext4 /dev/nvme${index + 1}n1p1 rw`,
                  ),
                ].join("\n"),
              ],
            },
            probes,
          ),
        ),
      );
    }),
  );

  it.effect(
    "runs Windows PowerShell by absolute system path when native drive discovery is unavailable",
    () =>
      Effect.gen(function* () {
        const commands: Array<string> = [];
        const winLayer = HostResources.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              FileSystem.layerNoop({}),
              Layer.succeed(HostProcess.Platform, "win32"),
              Layer.succeed(HostProcess.Environment, { SystemRoot: "D:\\WinSys" }),
              Layer.succeed(WindowsFixedDrives.NativeModulePath, null),
              makeHostProbes().layer,
              NativeTelemetryClient.layerTest(),
              layerConfig,
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make((command) => {
                  if (command._tag === "StandardCommand" && !isMediaHelper(command))
                    commands.push(command.command);
                  return Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "ChildProcess",
                      method: "spawn",
                    }),
                  );
                }),
              ),
            ),
          ),
        );
        yield* read.pipe(Effect.provide(winLayer));
        expect(commands).toEqual([
          String.raw`D:\WinSys\System32\WindowsPowerShell\v1.0\powershell.exe`,
        ]);
      }),
  );

  it.effect("discovers Windows fixed drives via native worker without spawning PowerShell", () =>
    Effect.gen(function* () {
      const config = yield* Config.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "win-fixed-drives-" });
      const fakeKoffiPath = `${dir}/fake-koffi.cjs`;
      yield* fs.writeFileString(
        fakeKoffiPath,
        `
module.exports = {
  out: (type) => type,
  pointer: (type) => type,
  load() {
    return {
      func(_cc, name) {
        if (name === "GetLogicalDrives") return () => (1 << 2) | (1 << 3) | (1 << 4) | (1 << 5);
        if (name === "GetDriveTypeW") return (root) => (root === "E:\\\\" ? 2 : 3);
        if (name === "GetVolumeInformationW") {
          return (root, buf) => {
            if (root === "F:\\\\") return 0;
            const label = root === "C:\\\\" ? "System" : "";
            buf.write(label + "\\0", 0, "utf16le");
            return 1;
          };
        }
        throw new Error("Unexpected Win32 call: " + name);
      },
    };
  },
};
`,
      );
      const probes = makeHostProbes({
        realPaths: {
          [config.baseDir]: "C:\\t3-state",
          [config.worktreesDir]: "C:\\t3-state\\worktrees",
        },
        disksByPath: {
          "C:\\": { bavail: 100, blocks: 500, bsize: 1024 },
          "D:\\": { bavail: 200, blocks: 1000, bsize: 1024 },
        },
      });
      const commands: Array<string> = [];
      const winLayer = HostResources.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            FileSystem.layerNoop({}),
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.Environment, { SystemRoot: "C:\\Windows" }),
            Layer.succeed(WindowsFixedDrives.NativeModulePath, fakeKoffiPath),
            Layer.succeed(WindowsFixedDrives.NativeWorkerGate, { inFlight: false }),
            probes.layer,
            NativeTelemetryClient.layerTest(),
            Layer.succeed(Config.ServerConfig, config),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) => {
                if (command._tag === "StandardCommand" && !isMediaHelper(command))
                  commands.push(command.command);
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "ChildProcess",
                    method: "spawn",
                  }),
                );
              }),
            ),
          ),
        ),
      );
      const snapshot = yield* read.pipe(Effect.provide(winLayer));
      expect(commands).toEqual([]);
      expect(snapshot.disks).toEqual([
        {
          mount: "C:\\",
          label: "System",
          freeBytes: 100 * 1024,
          totalBytes: 500 * 1024,
          isT3Storage: true,
        },
        { mount: "D:\\", freeBytes: 200 * 1024, totalBytes: 1000 * 1024 },
      ]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(layerConfig, NodeServices.layer))),
  );
});

describe("host mount parsers", () => {
  it("parses Linux mountinfo, filtering pseudo/boot/loop mounts and deduplicating bind, btrfs, and WSL mounts", () => {
    const mountInfo = [
      "34 48 0:30 / /run rw,nosuid - tmpfs tmpfs rw",
      "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/ubuntu--vg-root rw",
      "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
      "60 48 7:0 / /snap/core/1 ro,nodev - squashfs /dev/loop0 ro",
      "62 48 8:16 / /mnt/readonly ro,relatime - ext4 /dev/sdb1 ro",
      "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "395 48 252:4 /.t3 /home/theo/.t3 rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "410 48 0:45 / /run/media/theo/My\\040Drive rw,relatime - exfat /dev/sdc1 rw",
      "420 48 0:51 /@ /mnt/btrfs rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "421 48 0:52 /@home /mnt/btrfs/home rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "430 48 0:60 / /tank/projects rw,noatime - zfs tank/projects rw",
      "440 48 0:70 / /mnt/c rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
      "441 48 0:70 /Users /mnt/win-users rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
    ].join("\n");

    expect(
      HostResources.parseLinuxMounts(mountInfo, ["/home/theo/.t3", "/home/theo/.t3/worktrees"]),
    ).toEqual([
      { mount: "/", isT3Storage: false },
      { mount: "/work", isT3Storage: true },
      { mount: "/run/media/theo/My Drive", isT3Storage: false },
      { mount: "/mnt/btrfs", isT3Storage: false },
      { mount: "/mnt/c", isT3Storage: false, isWslDrive: true },
    ]);
  });

  it("parses macOS mount output, collapsing APFS containers and ignoring nobrowse/network mounts", () => {
    const mountOutput = [
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "devfs on /dev (devfs, local, nobrowse)",
      "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)",
      "/dev/disk3s7 on /Volumes/SharedPool (apfs, local, journaled)",
      "/dev/disk5s1 on /Volumes/Samsung T7 (apfs, local, nodev, nosuid, journaled)",
      "/dev/disk7s1 on /Volumes/Firefox (apfs, local, nodev, nosuid, read-only, noowners)",
      "//user@nas/share on /Volumes/NAS (smbfs, nodev, nosuid, mounted by user)",
    ].join("\n");

    expect(
      HostResources.parseDarwinMounts(mountOutput, [
        "/System/Volumes/Data/Users/theo/.t3",
        "/Volumes/Samsung T7/worktrees",
      ]),
    ).toEqual([
      { mount: "/", isT3Storage: true },
      { mount: "/Volumes/Samsung T7", label: "Samsung T7", isT3Storage: true },
    ]);
  });
});

const quiet: HostResources.PressureSample = {
  memorySome: 0,
  memoryFull: 0,
  agentsMemoryFull: 0,
  memoryAvailableShare: 0.6,
  darwinMemoryLevel: null,
  cpuSome: 0,
  ioFull: 0,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: 500 * GiB,
  diskTotalBytes: 1000 * GiB,
};
const unread: HostResources.PressureSample = {
  memorySome: null,
  memoryFull: null,
  agentsMemoryFull: null,
  memoryAvailableShare: null,
  darwinMemoryLevel: null,
  cpuSome: null,
  ioFull: null,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: null,
  diskTotalBytes: null,
};
const levels = (overrides: Partial<HostResources.PressureLevels>) => ({
  ...HostResources.CALM,
  ...overrides,
});

describe("pressure levels", () => {
  it.each([
    { name: "a quiet host", previous: {}, sample: quiet, expected: {} },
    {
      name: "throttled agents, as in the 4 h freeze",
      previous: {},
      sample: { ...quiet, memorySome: 30, memoryFull: 3, agentsMemoryFull: 85 },
      expected: { memory: "severe" },
    },
    {
      name: "brief memory stalls",
      previous: {},
      sample: { ...quiet, memorySome: 12, memoryAvailableShare: 0.05 },
      expected: { memory: "elevated" },
    },
    {
      name: "macOS critical memory pressure",
      previous: {},
      sample: { ...unread, darwinMemoryLevel: 4 },
      expected: { memory: "severe" },
    },
    {
      name: "work waiting for a CPU most of the last minute",
      previous: {},
      sample: { ...quiet, cpuSome: 70 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs, without PSI",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.02 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs while they sit mostly idle",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.85 },
      expected: {},
    },
    {
      name: "storage stalling every task",
      previous: {},
      sample: { ...quiet, ioFull: 12 },
      expected: { io: "elevated" },
    },
    {
      name: "a disk under 5 GiB free",
      previous: {},
      sample: { ...quiet, diskFreeBytes: 4 * GiB },
      expected: { disk: "severe" },
    },
    {
      name: "a sample where nothing could be read",
      previous: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
      sample: unread,
      expected: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
    },
  ] as const)("reads $name", ({ previous, sample, expected }) => {
    expect(HostResources.nextPressureLevels(levels(previous), sample)).toEqual(levels(expected));
  });

  it("does not say memory is slowing agents while only a job outside T3 stalls at its own limit", () => {
    // Host-wide `full` tracks one cgroup throttled at its own limit while the agents never wait.
    const sample = { ...quiet, memorySome: 35, memoryFull: 33, agentsMemoryFull: 0 };
    expect(HostResources.nextPressureLevels(levels({}), sample).memory).not.toBe("severe");
  });

  it("does not call the CPU overloaded while only a job outside T3 waits on its own cpu.max", () => {
    // Host CPU PSI counts tasks held back by one cgroup's quota while most cores sit idle.
    const capped = { ...quiet, cpuSome: 59.5, cpuIdle: 0.78 };
    expect(HostResources.nextPressureLevels(levels({}), capped).cpu).toBe("none");
    expect(HostResources.nextPressureLevels(levels({ cpu: "severe" }), capped).cpu).toBe("none");
  });
});

describe("HostResources pressure on Linux", () => {
  const scope = "/agents/owned/t3code-claude-0123abcd.scope";
  const pressured = (
    overrides: Record<string, ReadonlyArray<string>>,
    probes: ReturnType<typeof makeHostProbes> = makeHostProbes(),
  ) =>
    linuxHost(
      {
        "/proc/pressure/memory": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        "/proc/pressure/cpu": ["some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n"],
        "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
        "/sys/fs/cgroup/agents/memory.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
        [`/sys/fs/cgroup${scope}/memory.current`]: [`${900 * MiB}\n`],
        [`/sys/fs/cgroup${scope}/cpu.stat`]: ["usage_usec 0\n", "usage_usec 15000000\n"],
        ...overrides,
      },
      probes,
    ).pipe(
      Layer.provide(
        Layer.succeed(AgentScope.AgentScope, {
          ...AgentScope.AgentScope.defaultValue(),
          controlGroups: Effect.succeed({
            slice: "/agents",
            scopes: [{ path: scope, threadId: "thread-1", agent: "claude" }],
          }),
        }),
      ),
    );

  // A level CPU PSI would raise is checked against CPU time, read twice 200 ms apart at first.
  const readPressure = Effect.gen(function* () {
    const fiber = yield* Effect.forkChild((yield* HostResources.HostResources).readPressure);
    yield* TestClock.adjust("200 millis");
    return yield* Fiber.join(fiber);
  });

  it.effect("names the agents using the most CPU while work waits for one", () =>
    Effect.gen(function* () {
      const hostResources = yield* HostResources.HostResources;
      const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("6 seconds");
      const [first, second] = yield* Fiber.join(samples);
      expect(first).toMatchObject({ cpu: "severe", memory: "none", disk: "none" });
      // One reading cannot tell CPU use; the next one, 15 s of CPU in 5 s, can.
      expect(first?.heaviestAgents).toEqual([]);
      expect(second?.heaviestAgents).toEqual([
        { threadId: "thread-1", agent: "claude", memoryBytes: 960 * MiB, cpuCores: 3 },
      ]);
    }).pipe(Effect.provide(pressured({}, makeHostProbes({ busy: 0.98 })))),
  );

  it.effect("stamps when each severe episode began, so a new one is told apart", () =>
    Effect.gen(function* () {
      const starts: Array<number | undefined> = [];
      for (let sample = 0; sample < 4; sample++) {
        yield* TestClock.adjust("5 seconds");
        starts.push((yield* readPressure).severeSince?.cpu);
      }
      expect(starts).toEqual([5_200, 5_200, undefined, 20_800]);
    }).pipe(
      Effect.provide(
        pressured(
          {
            "/proc/pressure/cpu": [
              "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
              "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
              "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
              "some avg10=90.00 avg60=75.00\nfull avg10=0.00 avg60=0.00\n",
            ],
          },
          makeHostProbes({ busy: 0.98 }),
        ),
      ),
    ),
  );

  it.effect("reports low memory for stalled agents only when they are close to a limit", () =>
    Effect.gen(function* () {
      expect((yield* readPressure).memory).toBe("none");
      expect((yield* readPressure).memory).toBe("severe");
      // Room in the agents slice, but not under its parent's tighter cap.
      expect((yield* readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/meminfo": ["MemTotal: 120000000 kB\nMemAvailable: 88000000 kB\n"],
          "/sys/fs/cgroup/agents/memory.pressure": ["full avg10=24.76\n"],
          "/sys/fs/cgroup/agents/memory.high": [`${100 * GiB}\n`],
          "/sys/fs/cgroup/agents/memory.max": [`${110 * GiB}\n`],
          "/sys/fs/cgroup/agents/memory.current": [`${99 * GiB}\n`],
          "/sys/fs/cgroup/agents/memory.stat": [
            `inactive_file ${75 * GiB}\n`,
            `inactive_file ${GiB}\n`,
            `inactive_file ${75 * GiB}\n`,
          ],
          "/sys/fs/cgroup/memory.high": ["max\n", "max\n", `${36 * GiB}\n`],
          "/sys/fs/cgroup/memory.current": [`${35 * GiB}\n`],
        }),
      ),
    ),
  );

  it.effect("leaves reclaimable file cache and slab out of an agent's memory", () =>
    Effect.gen(function* () {
      const pressure = yield* readPressure;
      expect(pressure.memory).toBe("severe");
      expect(pressure.heaviestAgents).toHaveLength(1);
      expect(pressure.heaviestAgents[0]?.memoryBytes).toBeLessThan(GiB);
    }).pipe(
      Effect.provide(
        pressured({
          "/sys/fs/cgroup/agents/memory.pressure": ["full avg10=60.00\n"],
          [`/sys/fs/cgroup${scope}/memory.current`]: [`${4500 * MiB}\n`],
          [`/sys/fs/cgroup${scope}/memory.stat`]: [
            `anon ${180 * MiB}\ninactive_file ${3900 * MiB}\nslab_reclaimable ${370 * MiB}\n`,
          ],
        }),
      ),
    ),
  );

  it.effect("keeps an agent's own memory when its cache shrinks between the two reads", () =>
    Effect.gen(function* () {
      const pressure = yield* readPressure;
      expect(pressure.heaviestAgents).toMatchObject([{ memoryBytes: 640 * MiB }]);
    }).pipe(
      Effect.provide(
        pressured({
          "/sys/fs/cgroup/agents/memory.pressure": ["full avg10=60.00\n"],
          [`/sys/fs/cgroup${scope}/memory.current`]: [`${700 * MiB}\n`],
          [`/sys/fs/cgroup${scope}/memory.stat`]: [`anon ${640 * MiB}\nactive_file ${2 * GiB}\n`],
        }),
      ),
    ),
  );

  // Host I/O PSI counts threads parked on io_uring as stalled while the disk is idle.
  it.effect("grades the agents' I/O pressure, not the host's", () =>
    Effect.gen(function* () {
      expect((yield* readPressure).io).toBe("none");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=66.00 avg60=67.00\nfull avg10=63.00 avg60=61.00\n"],
          "/sys/fs/cgroup/agents/io.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
        }),
      ),
    ),
  );

  // Docker without systemd: no agents slice, and /proc/pressure is the whole host's.
  it.effect("grades a container's own memory and I/O pressure, not the host's", () =>
    Effect.gen(function* () {
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ memory: "none", io: "none" });
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/\n"],
          "/proc/pressure/memory": ["some avg10=4.70 avg60=4.00\nfull avg10=2.80 avg60=2.40\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=66.00 avg60=67.00\nfull avg10=63.00 avg60=61.00\n"],
          "/sys/fs/cgroup/io.pressure": [
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
          ],
          "/sys/fs/cgroup/memory.pressure": [
            "some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n",
          ],
          "/sys/fs/cgroup/memory.max": [`${192 * GiB}\n`],
          "/sys/fs/cgroup/memory.current": [`${18 * GiB}\n`],
        }),
      ),
    ),
  );

  // WSL2 without systemd: no agents slice, the server in the root cgroup, and host PSI rising
  // for a job outside T3 while most memory is available.
  it.effect("does not report low memory from host PSI while most memory is available", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("none");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/\n"],
          "/proc/pressure/memory": ["some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 28311552 kB\nMemAvailable: 22020096 kB\n"],
          "/sys/fs/cgroup/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
        }),
      ),
    ),
  );

  // Native Linux systemd service without an agents slice or cgroup memory cap: transient service
  // memory PSI spikes must still check host MemAvailable.
  it.effect("does not report low memory for an unconstrained systemd service with free RAM", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("none");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 37748736 kB\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["max\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.high": ["max\n"],
          "/sys/fs/cgroup/system.slice/memory.max": ["max\n"],
          "/sys/fs/cgroup/system.slice/memory.high": ["max\n"],
        }),
      ),
    ),
  );

  it.effect("still reports low memory when an ancestor cgroup memory limit is nearly full", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 37748736 kB\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["max\n"],
          "/sys/fs/cgroup/system.slice/memory.max": [`${8 * GiB}\n`],
          "/sys/fs/cgroup/system.slice/memory.current": [`${8000 * MiB}\n`],
          "/sys/fs/cgroup/system.slice/memory.stat": [`inactive_file ${100 * MiB}\n`],
        }),
      ),
    ),
  );

  it.effect("reports low memory for an unconstrained systemd service when host RAM is low", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 3145728 kB\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["max\n"],
          "/sys/fs/cgroup/system.slice/memory.max": ["max\n"],
        }),
      ),
    ),
  );

  it.effect(
    "does not report low memory for a memory-capped container whose usage is reclaimable cache",
    () =>
      Effect.gen(function* () {
        expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("none");
      }).pipe(
        Effect.provide(
          linuxHost({
            "/proc/self/cgroup": ["0::/\n"],
            "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 37748736 kB\n"],
            "/sys/fs/cgroup/memory.pressure": [
              "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
            ],
            "/sys/fs/cgroup/memory.max": [`${8 * GiB}\n`],
            "/sys/fs/cgroup/memory.current": [`${8000 * MiB}\n`],
            "/sys/fs/cgroup/memory.stat": [`inactive_file ${5 * GiB}\n`],
          }),
        ),
      ),
  );

  it.effect("reports low memory for a container near memory.max even when host RAM is free", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 50331648 kB\n"],
          "/sys/fs/cgroup/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/memory.max": [`${4 * GiB}\n`],
          "/sys/fs/cgroup/memory.current": [`${3950 * MiB}\n`],
          "/sys/fs/cgroup/memory.stat": [`inactive_file ${100 * MiB}\n`],
        }),
      ),
    ),
  );

  it.effect("reports low memory when a capped cgroup cannot read memory.current", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 50331648 kB\n"],
          "/sys/fs/cgroup/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/memory.max": [`${4 * GiB}\n`],
        }),
      ),
    ),
  );

  it.effect(
    "does not report low memory on a hybrid cgroup systemd service without an agents slice when RAM is free",
    () =>
      Effect.gen(function* () {
        expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("none");
      }).pipe(
        Effect.provide(
          linuxHost({
            "/proc/self/mountinfo": [
              [
                "30 29 0:26 / /sys/fs/cgroup/memory rw,relatime - cgroup cgroup rw,memory",
                "31 29 0:27 / /sys/fs/cgroup/unified rw,relatime - cgroup2 cgroup2 rw,nsdelegate",
              ].join("\n"),
            ],
            "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
            "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 37748736 kB\n"],
            "/sys/fs/cgroup/unified/system.slice/t3code.service/memory.pressure": [
              "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
            ],
          }),
        ),
      ),
  );

  it.effect("reports low memory when memory.high is exceeded even if memory.max is unlimited", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 50331648 kB\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["max\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.high": [`${4 * GiB}\n`],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.current": [`${4300 * MiB}\n`],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.stat": [`inactive_file 0\n`],
        }),
      ),
    ),
  );

  it.effect("reports low memory when memory.max is 0", () =>
    Effect.gen(function* () {
      expect((yield* (yield* HostResources.HostResources).readPressure).memory).toBe("severe");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/meminfo": ["MemTotal: 62914560 kB\nMemAvailable: 50331648 kB\n"],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
            "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
          ],
          "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["0\n"],
        }),
      ),
    ),
  );

  it.effect(
    "clears severe memory pressure once host RAM recovers even while PSI avg10 decays",
    () =>
      Effect.gen(function* () {
        const hostResources = yield* HostResources.HostResources;
        const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* TestClock.adjust("5 seconds");
        const [first, second] = yield* Fiber.join(samples);
        expect(first?.memory).toBe("severe");
        expect(second?.memory).toBe("none");
      }).pipe(
        Effect.provide(
          linuxHost({
            "/proc/self/cgroup": ["0::/system.slice/t3code.service\n"],
            "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/pressure/io": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
            "/proc/meminfo": [
              "MemTotal: 62914560 kB\nMemAvailable: 3145728 kB\n",
              "MemTotal: 62914560 kB\nMemAvailable: 37748736 kB\n",
            ],
            "/sys/fs/cgroup/system.slice/t3code.service/memory.pressure": [
              "some avg10=14.00 avg60=6.40\nfull avg10=11.70 avg60=6.30\n",
              "some avg10=8.00 avg60=6.40\nfull avg10=6.00 avg60=6.30\n",
            ],
            "/sys/fs/cgroup/system.slice/t3code.service/memory.max": ["max\n"],
          }),
        ),
      ),
  );

  // systemd's hybrid layout mounts cgroup v2, and so the slice's PSI, beside the v1 controllers.
  it.effect("grades the agents' memory pressure, not the host's, on a hybrid cgroup host", () =>
    Effect.gen(function* () {
      expect((yield* readPressure).memory).toBe("none");
    }).pipe(
      Effect.provide(
        linuxHost({
          "/proc/self/mountinfo": [
            [
              "30 29 0:26 / /sys/fs/cgroup/memory rw,relatime - cgroup cgroup rw,memory",
              "31 29 0:27 / /sys/fs/cgroup/unified rw,relatime - cgroup2 cgroup2 rw,nsdelegate",
            ].join("\n"),
          ],
          "/proc/meminfo": ["MemTotal: 130000000 kB\nMemAvailable: 88000000 kB\n"],
          "/proc/pressure/memory": ["some avg10=42.13 avg60=30.03\nfull avg10=5.69 avg60=5.97\n"],
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/sys/fs/cgroup/unified/agents/memory.pressure": ["some avg10=0.00\nfull avg10=0.00\n"],
        }).pipe(
          Layer.provide(
            Layer.succeed(AgentScope.AgentScope, {
              ...AgentScope.AgentScope.defaultValue(),
              controlGroups: Effect.succeed({ slice: "/agents", scopes: [] }),
            }),
          ),
        ),
      ),
    ),
  );

  it.effect("reports a nearly full disk with its free space", () =>
    Effect.gen(function* () {
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure).toMatchObject({ disk: "severe", diskFreeBytes: 3 * GiB });
    }).pipe(
      Effect.provide(
        pressured(
          {
            "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          },
          makeHostProbes({
            disk: { bavail: 3 * 1024 * 1024 * 2, blocks: 1024 * 1024 * 1024, bsize: 512 },
          }),
        ),
      ),
    ),
  );

  it.effect("falls back from a missing agents io.pressure to the root cgroup, not the host's", () =>
    Effect.gen(function* () {
      const pressure = yield* (yield* HostResources.HostResources).readPressure;
      expect(pressure.io).toBe("none");
    }).pipe(
      Effect.provide(
        pressured({
          "/proc/pressure/cpu": ["some avg10=0.00 avg60=0.00\nfull avg10=0.00 avg60=0.00\n"],
          "/proc/pressure/io": ["some avg10=60.00 avg60=55.00\nfull avg10=60.00 avg60=55.00\n"],
          "/sys/fs/cgroup/io.pressure": [
            "some avg10=5.00 avg60=4.50\nfull avg10=4.00 avg60=4.50\n",
          ],
        }),
      ),
    ),
  );
});

const answersOnce = (level: number) => {
  let answered = false;
  return Effect.sync(() => {
    if (answered) return null;
    answered = true;
    return level;
  });
};

const layerDarwin = (monitor: Partial<NativeTelemetryClient.NativeTelemetryClient["Service"]>) =>
  HostResources.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        NativeTelemetryClient.layerTest(monitor),
        Layer.succeed(HostProcess.Platform, "darwin"),
        makeHostProbes().layer,
        FileSystem.layerNoop({}),
        layerConfig,
        // Under pressure a new process may never start, so sampling must not spawn one.
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("sampling spawned a process")),
        ),
      ),
    ),
  );

describe("HostResources pressure on macOS", () => {
  it.effect("keeps critical pressure visible but only warns above 8 GiB across the app", () => {
    let bytes = 2 * GiB;
    return Effect.gen(function* () {
      const hostResources = yield* HostResources.HostResources;
      const samples = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* TestClock.adjust("5 seconds");
      const pressures = yield* Fiber.join(samples);
      expect(pressures.map((p) => p.memory)).toEqual(["severe", "severe"]);
      expect(pressures.map(hostPressureWarningKinds)).toEqual([[], ["memory"]]);
    }).pipe(
      Effect.provide(
        layerDarwin({
          memoryPressureLevel: Effect.succeed(4),
          processFootprints: Effect.sync(() => [
            { pid: 1, ppid: 0, name: "desktop", footprintBytes: bytes++ },
            { pid: 2, ppid: 1, name: "agent", footprintBytes: 6 * GiB },
          ]),
        }),
      ),
    );
  });

  it.effect("reads the level from the running sidecar instead of spawning sysctl", () =>
    Effect.gen(function* () {
      const hostResources = yield* HostResources.HostResources;
      const [first] = yield* Stream.take(hostResources.pressure, 1).pipe(Stream.runCollect);
      expect(first?.memory).toBe("severe");
      const later = yield* Stream.take(hostResources.pressure, 2).pipe(
        Stream.runCollect,
        Effect.forkScoped,
      );
      // The sidecar stops answering: the warning must not outlive the pressure.
      yield* TestClock.adjust("30 seconds");
      expect((yield* Fiber.join(later)).map((pressure) => pressure.memory)).toEqual([
        "severe",
        "none",
      ]);
    }).pipe(Effect.provide(layerDarwin({ memoryPressureLevel: answersOnce(4) }))),
  );
});

describe("Autopilot", () => {
  const snapshot = {
    sampledAt: 0,
    availableMemoryBytes: 8 * 2 ** 30,
    totalMemoryBytes: 16 * 2 ** 30,
    cpuUtilization: 0.3,
    cpuCount: 8,
  };
  const work = (name: string, text = "", background = false, since = 0): Work => ({
    id: RunId.make(name),
    threadId: ThreadId.make(name),
    kind: predictWork(text),
    ancestors: [],
    background,
    since,
    queuedAt: since,
  });
  it("admits nested dependencies without admitting a competing sibling at capacity one", () => {
    const pilot = new Autopilot();
    pilot.sample({ ...snapshot, cpuCount: 2 }, CALM_HOST_PRESSURE, "balanced", 0);
    const root = work("root", "cargo build");
    const child = { ...work("child", "cargo build"), ancestors: [root.threadId] };
    const sibling = { ...work("sibling", "cargo build"), ancestors: [root.threadId] };
    const leaf = { ...work("leaf", "cargo build"), ancestors: [child.threadId, root.threadId] };
    for (const job of [root, child, sibling, leaf]) pilot.enqueue(job);
    expect(pilot.admit(root.id, 0)).toBe(true);
    expect(pilot.admit(child.id, 0)).toBe(true);
    expect(pilot.admit(sibling.id, 0)).toBe(false);
    expect(pilot.admit(leaf.id, 0)).toBe(true);
    pilot.release(child.id);
    pilot.enqueue(root);
    expect(pilot.admit(root.id, 0)).toBe(true);
    pilot.release(leaf.id);
    expect(pilot.admit(sibling.id, 5000)).toBe(true);
  });
  it("reserves jobs for commands and requests, not for messages that only mention one", () => {
    for (const tool of ["vp", "pnpm", "bun", "yarn"]) {
      for (const action of ["build", "test"]) {
        expect(predictWork(`${tool} ${action}`)).toBe(action);
        expect(predictWork(`${tool} run ${action}`)).toBe(action);
      }
    }
    expect(predictWork("npm run build")).toBe("build");
    expect(predictWork("npm run test")).toBe("test");
    expect(predictWork("run npm install")).toBe("install");
    expect(predictWork("Can you please run `cargo build`?")).toBe("build");
    expect(predictWork("Run the tests and fix what fails")).toBe("test");
    expect(predictWork("npm install lodash")).toBe("install");
    expect(predictWork("cd ios && pod install")).toBe("install");
    expect(predictWork("npm run build && npm test")).toBe("build");
    expect(predictWork("pytest tests/test_x.py -k login")).toBe("test");
    expect(predictWork("Looks good. Run the tests.")).toBe("test");
    for (const mention of [
      "Explain why npm install is slow, don't run it",
      "Do not run the tests; just read the file",
      "What does cargo build do?",
      "cargo build --release fails with a linker error",
      "Fix the login redirect, then run the tests",
      "Run the tests only if you change code",
      "npm install hangs",
      "> run the tests\nWhy did that fail?",
      "```\nrun npm install\n```\nWhat does this step do?",
    ]) {
      expect([mention, predictWork(mention)]).toEqual([mention, "general"]);
    }
  });
  it("admits a delegated child and its wake-up without a fixed delay under low disk", () => {
    const pilot = new Autopilot();
    pilot.sample(
      { ...snapshot, cpuCount: 2 },
      { ...CALM_HOST_PRESSURE, disk: "severe" },
      "balanced",
      0,
    );
    const parent = work("parent");
    const child = { ...work("child", "", true), ancestors: [parent.threadId] };
    pilot.enqueue(parent);
    expect(pilot.admit(parent.id, 0)).toBe(true);
    pilot.enqueue(child);
    expect(pilot.admit(child.id, 5000)).toBe(true);
    pilot.release(child.id);
    pilot.release(parent.id);
    const wake = work("wake", "", true, 10000);
    pilot.enqueue(wake);
    expect(pilot.admit(wake.id, 10000)).toBe(true);
  });
  it("keeps ordinary requests moving around idle approvals and low storage", () => {
    const pilot = new Autopilot();
    const first = work("one", "cargo build");
    const second = work("two", "cargo build");
    expect(predictWork("Build the settings screen and add tests")).toBe("general");
    pilot.sample(
      { ...snapshot, cpuCount: 2 },
      { ...CALM_HOST_PRESSURE, disk: "severe" },
      "balanced",
      0,
    );
    pilot.enqueue(first);
    pilot.enqueue(second);
    expect(pilot.admit(first.id, 0)).toBe(true);
    pilot.observeStatus(first.id, "waiting");
    expect(pilot.admit(second.id, 5000)).toBe(true);
    pilot.observeStatus(first.id, "running");
    expect(pilot.snapshot.running).toBe(2);
  });
  it("replaces a same-id restart reservation and recovers after the final turn", () => {
    const pilot = new Autopilot();
    const run = work("restart", "cargo build");
    pilot.sample(snapshot, CALM_HOST_PRESSURE, "balanced", 0);
    pilot.enqueue(run);
    expect(pilot.admit(run.id, 0)).toBe(true);
    pilot.enqueue(run);
    expect(pilot.snapshot).toMatchObject({ running: 0, parked: 1 });
    expect(pilot.admit(run.id, 1)).toBe(true);
    pilot.sample(snapshot, { ...CALM_HOST_PRESSURE, memory: "severe" }, "balanced", 1000);
    pilot.release(run.id);
    pilot.sample({ ...snapshot, sampledAt: 20000 }, CALM_HOST_PRESSURE, "balanced", 20000);
    expect(pilot.snapshot).toMatchObject({ running: 0, critical: false, constrained: false });
  });
  it("parks under critical pressure, drains gradually and forgets cancelled work", () => {
    const pilot = new Autopilot();
    const [a, b, c, d] = [work("a"), work("b"), work("c"), work("d")] as const;
    for (const job of [a, b, c, d]) pilot.enqueue(job);
    pilot.sample(snapshot, { ...CALM_HOST_PRESSURE, memory: "severe" }, "balanced", 0);
    expect(pilot.admit(a.id, 0)).toBe(false);
    pilot.release(a.id);
    pilot.sample(snapshot, CALM_HOST_PRESSURE, "balanced", 16000);
    expect(pilot.admit(b.id, 16000)).toBe(true);
    expect(pilot.admit(c.id, 16000)).toBe(false);
    expect(pilot.admit(c.id, 21000)).toBe(true);
    expect(pilot.admit(d.id, 21000)).toBe(false);
    expect(pilot.admit(d.id, 26000)).toBe(true);
    expect(pilot.snapshot).toMatchObject({ running: 3, parked: 0 });
  });
  it("starts parked work slowly, users first, while pressure never ends", () => {
    const starts = (
      jobs: ReadonlyArray<Work>,
      running: ReadonlyArray<Work> = [],
      {
        io = "severe",
        freeGiB = 8,
        endsAt = Infinity,
      }: { io?: "none" | "elevated" | "severe"; freeGiB?: number; endsAt?: number } = {},
    ) => {
      const pilot = new Autopilot();
      const host = { ...snapshot, availableMemoryBytes: freeGiB * 2 ** 30 };
      pilot.sample(host, CALM_HOST_PRESSURE, "balanced", 0);
      for (const job of running) {
        pilot.enqueue(job);
        pilot.admit(job.id, 0);
      }
      for (const job of jobs) pilot.enqueue(job);
      const started: Array<string> = [];
      for (let now = 0; now <= 600_000; now += 5_000) {
        const pressure = { ...CALM_HOST_PRESSURE, io };
        pilot.sample({ ...host, sampledAt: now }, pressure, "balanced", now);
        if (now === endsAt) for (const job of running) pilot.release(job.id);
        for (const job of jobs) {
          if (pilot.admit(job.id, now)) started.push(`${job.id} ${now / 1000}s`);
        }
      }
      return started;
    };
    const parent = work("parent");
    const child = { ...work("child", "", true), ancestors: [parent.threadId] };
    const sibling = { ...work("sibling", "", true), ancestors: [parent.threadId] };
    const bot = work("bot", "", true);
    const build = work("build", "cargo build");
    expect(starts([work("chat")])).toEqual(["chat 15s"]);
    expect(starts([bot, work("chat"), work("later", "", false, 5_000)])).toEqual([
      "chat 15s",
      "later 75s",
      "bot 195s",
    ]);
    expect(starts([child, sibling], [parent])).toEqual(["child 15s", "sibling 75s"]);
    // A chat waits for the delegate that a user's thread asked for first, not for all of them.
    const [first, second] = [child, sibling].map((delegate) => ({
      ...delegate,
      background: false,
    }));
    expect(starts([first!, second!, work("chat", "", false, 5_000)], [parent])).toEqual([
      "child 15s",
      "chat 135s",
      "sibling 255s",
    ]);
    // Bots wait for each other to end, but not for chats, which can go on for hours.
    const four = (background: boolean) =>
      ["one", "two", "three", "four"].map((name) => work(name, "", background));
    expect(starts([bot], four(false))).toEqual(["bot 240s"]);
    expect(starts([bot], four(true), { endsAt: 400_000 })).toEqual(["bot 400s"]);
    // A build that a person asked for waits a minute for each run beside it, on a calm host too.
    // Another build holds it for up to ten, counted from when it got here. Then one goes at a time.
    const next = work("next", "cargo build");
    const followUp = { ...work("followUp", "cargo build", false, -3_600_000), queuedAt: 0 };
    for (const io of ["none", "elevated", "severe"] as const) {
      expect(starts([build, next], four(false), { io })).toEqual(["build 240s", "next 600s"]);
      expect(starts([followUp, next], [build], { io })).toEqual(["followUp 600s"]);
    }
    // A build without memory waits as long for the run beside it, but holds up no chat.
    for (const io of ["severe", "elevated"] as const) {
      expect(starts([build, work("chat")], [work("long")], { io, freeGiB: 1.5 })).toEqual([
        "chat 60s",
        "build 600s",
      ]);
    }
    // Long runs fill both slots that elevated pressure leaves, so whatever someone waits for goes at
    // the pace of severe pressure. A bot keeps to the slots. It gets one once it is free, which does
    // not set the next chat back.
    const full = [[work("one"), work("two")], { io: "elevated", endsAt: 400_000 }] as const;
    const chats = ["a", "b", "c"].map((name) => work(name, "", false, 40_000));
    expect(starts([build, bot, ...chats], ...full)).toEqual([
      "build 120s",
      "a 300s",
      "bot 400s",
      "b 420s",
      "c 600s",
    ]);
    // A delegate's build waits for the other one, however long that takes.
    expect(starts([build, { ...child, kind: "build" }], ...full)).toEqual(["build 120s"]);
  });
  it("reopens multiple slots on recovery and keeps pressure limits on a busy host", () => {
    const pilot = new Autopilot();
    const jobs = Array.from({ length: 4 }, (_, i) => work(String(i)));
    for (const job of jobs) pilot.enqueue(job);
    pilot.sample(snapshot, { ...CALM_HOST_PRESSURE, cpu: "elevated" }, "balanced", 0);
    expect(jobs.map((job) => pilot.admit(job.id, 0))).toEqual([true, true, false, false]);
    pilot.sample(
      { ...snapshot, sampledAt: 5000, cpuUtilization: 0 },
      CALM_HOST_PRESSURE,
      "balanced",
      5000,
    );
    expect(jobs.slice(2).map((job) => pilot.admit(job.id, 5000))).toEqual([true, true]);
  });
  it("leaves CPU headroom without stalling lone background work, children or aged requests", () => {
    const pilot = new Autopilot();
    pilot.sample({ ...snapshot, cpuUtilization: 0.96 }, CALM_HOST_PRESSURE, "balanced", 0);
    const first = work("first", "", true);
    const next = work("next", "", true);
    const child = { ...work("child", "", true), ancestors: [first.threadId] };
    for (const job of [first, next, child]) pilot.enqueue(job);
    expect(pilot.admit(first.id, 0)).toBe(true);
    expect(pilot.admit(next.id, 0)).toBe(false);
    expect(pilot.admit(child.id, 0)).toBe(true);
    pilot.release(child.id);
    expect(pilot.admit(next.id, 30000)).toBe(true);
  });
  it("holds memory through delayed provider startup and expires from admission time", () => {
    const pilot = new Autopilot();
    const small = { ...snapshot, availableMemoryBytes: 2 * 2 ** 30 };
    pilot.sample(small, CALM_HOST_PRESSURE, "balanced", 0);
    const a = work("a", "vp test"),
      b = work("b", "vp test");
    pilot.enqueue(a);
    pilot.enqueue(b);
    expect(pilot.admit(a.id, 10000)).toBe(true);
    expect(pilot.admit(b.id, 10000)).toBe(false);
    for (const now of [15000, 30000, 60000]) {
      pilot.sample({ ...small, sampledAt: now }, CALM_HOST_PRESSURE, "balanced", now);
      expect(pilot.admit(b.id, now)).toBe(false);
    }
    expect(pilot.admit(b.id, 70000)).toBe(true);
  });
  it("credits a solo provider's growth without releasing the rest of its reservation", () => {
    const pilot = new Autopilot();
    const small = { ...snapshot, availableMemoryBytes: 3 * 2 ** 30 };
    pilot.sample(small, CALM_HOST_PRESSURE, "balanced", 0);
    const a = work("a", "vp test"),
      b = work("b", "vp test");
    pilot.enqueue(a);
    pilot.enqueue(b);
    expect(pilot.admit(a.id, 0)).toBe(true);
    pilot.sample(
      { ...small, availableMemoryBytes: 2 * 2 ** 30, sampledAt: 5000 },
      CALM_HOST_PRESSURE,
      "balanced",
      5000,
    );
    expect(pilot.admit(b.id, 5000)).toBe(true);
  });
  it("charges only the unobserved portion of a starting turn", () => {
    const pilot = new Autopilot();
    const small = { ...snapshot, availableMemoryBytes: 2 * 2 ** 30 };
    const a = work("a", "vp test"),
      b = work("b", "vp test");
    pilot.sample(small, CALM_HOST_PRESSURE, "balanced", 0);
    pilot.enqueue(a);
    pilot.enqueue(b);
    expect(pilot.admit(a.id, 0)).toBe(true);
    for (const [at, bytes] of [
      [5000, 2 ** 29],
      [10000, 2 ** 30],
    ] as const) {
      pilot.sample(
        { ...small, sampledAt: at },
        {
          ...CALM_HOST_PRESSURE,
          memory: "elevated",
          heaviestAgents: [
            { threadId: a.threadId, agent: "test", cpuCores: 0, memoryBytes: bytes },
          ],
        },
        "balanced",
        at,
      );
      expect(pilot.admit(b.id, at)).toBe(at === 10000);
    }
  });
  it("uses measured solo growth to guard the next expensive turn", () => {
    const pilot = new Autopilot();
    const a = work("first", "vp test");
    pilot.sample(snapshot, CALM_HOST_PRESSURE, "balanced", 0);
    pilot.enqueue(a);
    expect(pilot.admit(a.id, 0)).toBe(true);
    pilot.sample(
      { ...snapshot, sampledAt: 5000, availableMemoryBytes: 4 * 2 ** 30 },
      CALM_HOST_PRESSURE,
      "balanced",
      5000,
    );
    pilot.release(a.id);
    const light = work("light"),
      b = work("next", "vp test");
    pilot.enqueue(light);
    pilot.enqueue(b);
    expect(pilot.admit(light.id, 6000)).toBe(true);
    pilot.sample(
      { ...snapshot, sampledAt: 10000, availableMemoryBytes: 2 * 2 ** 30 },
      CALM_HOST_PRESSURE,
      "balanced",
      10000,
    );
    expect(pilot.admit(b.id, 10000)).toBe(false);
    pilot.release(light.id);
    expect(pilot.admit(b.id, 10001)).toBe(true);
  });
  it("lets old memory estimates fall back toward their default on fresh samples", () => {
    const pilot = new Autopilot();
    const a = work("a", "vp test");
    pilot.sample(snapshot, CALM_HOST_PRESSURE, "balanced", 0);
    pilot.enqueue(a);
    expect(pilot.admit(a.id, 0)).toBe(true);
    const small = { ...snapshot, availableMemoryBytes: 2.5 * 2 ** 30 };
    pilot.sample({ ...small, sampledAt: 5000 }, CALM_HOST_PRESSURE, "balanced", 5000);
    pilot.release(a.id);
    const light = work("light"),
      b = work("b", "vp test");
    pilot.enqueue(light);
    pilot.enqueue(b);
    expect(pilot.admit(light.id, 5000)).toBe(true);
    expect(pilot.admit(b.id, 5000)).toBe(false);
    for (let now = 10000; now <= 180000; now += 5000) {
      pilot.sample({ ...small, sampledAt: now }, CALM_HOST_PRESSURE, "balanced", now);
    }
    expect(pilot.admit(b.id, 180000)).toBe(true);
  });
  it.each([2, 8])(
    "drains peers for memory-starved work while allowing active dependencies on %i CPUs",
    (cpuCount) => {
      const pilot = new Autopilot();
      pilot.sample(
        { ...snapshot, cpuCount, availableMemoryBytes: 1.5 * 2 ** 30 },
        CALM_HOST_PRESSURE,
        "balanced",
        0,
      );
      const parent = work("parent", "", true, 5000),
        build = work("build", "cargo build"),
        later = work("later", "", true, 5000);
      const first = { ...work("first"), ancestors: [parent.threadId] };
      const child = {
        ...work("child", "", true, 5000),
        ancestors: [first.threadId, parent.threadId],
      };
      for (const job of [first, build, later, child, parent]) pilot.enqueue(job);
      expect(pilot.admit(first.id, 0)).toBe(true);
      expect(pilot.admit(build.id, 0)).toBe(false);
      expect(pilot.admit(later.id, 5000)).toBe(false);
      expect(pilot.admit(child.id, 5000)).toBe(true);
      expect(pilot.admit(parent.id, 5000)).toBe(true);
      for (const job of [child, first, parent]) pilot.release(job.id);
      expect(pilot.admit(build.id, 6000)).toBe(true);
      pilot.release(build.id);
      expect(pilot.admit(later.id, 7000)).toBe(true);
    },
  );
  it("allows calm chats past a drain without letting arriving chats starve the build", () => {
    const pilot = new Autopilot();
    const low = { ...snapshot, cpuCount: 2, availableMemoryBytes: 1.8 * 2 ** 30 };
    pilot.sample(low, CALM_HOST_PRESSURE, "balanced", 0);
    const first = work("first"),
      build = work("build", "cargo build", false, 100);
    const chat = work("chat", "", false, 500);
    pilot.enqueue(first);
    expect(pilot.admit(first.id, 0)).toBe(true);
    pilot.enqueue(build);
    pilot.enqueue(chat);
    expect(pilot.admit(build.id, 500)).toBe(false);
    expect(pilot.admit(chat.id, 500)).toBe(true);
    expect(pilot.admit(build.id, 40000)).toBe(false);
    pilot.release(first.id);
    expect(pilot.admit(build.id, 40000)).toBe(true);
  });
  it("keeps later chats behind a memory drain under real pressure", () => {
    const pilot = new Autopilot();
    pilot.sample(
      { ...snapshot, availableMemoryBytes: 1.8 * 2 ** 30 },
      { ...CALM_HOST_PRESSURE, memory: "elevated" },
      "balanced",
      0,
    );
    const first = work("first"),
      build = work("build", "cargo build"),
      chat = work("chat", "", false, 500);
    for (const job of [first, build, chat]) pilot.enqueue(job);
    expect(pilot.admit(first.id, 0)).toBe(true);
    expect(pilot.admit(chat.id, 500)).toBe(false);
    pilot.release(first.id);
    expect(pilot.admit(build.id, 1000)).toBe(true);
  });
  it("paces only disk-heavy work when storage is the sole bottleneck", () => {
    const pilot = new Autopilot();
    pilot.sample(snapshot, { ...CALM_HOST_PRESSURE, disk: "severe" }, "balanced", 0);
    const a = work("a", "cargo build"),
      b = work("b", "npm ci"),
      c = work("c"),
      d = work("d", "vp test");
    for (const job of [a, b, c, d]) pilot.enqueue(job);
    expect(pilot.admit(a.id, 0)).toBe(true);
    expect(pilot.admit(b.id, 0)).toBe(false);
    expect(pilot.admit(c.id, 0)).toBe(true);
    expect(pilot.admit(d.id, 0)).toBe(true);
    expect(pilot.admit(b.id, 5000)).toBe(true);
    expect(pilot.reclaimIdle).toBe(false);
  });
  it("lets interactive work pass an ineligible build and ages background work", () => {
    const pilot = new Autopilot();
    pilot.sample(snapshot, CALM_HOST_PRESSURE, "balanced", 0);
    const a = work("a", "cargo build"),
      b = work("b", "xcodebuild"),
      c = work("c", "", true),
      d = work("d", "", false, 100);
    for (const job of [a, b, c, d]) pilot.enqueue(job);
    expect(pilot.admit(a.id, 100)).toBe(true);
    expect(pilot.admit(b.id, 100)).toBe(false);
    expect(pilot.admit(c.id, 100)).toBe(false);
    expect(pilot.admit(d.id, 100)).toBe(true);
    pilot.enqueue(work("late", "", false, 31000));
    expect(pilot.admit(c.id, 31000)).toBe(true);
    pilot.release(a.id);
    expect(pilot.admit(b.id, 31000)).toBe(true);
  });
  it("reserves more for a previously costly class, and when off reports pressure without acting on it", () => {
    const pilot = new Autopilot();
    const a = work("a", "vp test"),
      b = work("b", "vp test");
    pilot.sample(snapshot, CALM_HOST_PRESSURE, "conservative", 0);
    pilot.enqueue(a);
    expect(pilot.admit(a.id, 0)).toBe(true);
    pilot.sample(
      { ...snapshot, sampledAt: 5000 },
      {
        ...CALM_HOST_PRESSURE,
        heaviestAgents: [{ threadId: a.threadId, agent: "test", cpuCores: 3, memoryBytes: 0 }],
      },
      "conservative",
      5000,
    );
    pilot.enqueue(b);
    expect(pilot.admit(b.id, 5000)).toBe(false);
    pilot.sample(snapshot, { ...CALM_HOST_PRESSURE, cpu: "severe" }, "off", 5001);
    expect(pilot.admit(b.id, 5001)).toBe(true);
    expect(pilot.reclaimIdle).toBe(false);
    expect(pilot.snapshot).toMatchObject({ critical: true, constrained: true, capacity: 4 });
  });
});
