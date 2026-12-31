#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const same = (a, b) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();

export function createPlayer({
  spotifyFetch,
  computerName,
  launch,
  now = Date.now,
  settle = NodeTimersPromises.setTimeout,
}) {
  const tracks = new Map();
  let lookup;

  const findDevices = () => {
    const found = Promise.all([spotifyFetch("me/player/devices"), computerName()]).then(
      ([{ devices }, name]) =>
        devices.filter((d) => d.id && d.type === "Computer" && d.name === name && !d.is_restricted),
    );
    lookup = { found, at: now() };
    return found;
  };

  const readyDevices = async (mayLaunch, signal) => {
    // Pointing at a song looked this up a moment ago. Older answers may name a Spotify that quit.
    const recent = lookup && now() - lookup.at < 10_000 ? await lookup.found.catch(() => []) : [];
    const running = recent.length ? recent : await findDevices();
    // Only a tap may start Spotify. During a follow, a missing player means the user quit it.
    if (running.length || !mayLaunch) return running;
    signal?.throwIfAborted();
    await launch();
    for (let tries = 0; tries < 12; tries++) {
      await settle(500, undefined, { signal });
      const found = await findDevices();
      if (found.length) return found;
    }
    return [];
  };

  const findTrack = (input) => {
    if (input.id) return { id: input.id, durationMs: input.durationMs };
    const key = JSON.stringify([input.title, input.artist, input.durationMs]);
    const known = tracks.get(key);
    if (known) return known;
    const found = spotifyFetch("search", {
      query: { type: "track", q: `${input.title} ${input.artist}`, limit: 10 },
    }).then((result) => {
      const track = result.tracks.items.find(
        (t) =>
          t &&
          same(t.name, input.title) &&
          t.artists.some((a) => same(a.name, input.artist)) &&
          (!input.durationMs || Math.abs(input.durationMs - t.duration_ms) < 3000),
      );
      if (!track) throw new Error("Spotify has no matching track.");
      return { id: track.id, durationMs: track.duration_ms };
    });
    tracks.set(key, found);
    found.catch(() => tracks.delete(key));
    if (tracks.size > 50) tracks.delete(tracks.keys().next().value);
    return found;
  };

  return {
    /** Does the lookups a tap needs and opens the connection to Spotify. Never plays or launches. */
    async prepare(input) {
      await Promise.all([findDevices(), findTrack(input)]);
    },

    async play(input, signal) {
      const started = now();
      const position = () => input.positionMs + (input.playing ? now() - started : 0);
      const [local, track] = await Promise.all([
        readyDevices(!input.previousId, signal),
        findTrack(input),
      ]);
      if (local.length !== 1) return null;
      if (track.durationMs && position() >= track.durationMs) return null;
      const query = { device_id: local[0].id };
      const playingHere = (state) =>
        state?.device?.id === query.device_id && state.item?.id === track.id && state.is_playing;
      const seek = () => {
        signal?.throwIfAborted();
        return spotifyFetch("me/player/seek", {
          method: "PUT",
          query: { ...query, position_ms: position() },
        });
      };
      if (input.previousId) {
        // Check after the lookup so a local pause or manual selection wins during a slow search.
        const current = await spotifyFetch("me/player");
        if (playingHere(current)) {
          await seek();
          return track.id;
        }
        if (
          current?.device?.id !== query.device_id ||
          current.item?.id !== input.previousId ||
          !current.is_playing
        )
          return null;
      }
      signal?.throwIfAborted();
      await spotifyFetch("me/player/play", {
        method: "PUT",
        query,
        body: { uris: [`spotify:track:${track.id}`], position_ms: position() },
      });
      // Spotify may acknowledge play before the new item is active. Never seek the previous song.
      await settle(900, undefined, { signal });
      const state = await spotifyFetch("me/player").catch(() => undefined);
      if (playingHere(state) && Math.abs(state.progress_ms - position()) >= 1000) await seek();
      return track.id;
    },
  };
}

const run = NodeUtil.promisify(NodeChildProcess.execFile);
let player;
const loadPlayer = () => {
  player ??= import(
    NodeURL.pathToFileURL(NodePath.join(NodeOS.homedir(), "Code/spotify-mcp-server/build/utils.js"))
  ).then(({ spotifyFetch }) =>
    createPlayer({
      spotifyFetch,
      computerName: async () =>
        (await run("/usr/sbin/scutil", ["--get", "ComputerName"])).stdout.trim(),
      // -g and -j keep Spotify hidden behind the window in use.
      launch: () => run("/usr/bin/open", ["-g", "-j", "-b", "com.spotify.client"]),
    }),
  );
  return player;
};

export const prepare = async (input) => (await loadPlayer()).prepare(input);
export const play = async (input, signal) => (await loadPlayer()).play(input, signal);

// Hosts from before the helper stayed loaded run it once per tap. No top-level await: `require`
// cannot load a module that has one.
if (import.meta.main) {
  void play(JSON.parse(process.argv[2])).then((id) => {
    if (id) process.stdout.write(id);
    else process.exitCode = 1;
  });
}
