import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export type MusicPlaybackSource = "spotify" | "apple-music" | "mock" | "none";

export interface MusicNowPlayingSnapshot {
  readonly artworkHue?: number;
  readonly playing: boolean;
  readonly source: MusicPlaybackSource;
  readonly trackName: string | null;
  readonly artistName: string | null;
  readonly durationMs: number | null;
  readonly positionMs: number | null;
  readonly tempoBpm: number;
  readonly energy: number;
  readonly sampledAtMs: number;
}

const DEFAULT_TEMPO_BPM = 118;
const DEFAULT_ENERGY = 0.86;
const CACHE_TTL_MS = 1_200;

const SPOTIFY_APPLESCRIPT = [
  'if application "Spotify" is running then',
  '  tell application "Spotify"',
  "    set s to (player state as string)",
  '    if s is "playing" or s is "paused" then',
  '      return s & "\t" & (name of current track) & "\t" & (artist of current track) & "\t" & (duration of current track) & "\t" & (player position)',
  "    end if",
  "  end tell",
  "end if",
  'return ""',
].join("\n");

const APPLE_MUSIC_APPLESCRIPT = [
  'if application "Music" is running then',
  '  tell application "Music"',
  "    set s to (player state as string)",
  '    if s is "playing" or s is "paused" then',
  '      return s & "\t" & (name of current track) & "\t" & (artist of current track) & "\t" & ((duration of current track) * 1000) & "\t" & (player position)',
  "    end if",
  "  end tell",
  "end if",
  'return ""',
].join("\n");

/** Deterministic musical tempo (94-136 BPM) and energy (0.74-1.02) derived from track identity. */
export function deriveTrackGroove(
  trackName: string | null,
  artistName: string | null,
): { tempoBpm: number; energy: number } {
  const seed = `${trackName ?? ""}|${artistName ?? ""}`.trim();
  if (!seed) {
    return { tempoBpm: DEFAULT_TEMPO_BPM, energy: DEFAULT_ENERGY };
  }
  let hash = 2_166_136_261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16_777_619);
  }
  const u1 = (hash >>> 0) / 0xffff_ffff;
  const u2 = ((Math.imul(hash, 2_654_435_761) >>> 0) % 10_000) / 10_000;
  return {
    tempoBpm: Math.round(94 + u1 * 42),
    energy: Number((0.74 + u2 * 0.28).toFixed(2)),
  };
}

export function parseAppleScriptTrackLine(
  raw: string,
  source: "spotify" | "apple-music",
  nowMs: number,
): MusicNowPlayingSnapshot | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split("\t");
  if (parts.length < 3) return null;
  const state = (parts[0] ?? "").trim().toLowerCase();
  const trackName = (parts[1] ?? "").trim() || null;
  const artistName = (parts[2] ?? "").trim() || null;
  const durationNum = Number(parts[3]);
  const positionSec = Number(parts[4]);
  const durationMs =
    Number.isFinite(durationNum) && durationNum > 0 ? Math.round(durationNum) : null;
  const positionMs =
    Number.isFinite(positionSec) && positionSec >= 0 ? Math.round(positionSec * 1000) : null;
  const groove = deriveTrackGroove(trackName, artistName);
  return {
    playing: state === "playing",
    source,
    trackName,
    artistName,
    durationMs,
    positionMs,
    tempoBpm: groove.tempoBpm,
    energy: groove.energy,
    sampledAtMs: nowMs,
  };
}

export function parseMockEnvSnapshot(
  raw: string | undefined,
  nowMs: number,
): MusicNowPlayingSnapshot | null {
  if (!raw?.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    const trackName = typeof obj.trackName === "string" ? obj.trackName : null;
    const artistName = typeof obj.artistName === "string" ? obj.artistName : null;
    const groove = deriveTrackGroove(trackName, artistName);
    const tempoBpm =
      typeof obj.tempoBpm === "number" && Number.isFinite(obj.tempoBpm)
        ? Math.max(60, Math.min(200, obj.tempoBpm))
        : groove.tempoBpm;
    const energy =
      typeof obj.energy === "number" && Number.isFinite(obj.energy)
        ? Math.max(0.2, Math.min(1.3, obj.energy))
        : groove.energy;
    return {
      playing: Boolean(obj.playing),
      source: "mock",
      trackName,
      artistName,
      durationMs:
        typeof obj.durationMs === "number" && Number.isFinite(obj.durationMs)
          ? Math.max(0, Math.round(obj.durationMs))
          : null,
      positionMs:
        typeof obj.positionMs === "number" && Number.isFinite(obj.positionMs)
          ? Math.max(0, Math.round(obj.positionMs))
          : null,
      tempoBpm,
      energy,
      sampledAtMs: nowMs,
    };
  } catch {
    return null;
  }
}

export function idleNowPlayingSnapshot(nowMs: number): MusicNowPlayingSnapshot {
  return {
    playing: false,
    source: "none",
    trackName: null,
    artistName: null,
    durationMs: null,
    positionMs: null,
    tempoBpm: DEFAULT_TEMPO_BPM,
    energy: DEFAULT_ENERGY,
    sampledAtMs: nowMs,
  };
}

const COVER_HUE = String.raw`
ObjC.import("AppKit");
function hue(image) {
  const rep = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation);
  const bins = Array(24).fill(0);
  for (let i=0; i<12; i++) {
    for (let j=0; j<12; j++) {
      const pixel = rep.colorAtXY(Math.floor((i+.5)*rep.pixelsWide/12),Math.floor((j+.5)*rep.pixelsHigh/12)).colorUsingColorSpace($.NSColorSpace.sRGBColorSpace);
      const weight = pixel.saturationComponent * pixel.brightnessComponent * pixel.alphaComponent;
      if (weight > .12) bins[Math.round(pixel.hueComponent * 24) % 24] += weight;
    }
  }
  const peak = Math.max(...bins);
  return peak > .4 ? String(bins.indexOf(peak) * 15) : "";
}
function run(args) {
  const spotify = args[0] === "spotify";
  const app = Application(spotify ? "Spotify" : "Music");
  if (!app.running()) return "";
  const track = app.currentTrack;
  if (track.name() !== args[1] || track.artist() !== args[2]) return "";
  let data;
  if (spotify) {
    const url = track.artworkUrl();
    if (!/^https:\/\/i\.scdn\.co\/image\/[a-zA-Z0-9]+$/.test(url)) return "";
    data = $.NSData.dataWithContentsOfURL($.NSURL.URLWithString(url));
  } else {
    ObjC.import("ScriptingBridge");
    const music = $.SBApplication.applicationWithBundleIdentifier("com.apple.Music");
    data = music.currentTrack.artworks.objectAtIndex(0).rawData;
  }
  if (!data || !data.length || data.length > 12582912) return "";
  return hue($.NSImage.alloc.initWithData(data));
}
`;

export function parseArtworkHue(value: string): number | undefined {
  const hue = Number(value.trim());
  return value.trim() && Number.isInteger(hue) && hue >= 0 && hue < 360 ? hue : undefined;
}

const runOsaScript = Effect.fnUntraced(function* (script: string, args?: string[]) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = yield* HostProcess.Environment;
  return yield* spawner
    .string(
      ChildProcess.make(
        "osascript",
        args ? ["-l", "JavaScript", "-e", script, "--", ...args] : ["-e", script],
        {
          env,
          stdin: "ignore",
          stderr: "ignore",
        },
      ),
    )
    .pipe(
      Effect.timeout("900 millis"),
      Effect.orElseSucceed(() => ""),
    );
});

let cachedSnapshot: MusicNowPlayingSnapshot | null = null;
let cachedAtMs = 0;

export function resetNowPlayingCacheForTests(): void {
  cachedSnapshot = null;
  cachedAtMs = 0;
}

export const readMusicNowPlaying = Effect.fnUntraced(function* () {
  const nowMs = yield* Clock.currentTimeMillis;
  const env = yield* HostProcess.Environment;
  const mocked = parseMockEnvSnapshot(env.T3CODE_MUSIC_VISUALIZER_MOCK, nowMs);
  if (mocked) {
    return mocked;
  }

  if (cachedSnapshot && nowMs - cachedAtMs < CACHE_TTL_MS) {
    return cachedSnapshot;
  }

  const platform = yield* HostProcess.Platform;
  let next = idleNowPlayingSnapshot(nowMs);
  if (platform === "darwin") {
    const spotifyOut = yield* runOsaScript(SPOTIFY_APPLESCRIPT);
    const spotifySnap = parseAppleScriptTrackLine(spotifyOut, "spotify", nowMs);
    if (spotifySnap?.playing) {
      next = spotifySnap;
    } else {
      const musicOut = yield* runOsaScript(APPLE_MUSIC_APPLESCRIPT);
      const musicSnap = parseAppleScriptTrackLine(musicOut, "apple-music", nowMs);
      if (musicSnap?.playing) {
        next = musicSnap;
      } else if (spotifySnap) {
        next = spotifySnap;
      } else if (musicSnap) {
        next = musicSnap;
      }
    }
  }

  if (next.playing && next.trackName) {
    const unchanged =
      cachedSnapshot?.source === next.source &&
      cachedSnapshot.trackName === next.trackName &&
      cachedSnapshot.artistName === next.artistName &&
      cachedSnapshot.playing;
    const artworkHue = unchanged
      ? cachedSnapshot?.artworkHue
      : parseArtworkHue(
          yield* runOsaScript(COVER_HUE, [next.source, next.trackName, next.artistName ?? ""]),
        );
    if (artworkHue !== undefined) next = { ...next, artworkHue };
  }
  cachedSnapshot = next;
  cachedAtMs = nowMs;
  return next;
});
