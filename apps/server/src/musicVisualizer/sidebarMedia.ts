import type { SidebarMedia } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";
import { windowsMediaStream } from "./windowsMedia.ts";

// Only inspect playback on YouTube pages. Never send browser URLs or inactive tabs to clients.
const macPlayback = String.raw`
ObjC.import("AppKit");
const results = [];
const running = $.NSWorkspace.sharedWorkspace.runningApplications;
for (let i = 0; i < running.count; i++) {
  const id = ObjC.unwrap(running.objectAtIndex(i).bundleIdentifier);
  try {
    if (id === "com.spotify.client") {
      const app = Application(id);
      if (app.playerState() === "playing") {
        const t = app.currentTrack;
        results.push([t.id(), t.name(), app.playerPosition(), 1]);
      }
    }
    const safari = id === "com.apple.Safari";
    if (!safari && !["com.google.Chrome","com.brave.Browser","com.microsoft.edgemac","company.thebrowser.Browser"].includes(id)) continue;
    const app = Application(id);
    for (const win of app.windows()) {
      const urls = win.tabs.url();
      for (let j = 0; j < urls.length; j++) {
        if (!/^https:\/\/(www\.|m\.|music\.)?youtube\.com\/(watch\?|shorts\/|live\/)/.test(urls[j])) continue;
        const tab = win.tabs[j];
        const js = "(() => {const v=document.querySelector('video');return v && !v.paused && !v.ended && v.readyState>=2 && !document.querySelector('.ad-showing') ? JSON.stringify([location.href,document.title.replace(/ - YouTube$/, ''),v.currentTime,v.playbackRate]) : ''})()";
        try {
          const value = safari ? app.doJavaScript(js,{in:tab}) : tab.execute({javascript:js});
          if (value) results.push(JSON.parse(value));
        } catch (_) {}
      }
    }
  } catch (_) {}
}
JSON.stringify(results);
`;

export function parsePlayback(rows: unknown, sampledAt: number): SidebarMedia[] {
  if (!Array.isArray(rows)) return [];
  const items: SidebarMedia[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const [url, title, seconds, rate] = row;
    if (
      typeof url !== "string" ||
      typeof title !== "string" ||
      !title.trim() ||
      !Number.isFinite(seconds) ||
      seconds < 0 ||
      !Number.isFinite(rate) ||
      rate <= 0
    )
      continue;
    const spotify =
      /^(?:spotify:track:|https:\/\/open\.spotify\.com\/track\/)([a-zA-Z0-9]{22})(?:\?|$)/.exec(
        url,
      )?.[1];
    const page = URL.parse(url);
    const video =
      page && /^(?:(?:www|m|music)\.)?youtube\.com$/.test(page.hostname)
        ? page.pathname === "/watch"
          ? page.searchParams.get("v")
          : /^\/(?:shorts|live)\/([^/]+)/.exec(page.pathname)?.[1]
        : null;
    const id = spotify ?? (video && /^[\w-]{11}$/.test(video) ? video : null);
    if (!id || items.some((item) => item.id === id)) continue;
    items.push({
      source: spotify ? "spotify" : "youtube",
      id,
      title: title.trim().slice(0, 256).trimEnd(),
      positionMs: Math.round(seconds * 1000),
      rate,
      sampledAt,
    });
  }
  return items;
}

export function parsePlayers(output: string, sampledAt: number) {
  return parsePlayback(
    output.split("\n").map((line) => {
      const [status, url, position, title] = line.split("\t");
      return status === "Playing" && position ? [url, title, Number(position) / 1e6, 1] : null;
    }),
    sampledAt,
  );
}

// A progressing clock needs no network update. A seek, stall or rate change does.
export function samePlayback(previous: readonly SidebarMedia[], next: readonly SidebarMedia[]) {
  return (
    previous.length === next.length &&
    previous.every((item, index) => {
      const current = next[index];
      if (!current) return false;
      const expected = item.positionMs + (current.sampledAt - item.sampledAt) * item.rate;
      return (
        current.id === item.id &&
        current.title === item.title &&
        current.rate === item.rate &&
        Math.abs(current.positionMs - expected) < 1000
      );
    })
  );
}

const startEmptyWithChanges = <E, R>(samples: Stream.Stream<SidebarMedia[], E, R>) =>
  Stream.concat(Stream.succeed<SidebarMedia[]>([]), samples.pipe(Stream.changesWith(samePlayback)));

const decodeRows = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

export function sidebarMediaStream(
  platform: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  env: NodeJS.ProcessEnv,
) {
  if (platform === "win32") {
    return windowsMediaStream(spawner, env, process.pid).pipe(startEmptyWithChanges);
  }
  const mac = platform === "darwin";
  if (!mac && platform !== "linux") return Stream.succeed([]);
  const command = mac
    ? ChildProcess.make("/usr/bin/osascript", ["-l", "JavaScript", "-e", macPlayback], {
        stderr: "ignore",
        stdin: "ignore",
      })
    : ChildProcess.make(
        "playerctl",
        [
          "--all-players",
          "metadata",
          "--format",
          "{{status}}\t{{xesam:url}}\t{{position}}\t{{title}}",
        ],
        { stderr: "ignore", stdin: "ignore" },
      );
  const read = Effect.fn("SidebarMedia.read")(function* () {
    const output = yield* spawner.string(command);
    const now = yield* Clock.currentTimeMillis;
    if (!mac) return parsePlayers(output, now);
    return parsePlayback(yield* decodeRows(output), now);
  });
  return Stream.fromEffectSchedule(
    read().pipe(
      Effect.timeout("3 seconds"),
      Effect.orElseSucceed(() => []),
    ),
    Schedule.spaced("4 seconds"),
  ).pipe(startEmptyWithChanges);
}
