import type { SidebarMedia } from "@t3tools/contracts";

export function playbackSeconds(item: SidebarMedia, now: number) {
  const age = Math.max(0, now - item.sampledAt);
  return Math.floor((item.positionMs + age * item.rate) / 1000);
}
export function playbackUrl(item: SidebarMedia, now: number) {
  if (item.search) return `https://open.spotify.com/search/${encodeURIComponent(item.search)}`;
  const seconds = playbackSeconds(item, now);
  const id = encodeURIComponent(item.id);
  return item.source === "youtube"
    ? `https://www.youtube.com/watch?v=${id}&t=${seconds}s&autoplay=1`
    : `https://open.spotify.com/track/${id}#${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Opens the installed Spotify app, unlike the https link, which a desktop hands to the browser. */
export function playbackAppUrl(item: SidebarMedia) {
  return item.search ? `spotify:search:${encodeURIComponent(item.search)}` : undefined;
}

export const mediaIcons = {
  youtube: {
    color: "#ff0033",
    path: "M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.6 12 3.6 12 3.6s-7.5 0-9.4.5A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.5 9.4.5 9.4.5s7.5 0 9.4-.5a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8ZM9.6 15.6V8.4l6.3 3.6Z",
  },
  spotify: {
    color: "#1db954",
    path: "M12 0a12 12 0 1 0 0 24 12 12 0 1 0 0-24ZM5 7q8-2.4 15 1.5a1.1 1.1 0 0 1-1.1 1.9Q12.6 7 5.6 9.1A1.1 1.1 0 0 1 5 7Zm.9 4q7-2 12.5 1.4a.95.95 0 0 1-1 1.6q-5-3-11-1.2a.95.95 0 0 1-.5-1.8Zm.7 3.7q5.7-1.6 10.3 1.2a.76.76 0 0 1-.8 1.3q-4-2.5-9.1-1a.78.78 0 0 1-.4-1.5Z",
  },
};

import type { EnvironmentPresentation } from "./connection/presentation.ts";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";

export const nowPlayingLabel = msg("Now playing");

export function playingEnvironments(
  environments: ReadonlyMap<EnvironmentId, EnvironmentPresentation>,
  playback: (id: EnvironmentId) => readonly SidebarMedia[] | undefined,
) {
  return [...environments].flatMap(([id, env]) => {
    if (env.connection.phase !== "connected") return [];
    const items = playback(id);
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
