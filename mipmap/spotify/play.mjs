#!/usr/bin/env node
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";

export async function playLocal(
  fetchSpotify,
  computer,
  input,
  now = Date.now,
  settle = NodeTimersPromises.setTimeout,
  launch = () => {},
) {
  const started = now();
  const localDevices = async () =>
    (await fetchSpotify("me/player/devices")).devices.filter(
      (d) => d.id && d.type === "Computer" && d.name === computer && !d.is_restricted,
    );
  const findLocal = async () => {
    const running = await localDevices();
    // Only a tap may start Spotify. During a follow, a missing player means the user quit it.
    if (running.length || input.previousId) return running;
    launch();
    for (let tries = 0; tries < 12; tries++) {
      await settle(500);
      const found = await localDevices();
      if (found.length) return found;
    }
    return [];
  };
  const [local, tracks] = await Promise.all([
    findLocal(),
    input.id
      ? undefined
      : fetchSpotify("search", {
          query: { type: "track", q: [input.title, input.artist].join(" "), limit: 10 },
        }),
  ]);
  if (local.length !== 1) return false;
  const same = (a, b) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();
  const track = tracks?.tracks.items.find(
    (t) =>
      t &&
      same(t.name, input.title) &&
      t.artists.some((a) => same(a.name, input.artist)) &&
      (!input.durationMs || Math.abs(input.durationMs - t.duration_ms) < 3000),
  );
  const id = input.id ?? track?.id;
  if (!id || !/^[a-zA-Z0-9]{22}$/.test(id)) return false;
  const position = () => input.positionMs + (input.playing ? now() - started : 0);
  const duration = track?.duration_ms ?? input.durationMs;
  if (duration && position() >= duration) return false;
  const query = { device_id: local[0].id };
  const playingHere = (state) =>
    state?.device?.id === query.device_id && state.item?.id === id && state.is_playing;
  // Check after the lookup so a local pause or manual selection wins during a slow search.
  const current = await fetchSpotify("me/player");
  if (
    input.previousId &&
    !playingHere(current) &&
    (current?.device?.id !== query.device_id ||
      current.item?.id !== input.previousId ||
      !current.is_playing)
  )
    return false;
  if (!playingHere(current)) {
    await fetchSpotify("me/player/play", {
      method: "PUT",
      query,
      body: { uris: [`spotify:track:${id}`], position_ms: position() },
    });
    // Spotify may acknowledge play before the new item is active. Never seek the previous song.
    await settle(900);
    const startedTrack = await fetchSpotify("me/player").catch(() => undefined);
    if (!playingHere(startedTrack)) return id;
    if (Math.abs(startedTrack.progress_ms - position()) < 1000) return id;
  }
  await fetchSpotify("me/player/seek", {
    method: "PUT",
    query: { ...query, position_ms: position() },
  });
  return id;
}

if (import.meta.main) {
  const { spotifyFetch } = await import(
    NodeURL.pathToFileURL(NodePath.join(NodeOS.homedir(), "Code/spotify-mcp-server/build/utils.js"))
  );
  const computer = NodeChildProcess.execFileSync("/usr/sbin/scutil", ["--get", "ComputerName"], {
    encoding: "utf8",
  }).trim();
  const id = await playLocal(
    spotifyFetch,
    computer,
    JSON.parse(process.argv[2]),
    Date.now,
    NodeTimersPromises.setTimeout,
    // -g and -j keep Spotify hidden behind the window in use.
    () => NodeChildProcess.execFileSync("/usr/bin/open", ["-g", "-j", "-b", "com.spotify.client"]),
  );
  if (id) process.stdout.write(id);
  else process.exitCode = 1;
}
