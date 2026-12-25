// oxlint-disable effecttsgo/node-builtin-import -- runs a fake GT CLI as a real child process
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it, onTestFinished, vi } from "vite-plus/test";

import {
  GT_CHECK_KILL_GRACE_MS,
  parseGtCheckTimeoutMs,
  runGtGenerateCheck,
} from "./i18n-gt-check.ts";

function fakeGtApp(source: string) {
  const appDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-gt-check-"));
  onTestFinished(() => NodeFS.rmSync(appDir, { recursive: true, force: true }));
  const bin = NodePath.join(appDir, "node_modules/gt/bin");
  NodeFS.mkdirSync(bin, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(bin, "main.js"), source);
  return appDir;
}

async function listenForChild() {
  const sockets: Array<NodeNet.Socket> = [];
  const server = NodeNet.createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
  });
  server.listen(0, "127.0.0.1");
  await NodeEvents.EventEmitter.once(server, "listening");
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected a TCP port.");
  return { server, port: address.port };
}

it("kills a GT process that hangs and ignores SIGTERM", async () => {
  const { server, port } = await listenForChild();
  // Every process here exits when the test closes its socket, so a failed run leaves none behind.
  const holdsOutputOpen = `
    const socket = require("node:net").connect(${port}, "127.0.0.1");
    socket.on("error", () => {});
    socket.on("close", () => process.exit());
  `;
  const appDir = fakeGtApp(`
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holdsOutputOpen)}], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    const socket = require("node:net").connect(${port}, "127.0.0.1", () => {
      process.on("SIGTERM", () => socket.write("ignored SIGTERM"));
      process.stdout.write("scanning sources");
      socket.write(String(process.pid));
    });
    socket.on("error", () => {});
    socket.on("close", () => process.exit());
  `);
  const childSocket = new Promise<{ socket: NodeNet.Socket; pid: number }>((resolve) => {
    server.on("connection", (socket) => {
      socket.once("data", (data) => resolve({ socket, pid: Number(data.toString()) }));
    });
  });

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: 0 });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const check = runGtGenerateCheck(appDir, 500);
  const { socket, pid } = await childSocket;

  const ignoredSigterm = NodeEvents.EventEmitter.once(socket, "data");
  vi.advanceTimersToNextTimer();
  expect(vi.getMockedSystemTime()?.getTime()).toBe(500);
  await ignoredSigterm;
  expect(() => process.kill(pid, 0)).not.toThrow();

  vi.advanceTimersByTime(GT_CHECK_KILL_GRACE_MS);
  const result = await check;

  expect(result).toMatchObject({ ok: false, drifted: false });
  expect(result.output).toMatch(/^scanning sources\nGT check hit its 0\.5 second limit/);
  expect(result.output).toContain("I18N_CHECK_TIMEOUT=<seconds>");
  expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { exitCode: 0, ok: true, drifted: false },
  { exitCode: 1, ok: false, drifted: true },
])("reports a GT exit code of $exitCode", async ({ exitCode, ok, drifted }) => {
  const appDir = fakeGtApp(`
    process.stdout.write("catalog ");
    process.stderr.write("report");
    process.exitCode = ${exitCode};
  `);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  expect(await runGtGenerateCheck(appDir, 500)).toEqual({ ok, drifted, output: "catalog report" });
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["", "0", "0.0", "-5", "abc", "10s", "Infinity", "NaN", "9999999999"])(
  "rejects %j as a time limit",
  (value) => {
    expect(() => parseGtCheckTimeoutMs(value)).toThrow("I18N_CHECK_TIMEOUT must be a number");
  },
);

it("reads the time limit in seconds", () => {
  expect(parseGtCheckTimeoutMs(undefined)).toBe(300_000);
  expect(parseGtCheckTimeoutMs("1")).toBe(1_000);
});
