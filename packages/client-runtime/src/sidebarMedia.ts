import type { SidebarMedia } from "@t3tools/contracts/resourceTelemetry";
import * as Schema from "effect/Schema";

export function playbackSeconds(item: SidebarMedia, now: number) {
  const age = Math.max(0, now - item.sampledAt);
  const position = item.positionMs + age * item.rate;
  return Math.floor(Math.min(position, item.durationMs ?? position) / 1000);
}

/** Older hosts name the artist only at the end of the search text. */
export function playbackArtist({ artist, search, title }: SidebarMedia) {
  if (artist || !search?.startsWith(`${title} `)) return artist;
  return search.slice(title.length + 1);
}

export function playbackLabel(item: SidebarMedia) {
  const artist = playbackArtist(item);
  return artist ? `${item.title} - ${artist}` : item.title;
}

function clockText(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const tail = String(seconds % 60).padStart(2, "0");
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${tail}` : `${minutes}:${tail}`;
}

/** Undefined when the host does not report how long the song is. */
export function playbackTimeline(item: SidebarMedia, now: number) {
  if (!item.durationMs) return undefined;
  const elapsed = playbackSeconds(item, now);
  const length = Math.floor(item.durationMs / 1000);
  return {
    elapsed: clockText(elapsed),
    remaining: `-${clockText(length - elapsed)}`,
    percent: length ? (elapsed / length) * 100 : 0,
  };
}

const decodeTracks = Schema.decodeUnknownPromise(
  Schema.Array(Schema.Struct({ spotify_track_ids: Schema.Array(Schema.String) })),
);

/**
 * Windows hosts know a song's name but not its Spotify track, which playing it needs. ListenBrainz
 * matches the two without a login. Returns the same item when it does not know the song.
 */
export async function resolvePlayback(item: SidebarMedia): Promise<SidebarMedia> {
  const artist = playbackArtist(item);
  if (!item.search || !artist) return item;
  try {
    const query = new URLSearchParams({
      artist_name: artist,
      release_name: "",
      track_name: item.title,
    });
    // oxlint-disable-next-line effecttsgo/global-fetch -- Click handlers call this outside an Effect runtime.
    const response = await fetch(
      `https://labs.api.listenbrainz.org/spotify-id-from-metadata/json?${query}`,
      { signal: AbortSignal.timeout(4000) },
    );
    const id = (await decodeTracks(await response.json()))[0]?.spotify_track_ids[0];
    if (!id || !/^[a-zA-Z0-9]{22}$/.test(id)) return item;
    const { search: _search, ...track } = item;
    return { ...track, id };
  } catch {
    return item;
  }
}

/** Spotify serves phones a separate site: each one opens the other's search link without the song. */
export function playbackUrl(
  item: SidebarMedia,
  now: number,
  site: "desktop" | "phone" = "desktop",
) {
  if (item.search) {
    const path = site === "phone" ? "search/results" : "search";
    return `https://open.spotify.com/${path}/${encodeURIComponent(item.search)}`;
  }
  const seconds = playbackSeconds(item, now);
  const id = encodeURIComponent(item.id);
  return `https://open.spotify.com/track/${id}#${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Opens the installed Spotify app, unlike the https link, which a desktop hands to the browser. */
export function playbackAppUrl(item: SidebarMedia) {
  return item.search ? `spotify:search:${encodeURIComponent(item.search)}` : undefined;
}

export const spotifyIcon = {
  color: "#1db954",
  path: "M12 0a12 12 0 1 0 0 24 12 12 0 1 0 0-24ZM5 7q8-2.4 15 1.5a1.1 1.1 0 0 1-1.1 1.9Q12.6 7 5.6 9.1A1.1 1.1 0 0 1 5 7Zm.9 4q7-2 12.5 1.4a.95.95 0 0 1-1 1.6q-5-3-11-1.2a.95.95 0 0 1-.5-1.8Zm.7 3.7q5.7-1.6 10.3 1.2a.76.76 0 0 1-.8 1.3q-4-2.5-9.1-1a.78.78 0 0 1-.4-1.5Z",
};

import type { EnvironmentPresentation } from "./connection/presentation.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";

export const nowPlayingLabel = msg("Now playing");
export const playbackPausedLabel = msg("Paused");

/** Hosts on older versions still report YouTube videos. */
export function spotifyPlayback(media: readonly SidebarMedia[] | undefined) {
  return media?.some((item) => item.source !== "spotify")
    ? media.filter((item) => item.source === "spotify")
    : media;
}

export function playingEnvironments(
  environments: ReadonlyMap<EnvironmentId, EnvironmentPresentation>,
  playback: (id: EnvironmentId) => readonly SidebarMedia[] | undefined,
) {
  return [...environments].flatMap(([id, env]) => {
    if (env.connection.phase !== "connected") return [];
    const items = spotifyPlayback(playback(id));
    return items?.length
      ? [
          {
            id,
            label: env.entry.target.label,
            machine: env.serverConfig?.environment.platform.machine ?? "server",
            items,
          },
        ]
      : [];
  });
}
