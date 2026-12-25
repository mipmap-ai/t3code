// oxlint-disable effecttsgo/node-builtin-import -- runs a fake GT CLI as a real child process
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { expect, onTestFinished } from "vite-plus/test";

import { GT_CHECK_KILL_GRACE_MS, runGtGenerateCheck } from "./i18n-gt-check.ts";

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

it.effect("kills a GT process that hangs and ignores SIGTERM", () =>
  Effect.gen(function* () {
    const { server, port } = yield* Effect.promise(listenForChild);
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
      socket.on("data", () => socket.write("still running"));
      socket.on("error", () => {});
      socket.on("close", () => process.exit());
    `);
    const childSocket = new Promise<{ socket: NodeNet.Socket; pid: number }>((resolve) => {
      server.on("connection", (socket) => {
        socket.once("data", (data) => resolve({ socket, pid: Number(data.toString()) }));
      });
    });

    const check = yield* Effect.forkChild(runGtGenerateCheck(appDir, 500));
    const { socket, pid } = yield* Effect.promise(() => childSocket);
    const nextMessage = () =>
      NodeEvents.EventEmitter.once(socket, "data").then(([data]) => String(data));

    yield* TestClock.adjust(499);
    const beforeLimit = nextMessage();
    socket.write("ping");
    expect(yield* Effect.promise(() => beforeLimit)).toBe("still running");

    const atLimit = nextMessage();
    yield* TestClock.adjust(1);
    expect(yield* Effect.promise(() => atLimit)).toBe("ignored SIGTERM");
    expect(() => process.kill(pid, 0)).not.toThrow();

    yield* TestClock.adjust(GT_CHECK_KILL_GRACE_MS);
    const result = yield* Fiber.join(check);

    expect(result).toMatchObject({ ok: false, drifted: false });
    expect(result.output).toMatch(/^scanning sources\nGT check hit its 0\.5 second limit/);
    expect(result.output).toContain("I18N_CHECK_TIMEOUT=<seconds>");
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  }),
);
