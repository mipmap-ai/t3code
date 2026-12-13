import * as NodeURL from "node:url";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const FFT_BAND_COUNT = 32;

export interface AudioFftFrame {
  readonly bands: readonly number[];
  readonly rms: number;
}

export function parseAudioFftLine(line: string): AudioFftFrame | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.bands) || obj.bands.length !== FFT_BAND_COUNT) return null;
    const bands: number[] = [];
    for (let i = 0; i < FFT_BAND_COUNT; i++) {
      const v = Number(obj.bands[i]);
      if (!Number.isFinite(v)) return null;
      bands.push(Math.max(0, Math.min(1, v)));
    }
    const rmsRaw = Number(obj.rms);
    const rms = Number.isFinite(rmsRaw) ? Math.max(0, Math.min(1, rmsRaw)) : 0;
    return { bands, rms };
  } catch {
    return null;
  }
}

export function parseMockFftEnv(raw: string | undefined): AudioFftFrame | null {
  if (!raw?.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.fftBands) && obj.fftBands.length === FFT_BAND_COUNT) {
      const bands = obj.fftBands.map((v) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
      });
      const rmsRaw = Number(obj.fftRms);
      const rms = Number.isFinite(rmsRaw) ? Math.max(0, Math.min(1, rmsRaw)) : 0.45;
      return { bands, rms };
    }
    return null;
  } catch {
    return null;
  }
}

const resolveAudioTapBinary = Effect.fnUntraced(function* () {
  const env = yield* HostProcess.Environment;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const candidates: string[] = [];
  if (env.T3CODE_AUDIO_TAP_BIN) {
    candidates.push(env.T3CODE_AUDIO_TAP_BIN);
  }
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, "audio-tap", "t3-audio-tap"));
  }
  const devRoot = NodeURL.fileURLToPath(
    new URL("../../../../native/audio-tap/build/", import.meta.url),
  );
  // oxlint-disable-next-line t3code/no-global-process-runtime -- selects the matching local native build slice in dev checkouts
  candidates.push(path.join(devRoot, process.arch, "t3-audio-tap"));
  candidates.push(path.join(devRoot, "universal", "t3-audio-tap"));

  for (const candidate of candidates) {
    const exists = yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
    if (exists) return candidate;
  }
  return null;
});

/**
 * Returns a live stream of 32-band FFT frames from the macOS CoreAudio Process Tap helper
 * (`t3-audio-tap`), or a deterministic mock stream when `T3CODE_MUSIC_VISUALIZER_MOCK` includes
 * `fftBands`. Returns `null` when unavailable (non-macOS or helper missing).
 */
export const createAudioFftStream = Effect.fnUntraced(function* () {
  const env = yield* HostProcess.Environment;
  const mockFrame = parseMockFftEnv(env.T3CODE_MUSIC_VISUALIZER_MOCK);
  if (mockFrame) {
    let tick = 0;
    return Stream.tick(Duration.millis(33)).pipe(
      Stream.map(() => {
        const pulse = 0.85 + 0.15 * Math.sin(tick++ * 0.35);
        return {
          bands: mockFrame.bands.map((b) => Math.max(0, Math.min(1, b * pulse))),
          rms: Math.max(0, Math.min(1, mockFrame.rms * pulse)),
        } satisfies AudioFftFrame;
      }),
    );
  }

  const platform = yield* HostProcess.Platform;
  if (platform !== "darwin") {
    return null;
  }

  const binary = yield* resolveAudioTapBinary();
  if (!binary) {
    return null;
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const cmd = ChildProcess.make(binary, [], {
    env,
    stdin: "ignore",
    stderr: "ignore",
  });

  // Stream.unwrap ties the spawned CoreAudio tap handle to the stream's scope so it exits cleanly on disconnect.
  return Stream.unwrap(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(cmd);
      return handle.stdout.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.map((line) => parseAudioFftLine(line)),
        Stream.filter((frame): frame is AudioFftFrame => frame !== null),
        Stream.catch(() => Stream.empty),
      );
    }),
  );
});
