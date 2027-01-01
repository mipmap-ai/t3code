#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const fold = (text) => text.normalize("NFC").toLowerCase();
const same = (a, b) => fold(a) === fold(b);

// A Mac reports one artist. Windows reports all of them as one name: "Tigerlily, Madism".
const isBy = (reported, artists) =>
  artists.some((artist) => same(artist.name, reported)) ||
  (artists.length > 1 && artists.every((artist) => fold(reported).includes(fold(artist.name))));

// How far Spotify's position can be from the one asked for.
const END_TOLERANCE_MS = 2000;
// How long after a song's end Spotify can still start a similar one itself.
const AUTOPLAY_DELAY_MS = 15_000;
// How long a seek takes to reach the speakers.
const SEEK_DELAY_MS = 200;

export function createPlayer({
  spotifyFetch,
  send,
  computerName,
  launch,
  renew,
  now = Date.now,
  settle = NodeTimersPromises.setTimeout,
}) {
  const tracks = new Map();
  let known;
  let started;

  const findLocal = async () => {
    const [{ devices }, name] = await Promise.all([
      spotifyFetch("me/player/devices"),
      computerName(),
    ]);
    return devices.filter(
      (d) => d.id && d.type === "Computer" && d.name === name && !d.is_restricted,
    );
  };

  const readyLocal = async (track, mayLaunch, signal) => {
    let local = await findLocal();
    // Only a tap may start Spotify. During a follow, a missing player means the user quit it.
    if (local.length || !mayLaunch) return local;
    // Without a song to play, the tap fails and must leave Spotify closed.
    await track;
    signal?.throwIfAborted();
    await launch();
    for (let tries = 0; tries < 12 && !local.length; tries++) {
      await settle(500, undefined, { signal });
      local = await findLocal();
    }
    return local;
  };

  const trackKey = (input) => JSON.stringify([input.title, input.artist, input.durationMs]);
  const recallTrack = (input) =>
    input.id ? { id: input.id, durationMs: input.durationMs } : tracks.get(trackKey(input));

  const findTrack = async (input) => {
    const earlier = recallTrack(input);
    if (earlier) return earlier;
    const result = await spotifyFetch("search", {
      query: { type: "track", q: `${input.title} ${input.artist}`, limit: 10 },
    });
    const found = result.tracks.items.find(
      (t) =>
        t &&
        same(t.name, input.title) &&
        isBy(input.artist, t.artists) &&
        (!input.durationMs || Math.abs(input.durationMs - t.duration_ms) < 3000),
    );
    if (!found) throw new Error("Spotify has no matching track.");
    const track = { id: found.id, durationMs: found.duration_ms };
    tracks.set(trackKey(input), track);
    if (tracks.size > 50) tracks.delete(tracks.keys().next().value);
    return track;
  };

  // When a song ends, Spotify stops or picks a similar one itself. A change before that, a pause
  // partway through a song, or a song that starts well after the end is the user taking over.
  const changedByUser = (state, input, deviceId) => {
    if (state && state.device?.id !== deviceId) return true;
    if (state?.is_playing && state.item?.id === input.previousId) return false;
    if (started?.id !== input.previousId) return true;
    // Spotify reports no player once it has sat idle for some minutes.
    if (!state) return !(now() >= started.endsAt - END_TOLERANCE_MS);
    // A podcast has no item here, so its time left is unknown.
    const left = state.item?.duration_ms - state.progress_ms;
    if (!state.is_playing && state.progress_ms > END_TOLERANCE_MS && !(left <= END_TOLERANCE_MS))
      return true;
    const changedAt = state.is_playing ? now() - state.progress_ms : now();
    if (state.is_playing && changedAt > started.endsAt + AUTOPLAY_DELAY_MS) return true;
    return !(changedAt >= started.endsAt - END_TOLERANCE_MS);
  };

  return {
    /** Does the lookups a tap needs and opens the connection to Spotify. Never plays or launches. */
    async prepare(input) {
      const at = now();
      const lookHere = async () => {
        const [local, state] = await Promise.all([findLocal(), spotifyFetch("me/player")]);
        // An earlier lookup can finish last.
        if (!(known?.at > at)) known = { local, state, at };
      };
      await Promise.all([lookHere(), findTrack(input)]);
    },

    async play(input, signal) {
      const askedAt = now();
      // A song paused on the other machine plays here, so it moves on once it is in position.
      let movingSince = input.playing ? askedAt : undefined;
      const position = () =>
        input.positionMs + (movingSince === undefined ? 0 : now() - movingSince);
      // Only finished lookups are reused, so one that hangs cannot hold up a tap.
      const recent =
        recallTrack(input) && known?.local.length && askedAt - known.at < 10_000
          ? known
          : undefined;
      const reused = recent || tracks.has(trackKey(input));
      const wanted = findTrack(input);
      const [local, track] = await Promise.all([
        recent?.local ?? readyLocal(wanted, !input.previousId, signal),
        wanted,
      ]);
      if (local.length !== 1) return null;
      if (track.durationMs && position() >= track.durationMs) return null;
      const query = { device_id: local[0].id };
      const playingHere = (state) =>
        state?.device?.id === query.device_id && state.item?.id === track.id && state.is_playing;
      const startedHere = () => {
        started = { id: track.id, endsAt: now() + track.durationMs - position() };
        return track.id;
      };
      const command = async (endpoint, options) => {
        await renew();
        await send(endpoint, options(), signal);
      };
      const seek = async () => {
        await command("me/player/seek", () => ({
          query: { ...query, position_ms: position() + SEEK_DELAY_MS },
        }));
        movingSince ??= now();
      };
      // Playing a song that is already on here would replace the playlist it came from.
      if (!recent || input.previousId || playingHere(recent.state)) {
        // Check after the lookup so a local pause or manual selection wins during a slow search.
        const current = await spotifyFetch("me/player");
        if (playingHere(current)) {
          await seek();
          return startedHere();
        }
        if (input.previousId && changedByUser(current, input, query.device_id)) return null;
      }
      try {
        await command("me/player/play", () => ({
          query,
          body: { uris: [`spotify:track:${track.id}`], position_ms: position() },
        }));
      } catch (error) {
        if (error.status !== 404) throw error;
        // Spotify quit or restarted since the lookup, or no longer has the song.
        known = undefined;
        tracks.clear();
        if (!reused) throw error;
        return this.play({ ...input, positionMs: position() }, signal);
      }
      // Spotify starts the song from the beginning whatever position it is given. It can also
      // confirm before the song is active, and seeking then would move the previous one.
      let seeks = 0;
      // The host gives up after 10 seconds, and launching Spotify can use most of that.
      for (let tries = 0; tries < 10 && seeks < 2 && now() - askedAt < 8000; tries++) {
        // A seek can be held up while the song loads, so its result is checked too.
        await settle(seeks ? 1000 : 250, undefined, { signal });
        const state = await spotifyFetch("me/player").catch(() => undefined);
        if (!playingHere(state)) continue;
        if (Math.abs(state.progress_ms - position()) < 500) break;
        await seek();
        seeks++;
      }
      return startedHere();
    },
  };
}

const run = NodeUtil.promisify(NodeChildProcess.execFile);

let player;
const loadPlayer = () => {
  player ??= import(
    NodeURL.pathToFileURL(NodePath.join(NodeOS.homedir(), "Code/spotify-mcp-server/build/utils.js"))
  )
    .then(({ createSpotifyApi, loadSpotifyConfig, spotifyFetch }) =>
      createPlayer({
        spotifyFetch,
        // The library cannot cancel a request, so one still waiting to connect would play later.
        send: async (endpoint, { query, body }, signal) => {
          const url = `https://api.spotify.com/v1/${endpoint}?${new URLSearchParams(query)}`;
          const response = await fetch(url, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${loadSpotifyConfig().accessToken}`,
              ...(body && { "Content-Type": "application/json" }),
            },
            body: JSON.stringify(body),
            signal,
          });
          const reply = await response.text();
          if (response.ok) return;
          throw Object.assign(new Error(`Spotify refused ${endpoint}: ${reply}`), {
            status: response.status,
          });
        },
        // Creating the client renews a sign-in that has under five minutes left.
        renew: async () => {
          if (!(loadSpotifyConfig().expiresAt > Date.now() + 60_000)) await createSpotifyApi();
        },
        computerName: async () =>
          (await run("/usr/sbin/scutil", ["--get", "ComputerName"])).stdout.trim(),
        // -g and -j keep Spotify hidden behind the window in use.
        launch: () => run("/usr/bin/open", ["-g", "-j", "-b", "com.spotify.client"]),
      }),
    )
    .catch((error) => {
      // The checkout may be in the middle of a rebuild, so the next request tries again.
      player = undefined;
      throw error;
    });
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
