import { describe, expect, it } from "@effect/vitest";
import type { SidebarMedia } from "@t3tools/contracts/resourceTelemetry";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { sidebarMediaStream } from "./sidebarMedia.ts";
import { parseWindowsSessions } from "./windowsMedia.ts";

const song = {
  app: "Chrome",
  title: "La clé des champs",
  artist: "NTO",
  album: "La clé des champs",
  seconds: 400.94,
  rate: 1,
  length: 455.2,
};
const shared: SidebarMedia = {
  source: "spotify",
  id: "La clé des champs NTO",
  search: "La clé des champs NTO",
  title: "La clé des champs",
  artist: "NTO",
  durationMs: 455200,
  positionMs: 400940,
  rate: 1,
  sampledAt: 100,
};

describe("Windows media", () => {
  it("shares Spotify from its app and from browsers", () => {
    for (const app of ["Chrome", "MSEdge", "Spotify.exe", "SpotifyAB.SpotifyMusic_zpd!Spotify"]) {
      expect(parseWindowsSessions([{ ...song, app }], 100)).toEqual([shared]);
    }
    expect(parseWindowsSessions([{ ...song, app: "Spotify.exe", album: "" }], 100)).toEqual([
      shared,
    ]);
    expect(parseWindowsSessions([{ ...song, rate: 0, length: 0 }], 100)).toEqual([
      expect.not.objectContaining({ durationMs: expect.anything() }),
    ]);
  });

  it("never shares browser videos, other players or unnamed media", () => {
    for (const change of [{ album: "" }, { app: "VLC" }, { title: " " }, { artist: "" }]) {
      expect(parseWindowsSessions([{ ...song, ...change }], 100)).toEqual([]);
    }
  });

  it.effect("keeps one helper running, then clears the song and restarts it after it exits", () =>
    Effect.gen(function* () {
      let started = 0;
      const lines = [[song], [{ ...song, title: "Alter Ego" }]].map((row) => JSON.stringify(row));
      const spawner = ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          started++;
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(1),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(`${lines[0]}\r\nnot json\r\n${lines[1]}\r\n`)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });
        }),
      );
      const fiber = yield* sidebarMediaStream("win32", spawner, {}).pipe(
        Stream.take(6),
        Stream.map((items) => items.map((item) => item.title)),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 minute");
      expect([...(yield* Fiber.join(fiber))]).toEqual([
        [],
        ["La clé des champs"],
        [],
        ["Alter Ego"],
        [],
        ["La clé des champs"],
      ]);
      expect(started).toBe(2);
    }),
  );
});
