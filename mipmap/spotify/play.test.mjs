import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import { createPlayer } from "./play.mjs";

const MAC = { id: "mac", type: "Computer", name: "This Mac" };
const SONG_MS = 200_000;
const track = (id, name, ...artists) => ({
  id,
  name,
  artists: artists.map((artist) => ({ name: artist })),
  duration_ms: SONG_MS,
});
const first = track("first", "First", "Ada");
const second = track("second", "Second", "Ada");
const duet = track("duet", "Duet", "Ada", "Grace");
const similar = track("similar", "Similar", "Ada");

/** Spotify on this Mac, which moves on to a similar song when one ends. */
function startSpotify() {
  let clock = 0;
  let current;
  const start = (item, positionMs = 0) => {
    current = { item, startedAt: clock - positionMs, device: MAC, is_playing: true };
  };
  const catalog = [first, second, duet, similar];
  const player = createPlayer({
    now: () => clock,
    settle: async (ms) => void (clock += ms),
    computerName: async () => MAC.name,
    launch: async () => {},
    renew: async () => {},
    spotifyFetch: async (endpoint) => {
      if (endpoint === "me/player/devices") return { devices: [MAC] };
      if (endpoint === "search") return { tracks: { items: catalog } };
      return current && { ...current, progress_ms: clock - current.startedAt };
    },
    send: async (endpoint, { query, body }) => {
      if (endpoint === "me/player/seek") return start(current.item, query.position_ms);
      const id = body.uris[0].split(":")[2];
      start(
        catalog.find((item) => item.id === id),
        body.position_ms,
      );
    },
  });
  return {
    player,
    start,
    wait: (ms) => void (clock += ms),
    pause: () => void (current.is_playing = false),
    playing: () => ({ id: current.item.id, positionMs: clock - current.startedAt }),
  };
}

const ask = (song, artist, positionMs, previousId) => ({
  title: song.name,
  artist,
  durationMs: SONG_MS,
  positionMs,
  playing: true,
  ...(previousId && { previousId }),
});

NodeTest.test("plays a song whose artists Windows reports as one name", async () => {
  const spotify = startSpotify();
  NodeAssert.equal(await spotify.player.play(ask(duet, "Ada, Grace", 60_000)), "duet");
  NodeAssert.deepEqual(spotify.playing(), { id: "duet", positionMs: 60_900 });
  await NodeAssert.rejects(spotify.player.play(ask(duet, "Ada, Edsger", 60_000)));
});

for (const [name, atEnd] of [
  ["moved on to a similar song", (spotify) => spotify.start(similar)],
  ["stopped", (spotify) => spotify.pause()],
]) {
  NodeTest.test(`follows to the next song after Spotify ${name}`, async () => {
    const spotify = startSpotify();
    await spotify.player.play(ask(first, "Ada", SONG_MS - 30_000));
    spotify.wait(29_100);
    atEnd(spotify);
    spotify.wait(3000);
    NodeAssert.equal(await spotify.player.play(ask(second, "Ada", 3000, "first")), "second");
    NodeAssert.deepEqual(spotify.playing(), { id: "second", positionMs: 3900 });
  });
}

for (const [name, takeOver] of [
  ["picked another song", (spotify) => spotify.start(similar)],
  ["paused", (spotify) => spotify.pause()],
]) {
  NodeTest.test(`leaves Spotify alone when the user ${name} mid-song`, async () => {
    const spotify = startSpotify();
    await spotify.player.play(ask(first, "Ada", 60_000));
    spotify.wait(20_000);
    takeOver(spotify);
    spotify.wait(3000);
    const before = spotify.playing();
    NodeAssert.equal(await spotify.player.play(ask(second, "Ada", 3000, "first")), null);
    NodeAssert.deepEqual(spotify.playing(), before);
  });
}
