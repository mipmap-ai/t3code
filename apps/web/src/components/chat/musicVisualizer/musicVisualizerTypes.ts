export const MUSIC_VISUALIZER_MODES = [
  "spectrum",
  "waves",
  "aura",
  "matrix",
  "mic",
  "off",
] as const;

export type MusicVisualizerMode = (typeof MUSIC_VISUALIZER_MODES)[number];

export const MUSIC_VISUALIZER_MODE_LABELS: Record<MusicVisualizerMode, string> = {
  spectrum: "Spectrum · Undertow",
  waves: "Waves · Plasma",
  aura: "Aura · Event Horizon",
  matrix: "Matrix · Pulse grid",
  mic: "Mic · Vocal aurora",
  off: "Off",
};

export interface MusicNowPlaying {
  readonly artworkHue?: number;
  readonly playing: boolean;
  readonly source: "spotify" | "apple-music" | "mock" | "none";
  readonly trackName: string | null;
  readonly artistName: string | null;
  readonly durationMs: number | null;
  readonly positionMs: number | null;
  readonly tempoBpm: number;
  readonly energy: number;
  readonly sampledAtMs: number;
}

export const DEFAULT_NOW_PLAYING: MusicNowPlaying = {
  playing: false,
  source: "none",
  trackName: null,
  artistName: null,
  durationMs: null,
  positionMs: null,
  tempoBpm: 118,
  energy: 0.86,
  sampledAtMs: 0,
};

const MUSIC_VISUALIZER_STORAGE_KEY = "t3code:composer-music-visualizer-mode";

function isMusicVisualizerMode(value: unknown): value is MusicVisualizerMode {
  return typeof value === "string" && (MUSIC_VISUALIZER_MODES as readonly string[]).includes(value);
}

export function nextMusicVisualizerMode(current: MusicVisualizerMode): MusicVisualizerMode {
  const index = MUSIC_VISUALIZER_MODES.indexOf(current);
  return MUSIC_VISUALIZER_MODES[(index + 1) % MUSIC_VISUALIZER_MODES.length] ?? "spectrum";
}

export function loadMusicVisualizerMode(): MusicVisualizerMode {
  try {
    const raw = window.localStorage.getItem(MUSIC_VISUALIZER_STORAGE_KEY);
    if (isMusicVisualizerMode(raw)) return raw;
  } catch {
    // Ignore storage access errors in restricted environments.
  }
  return "spectrum";
}

export function saveMusicVisualizerMode(mode: MusicVisualizerMode): void {
  try {
    window.localStorage.setItem(MUSIC_VISUALIZER_STORAGE_KEY, mode);
  } catch {
    // Ignore storage write errors in restricted environments.
  }
}
