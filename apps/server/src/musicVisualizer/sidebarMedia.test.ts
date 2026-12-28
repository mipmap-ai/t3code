import { describe, expect, it } from "vite-plus/test";
import { parsePlayback, parsePlayers, samePlayback } from "./sidebarMedia.ts";

describe("sidebar media", () => {
  it("keeps only playing Spotify tracks with positions", () => {
    const song = "spotify:track:1234567890123456789012";
    const video = "https://www.youtube.com/watch?v=abcde123456&list=private";
    const input = [
      `Playing\t${song}\t45500000\tVoyager`,
      `Paused\tspotify:track:2234567890123456789012\t0\tStopped`,
      `Playing\t${video}\t71000000\tLesson`,
      `Playing\thttps://other.example/watch?v=abcde123456\t0\tOther`,
    ].join("\n");
    expect(parsePlayers(input, 100)).toEqual([
      {
        source: "spotify",
        id: "1234567890123456789012",
        title: "Voyager",
        positionMs: 45500,
        rate: 1,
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
    ]) {
      expect(samePlayback([track], [{ ...later, ...change }])).toBe(false);
    }
    expect(samePlayback([track], [])).toBe(false);
  });

  it("lists a track once when two players report it", () => {
    const row = ["https://open.spotify.com/track/1234567890123456789012?si=x", "Clip", 12.3, 1.5];
    expect(
      parsePlayback(
        [null, row, row, ["spotify:track:2234567890123456789012", "Bad", null, 1]],
        100,
      ),
    ).toEqual([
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
});
