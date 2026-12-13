import { it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect } from "vite-plus/test";

import {
  FFT_BAND_COUNT,
  createAudioFftStream,
  parseAudioFftLine,
  parseMockFftEnv,
} from "./audioTap.ts";

describe("musicVisualizer audioTap", () => {
  it("parses valid 32-band FFT JSON lines and rejects malformed input", () => {
    const bands = Array.from({ length: FFT_BAND_COUNT }, (_, i) => Number((i / 31).toFixed(3)));
    const parsed = parseAudioFftLine(JSON.stringify({ bands, rms: 0.42 }));
    expect(parsed).toEqual({ bands, rms: 0.42 });

    expect(parseAudioFftLine("")).toBeNull();
    expect(parseAudioFftLine('{"bands":[0.1,0.2],"rms":0.1}')).toBeNull();
    expect(parseAudioFftLine("not-json")).toBeNull();
  });

  it("parses mock FFT bands from T3CODE_MUSIC_VISUALIZER_MOCK", () => {
    const bands = Array.from({ length: FFT_BAND_COUNT }, () => 0.75);
    const parsed = parseMockFftEnv(JSON.stringify({ playing: true, fftBands: bands, fftRms: 0.6 }));
    expect(parsed).toEqual({ bands, rms: 0.6 });
    expect(parseMockFftEnv(JSON.stringify({ playing: true }))).toBeNull();
  });

  it.live(
    "streams deterministic live FFT frames when T3CODE_MUSIC_VISUALIZER_MOCK has fftBands",
    () =>
      Effect.gen(function* () {
        const stream = yield* createAudioFftStream();
        expect(stream).not.toBeNull();
        const frames = yield* Stream.runCollect(stream!.pipe(Stream.take(2)));
        expect(frames).toHaveLength(2);
        expect(frames[0]?.bands).toHaveLength(FFT_BAND_COUNT);
        expect(frames[0]?.rms).toBeGreaterThan(0.3);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "linux"),
            Layer.succeed(HostProcess.Environment, {
              T3CODE_MUSIC_VISUALIZER_MOCK: JSON.stringify({
                playing: true,
                fftBands: Array.from({ length: FFT_BAND_COUNT }, () => 0.8),
                fftRms: 0.55,
              }),
            }),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.die("unused")),
            ),
            FileSystem.layerNoop({}),
            Path.layer,
          ),
        ),
      ),
  );
});
