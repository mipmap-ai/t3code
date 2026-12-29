import { describe, expect, it } from "vite-plus/test";
import { parsePlayback, parsePlayers, samePlayback, visiblePlayback } from "./sidebarMedia.ts";

describe("sidebar media", () => {
  it("keeps only Spotify tracks with positions", () => {
    const song = "spotify:track:1234567890123456789012";
    const video = "https://www.youtube.com/watch?v=abcde123456&list=private";
    const input = [
      `Playing\t${song}\t45500000\t228000000\tDaft Punk\tVoyager`,
      `Paused\tspotify:track:2234567890123456789012\t9000000\t\t\tHeld`,
      `Stopped\tspotify:track:3234567890123456789012\t0\t\t\tStopped`,
      `Playing\t${video}\t71000000\t\t\tLesson`,
      `Playing\thttps://other.example/watch?v=abcde123456\t0\t\t\tOther`,
    ].join("\n");
    expect(parsePlayers(input, 100)).toEqual([
      {
        source: "spotify",
        id: "1234567890123456789012",
        title: "Voyager",
        artist: "Daft Punk",
        durationMs: 228000,
        positionMs: 45500,
        rate: 1,
        sampledAt: 100,
      },
      {
        source: "spotify",
        id: "2234567890123456789012",
        title: "Held",
        positionMs: 9000,
        rate: 0,
        sampledAt: 100,
      },
    ]);
    expect(parsePlayers("", 200)).toEqual([]);
  });
  it("publishes seeks, stalls, track changes and stops without sending every clock tick", () => {
    const track = {
      source: "spotify" as const,
      id: "1234567890123456789012",
      title: "Voyager",
      sampledAt: 1000,
      positionMs: 45500,
      rate: 1,
    };
    const later = { ...track, sampledAt: 5000, positionMs: 49500 };
    expect(samePlayback([track], [later])).toBe(true);
    for (const change of [
      { positionMs: 0 },
      { positionMs: 45500 },
      { id: "2234567890123456789012" },
      { rate: 2 },
      { rate: 0 },
      { artist: "Daft Punk" },
      { durationMs: 228000 },
    ]) {
      expect(samePlayback([track], [{ ...later, ...change }])).toBe(false);
    }
    expect(samePlayback([track], [])).toBe(false);
  });

  it("lists a track once when two players report it and skips malformed rows", () => {
    const row = ["https://open.spotify.com/track/1234567890123456789012?si=x", "Clip", 12.3, 1.5];
    const items = parsePlayback(
      [null, row, row, ["spotify:track:2234567890123456789012", "Bad", null, 1]],
      100,
    );
    expect(visiblePlayback(new Map(), items)[1]).toEqual([
      {
        source: "spotify",
        id: "1234567890123456789012",
        title: "Clip",
        positionMs: 12300,
        rate: 1.5,
        sampledAt: 100,
      },
    ]);
  });

  it("keeps a paused song for ten minutes, unless another one plays", () => {
    const minute = 60_000;
    const paused = {
      source: "spotify" as const,
      id: "1234567890123456789012",
      title: "Voyager",
      positionMs: 45500,
      rate: 0,
      sampledAt: 0,
    };
    const other = { ...paused, id: "2234567890123456789012", rate: 1 };
    const [since, shown] = visiblePlayback(new Map(), [paused]);
    expect(shown).toEqual([paused]);
    expect(visiblePlayback(since, [{ ...paused, sampledAt: 9 * minute }])[1]).toHaveLength(1);
    expect(visiblePlayback(since, [{ ...paused, sampledAt: 10 * minute }])[1]).toEqual([]);
    const [resumed, playing] = visiblePlayback(since, [paused, other]);
    expect(playing).toEqual([other]);
    expect(visiblePlayback(resumed, [{ ...paused, sampledAt: 11 * minute }])[1]).toHaveLength(1);
  });
});
