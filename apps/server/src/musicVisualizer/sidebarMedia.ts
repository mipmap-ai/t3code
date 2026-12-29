import type { SidebarMedia } from "@t3tools/contracts/resourceTelemetry";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { windowsMediaStream } from "./windowsMedia.ts";

const macPlayback = String.raw`
ObjC.import("AppKit");
const results = [];
const id = "com.spotify.client";
if ($.NSRunningApplication.runningApplicationsWithBundleIdentifier(id).count > 0) {
  const app = Application(id);
  const state = app.playerState();
  if (state !== "stopped") {
    const t = app.currentTrack;
    const rate = state === "playing" ? 1 : 0;
    results.push([t.id(), t.name(), app.playerPosition(), rate, t.artist(), t.duration() / 1000]);
  }
}
JSON.stringify(results);
`;

export function parsePlayback(rows: unknown, sampledAt: number): SidebarMedia[] {
  if (!Array.isArray(rows)) return [];
  const items: SidebarMedia[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const [url, title, seconds, rate, artist, length] = row;
    if (
      typeof url !== "string" ||
      typeof title !== "string" ||
      !title.trim() ||
      !Number.isFinite(seconds) ||
      seconds < 0 ||
      !Number.isFinite(rate) ||
      rate < 0
    )
      continue;
    const id =
      /^(?:spotify:track:|https:\/\/open\.spotify\.com\/track\/)([a-zA-Z0-9]{22})(?:\?|$)/.exec(
        url,
      )?.[1];
    if (!id) continue;
    items.push({
      source: "spotify",
      id,
      title: title.trim().slice(0, 256).trimEnd(),
      ...(typeof artist === "string" &&
        artist.trim() && { artist: artist.trim().slice(0, 256).trimEnd() }),
      ...(Number.isFinite(length) && length > 0 && { durationMs: Math.round(length * 1000) }),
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
      const [status, url, position, length, artist, title] = line.split("\t");
      if ((status !== "Playing" && status !== "Paused") || !position) return null;
      const rate = status === "Playing" ? 1 : 0;
      return [url, title, Number(position) / 1e6, rate, artist, Number(length) / 1e6];
    }),
    sampledAt,
  );
}

const PAUSED_SONG_SHOWN_MS = 10 * 60_000;

/** One row per song. A paused song shows only when nothing plays, and not for long. */
export function visiblePlayback(
  pausedSince: ReadonlyMap<string, number>,
  items: readonly SidebarMedia[],
): readonly [ReadonlyMap<string, number>, SidebarMedia[]] {
  const playing = items.filter((item) => item.rate > 0);
  if (playing.length) return [new Map(), uniqueSongs(playing)];
  const paused = uniqueSongs(items);
  const since = new Map(
    paused.map((item) => [item.id, pausedSince.get(item.id) ?? item.sampledAt]),
  );
  return [
    since,
    paused.filter((item) => item.sampledAt - since.get(item.id)! < PAUSED_SONG_SHOWN_MS),
  ];
}

const uniqueSongs = (items: readonly SidebarMedia[]) => [
  ...new Map(items.map((item) => [item.id, item])).values(),
];

// A progressing clock needs no network update. A seek, stall, pause or rate change does.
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
        current.artist === item.artist &&
        current.durationMs === item.durationMs &&
        current.rate === item.rate &&
        Math.abs(current.positionMs - expected) < 1000
      );
    })
  );
}

const startEmptyWithChanges = <E, R>(samples: Stream.Stream<SidebarMedia[], E, R>) =>
  Stream.concat(
    Stream.succeed<SidebarMedia[]>([]),
    samples.pipe(
      Stream.mapAccum(
        (): ReadonlyMap<string, number> => new Map(),
        (pausedSince, items) => {
          const [since, visible] = visiblePlayback(pausedSince, items);
          return [since, [visible]] as const;
        },
      ),
      Stream.changesWith(samePlayback),
    ),
  );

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
          "{{status}}\t{{xesam:url}}\t{{position}}\t{{mpris:length}}\t{{xesam:artist}}\t{{title}}",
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
