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
  let next;
  const start = (item, positionMs = 0) => {
    current = { item, startedAt: clock - positionMs, device: MAC, is_playing: true };
  };
  const progress = () => current.pausedAt ?? clock - current.startedAt;
  const catalog = [first, second, duet, similar];
  const seeks = [];
  const player = createPlayer({
    now: () => clock,
    settle: async (ms) => void (clock += ms),
    computerName: async () => MAC.name,
    launch: async () => {},
    renew: async () => {},
    spotifyFetch: async (endpoint) => {
      if (endpoint === "me/player/devices") return { devices: [MAC] };
      if (endpoint === "search") return { tracks: { items: catalog } };
      if (next && clock >= next.at) {
        start(next.item, clock - next.at);
        next = undefined;
      }
      return current && !current.forgotten && { ...current, progress_ms: progress() };
    },
    send: async (endpoint, { query, body }) => {
      if (endpoint === "me/player/seek") {
        seeks.push(query.position_ms);
        return start(current.item, query.position_ms);
      }
      // The real player confirms first, then starts the song from 0:00 whatever `position_ms` is.
      const id = body.uris[0].split(":")[2];
      next = { item: catalog.find((item) => item.id === id), at: clock + 1100 };
    },
  });
  return {
    player,
    now: () => clock,
    start,
    seeks,
    wait: (ms) => void (clock += ms),
    pause: () => void Object.assign(current, { is_playing: false, pausedAt: progress() }),
    forget: () => void (current.forgotten = true),
    playing: () => ({ id: current.item.id, positionMs: progress() }),
  };
}

/** Within half a second of where the other machine is. */
const assertInSync = (spotify, id, askedPositionMs, askedAt) => {
  const playing = spotify.playing();
  NodeAssert.equal(playing.id, id);
  const off = playing.positionMs - (askedPositionMs + spotify.now() - askedAt);
  NodeAssert.ok(Math.abs(off) < 500, `${off} ms out of sync`);
};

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
  assertInSync(spotify, "duet", 60_000, 0);
  await NodeAssert.rejects(spotify.player.play(ask(duet, "Ada, Edsger", 60_000)));
});

const stopAtEnd = (spotify) => {
  spotify.start(first);
  spotify.pause();
};

for (const [name, atEnd, wait] of [
  ["moved on to a similar song", (spotify) => spotify.start(similar), 3000],
  ["played a similar song for a while", (spotify) => spotify.start(similar), 120_000],
  ["stopped", (spotify) => spotify.pause(), 3000],
  ["stopped and sat idle", (spotify) => (stopAtEnd(spotify), spotify.forget()), 540_000],
]) {
  NodeTest.test(`follows to the next song after Spotify ${name}`, async () => {
    const spotify = startSpotify();
    await spotify.player.play(ask(first, "Ada", SONG_MS - 30_000));
    spotify.wait(30_000 - spotify.now());
    atEnd(spotify);
    spotify.wait(wait);
    const askedAt = spotify.now();
    NodeAssert.equal(await spotify.player.play(ask(second, "Ada", 3000, "first")), "second");
    assertInSync(spotify, "second", 3000, askedAt);
  });
}

NodeTest.test("moves once to the position of a song paused on the other machine", async () => {
  const spotify = startSpotify();
  await spotify.player.play({ ...ask(first, "Ada", 60_000), playing: false });
  NodeAssert.deepEqual(spotify.seeks, [60_200]);
});

for (const [name, takeOver, wait] of [
  ["picked another song mid-song", (spotify) => spotify.start(similar), 3000],
  ["paused mid-song", (spotify) => spotify.pause(), 3000],
  ["paused and the song would have ended since", (spotify) => spotify.pause(), SONG_MS],
]) {
  NodeTest.test(`leaves Spotify alone when the user ${name}`, async () => {
    const spotify = startSpotify();
    await spotify.player.play(ask(first, "Ada", 60_000));
    spotify.wait(20_000);
    takeOver(spotify);
    spotify.wait(wait);
    const before = spotify.playing();
    NodeAssert.equal(await spotify.player.play(ask(second, "Ada", 3000, "first")), null);
    NodeAssert.deepEqual(spotify.playing(), before);
  });
}

for (const [name, item] of [
  ["a song", similar],
  ["the same song again", first],
]) {
  NodeTest.test(`leaves ${name} the user starts after the followed one ended`, async () => {
    const spotify = startSpotify();
    await spotify.player.play(ask(first, "Ada", SONG_MS - 30_000));
    spotify.wait(30_000 - spotify.now());
    stopAtEnd(spotify);
    spotify.wait(60_000);
    spotify.start(item);
    spotify.wait(3000);
    NodeAssert.equal(await spotify.player.play(ask(second, "Ada", 3000, "first")), null);
    NodeAssert.equal(spotify.playing().id, item.id);
  });
}
