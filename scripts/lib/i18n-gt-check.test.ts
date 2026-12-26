import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Socket from "effect/socket/Socket";
import * as TestClock from "effect/testing/TestClock";

import { GT_CHECK_KILL_GRACE_MS, runGtGenerateCheck } from "./i18n-gt-check.ts";

it.effect("kills a GT process that hangs and ignores SIGTERM", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 });
    if (server.address._tag !== "InetAddressV4")
      return yield* Effect.die("Expected an IPv4 address.");
    const { port } = server.address;
    const messages = yield* Queue.unbounded<string>();
    const gt = yield* Deferred.make<Socket.Writer>();
    yield* server
      .run((socket) =>
        Effect.gen(function* () {
          const pull = yield* Socket.readerString(socket);
          const writer = yield* socket.writer;
          while (true) {
            const chunks = yield* pull;
            yield* Deferred.succeed(gt, writer);
            yield* Queue.offerAll(messages, chunks);
          }
        }).pipe(Effect.scoped),
      )
      .pipe(Effect.forkScoped);

    // Every process here exits when the test closes its socket, so a failed run leaves none behind.
    const holdsOutputOpen = `
      const socket = require("node:net").connect(${port}, "127.0.0.1");
      socket.on("error", () => {});
      socket.on("close", () => process.exit());
    `;
    const appDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-gt-check-" });
    const bin = path.join(appDir, "node_modules/gt/bin");
    yield* fs.makeDirectory(bin, { recursive: true });
    yield* fs.writeFileString(
      path.join(bin, "main.js"),
      `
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
    `,
    );

    const check = yield* Effect.forkChild(runGtGenerateCheck(appDir, 500));
    const pid = Number(yield* Queue.take(messages));

    yield* TestClock.adjust(499);
    yield* (yield* Deferred.await(gt)).write("ping");
    expect(yield* Queue.take(messages)).toBe("still running");

    yield* TestClock.adjust(1);
    expect(yield* Queue.take(messages)).toBe("ignored SIGTERM");
    expect(() => process.kill(pid, 0)).not.toThrow();

    yield* TestClock.adjust(GT_CHECK_KILL_GRACE_MS);
    const result = yield* Fiber.join(check);

    expect(result).toMatchObject({ ok: false, drifted: false });
    expect(result.output).toMatch(/^scanning sources\nGT check hit its 0\.5 second limit/);
    expect(result.output).toContain("I18N_CHECK_TIMEOUT=<seconds>");
    expect(() => process.kill(pid, 0)).toThrow("ESRCH");
  }).pipe(Effect.provide(NodeServices.layer)),
);
