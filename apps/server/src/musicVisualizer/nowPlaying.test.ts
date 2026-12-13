import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { afterEach, describe, expect } from "vite-plus/test";

import {
  deriveTrackGroove,
  idleNowPlayingSnapshot,
  parseAppleScriptTrackLine,
  parseArtworkHue,
  parseMockEnvSnapshot,
  readMusicNowPlaying,
  resetNowPlayingCacheForTests,
} from "./nowPlaying.ts";

describe("musicVisualizer nowPlaying", () => {
  afterEach(() => {
    resetNowPlayingCacheForTests();
  });

  it("keeps red artwork distinct from unavailable or invalid colors", () => {
    expect(["0\n", "255", "", "  ", "-1", "360", "NaN"].map(parseArtworkHue)).toEqual([
      0,
      255,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("derives deterministic groove parameters in valid musical bounds", () => {
    const a = deriveTrackGroove("Voyager", "Daft Punk");
    const b = deriveTrackGroove("Voyager", "Daft Punk");
    expect(a).toEqual(b);
    expect(a.tempoBpm).toBeGreaterThanOrEqual(94);
    expect(a.tempoBpm).toBeLessThanOrEqual(136);
    expect(a.energy).toBeGreaterThanOrEqual(0.74);
    expect(a.energy).toBeLessThanOrEqual(1.02);
  });

  it("parses Spotify and Apple Music AppleScript lines", () => {
    const playing = parseAppleScriptTrackLine(
      "playing\tVoyager\tDaft Punk\t227000\t45.5",
      "spotify",
      1000,
    );
    expect(playing).toEqual({
      playing: true,
      source: "spotify",
      trackName: "Voyager",
      artistName: "Daft Punk",
      durationMs: 227_000,
      positionMs: 45_500,
      ...deriveTrackGroove("Voyager", "Daft Punk"),
      sampledAtMs: 1000,
    });

    const paused = parseAppleScriptTrackLine(
      "paused\tBy the Way\tRed Hot Chili Peppers\t216933\t123.2",
      "spotify",
      2000,
    );
    expect(paused?.playing).toBe(false);
    expect(paused?.trackName).toBe("By the Way");
    expect(parseAppleScriptTrackLine("", "spotify", 2000)).toBeNull();
  });

  it.effect("reads mocked playback from T3CODE_MUSIC_VISUALIZER_MOCK", () =>
    Effect.gen(function* () {
      const snap = yield* readMusicNowPlaying();
      expect(snap.playing).toBe(true);
      expect(snap.source).toBe("mock");
      expect(snap.trackName).toBe("Genesis");
      expect(snap.artistName).toBe("Justice");
      expect(snap.tempoBpm).toBe(126);
      expect(snap.energy).toBe(0.95);
    }).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, {
        T3CODE_MUSIC_VISUALIZER_MOCK: JSON.stringify({
          playing: true,
          trackName: "Genesis",
          artistName: "Justice",
          tempoBpm: 126,
          energy: 0.95,
        }),
      }),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() => Effect.die("unused")),
      ),
    ),
  );

  it("parses and clamps T3CODE_MUSIC_VISUALIZER_MOCK env override", () => {
    const parsed = parseMockEnvSnapshot(
      JSON.stringify({
        playing: true,
        trackName: "Voyager",
        artistName: "Daft Punk",
        tempoBpm: 999,
        energy: 5,
      }),
      5000,
    );
    expect(parsed).toEqual({
      playing: true,
      source: "mock",
      trackName: "Voyager",
      artistName: "Daft Punk",
      durationMs: null,
      positionMs: null,
      tempoBpm: 200,
      energy: 1.3,
      sampledAtMs: 5000,
    });

    expect(parseMockEnvSnapshot("not-json", 5000)).toBeNull();
  });

  it("returns an idle snapshot structure by default", () => {
    expect(idleNowPlayingSnapshot(99)).toEqual({
      playing: false,
      source: "none",
      trackName: null,
      artistName: null,
      durationMs: null,
      positionMs: null,
      tempoBpm: 118,
      energy: 0.86,
      sampledAtMs: 99,
    });
  });
});
