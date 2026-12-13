import { describe, expect, it, vi } from "vite-plus/test";

import {
  BANDS,
  MusicAudioSim,
  cubicEaseInOut,
  renderVisualizerMode,
  sampleBand,
  samplePalette,
  tempoPeakGravity,
  tempoReleaseTauSec,
} from "./musicVisualizerEngine";
import {
  DEFAULT_NOW_PLAYING,
  MUSIC_VISUALIZER_MODES,
  type MusicVisualizerMode,
  nextMusicVisualizerMode,
} from "./musicVisualizerTypes";
import { extractVoiceBands } from "./useMusicMicStream";

function makeMockCanvasCtx() {
  const gradientStops: string[] = [];
  const makeGradient = () => ({
    addColorStop: (_offset: number, color: string) => {
      gradientStops.push(color);
    },
  });
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    scale: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    roundRect: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillRect: vi.fn(),
    clearRect: vi.fn(),
    createLinearGradient: vi.fn(makeGradient),
    createRadialGradient: vi.fn(makeGradient),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    shadowColor: "",
    shadowBlur: 0,
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
  } as unknown as CanvasRenderingContext2D;
  return { ctx, gradientStops };
}

describe("musicVisualizerEngine", () => {
  it("cycles through all 5 visual modes plus off and wraps cleanly", () => {
    const visited: MusicVisualizerMode[] = [];
    let current: MusicVisualizerMode = MUSIC_VISUALIZER_MODES[0];
    for (let i = 0; i <= MUSIC_VISUALIZER_MODES.length; i++) {
      visited.push(current);
      current = nextMusicVisualizerMode(current);
    }
    expect(visited).toEqual(["spectrum", "waves", "aura", "matrix", "mic", "off", "spectrum"]);
  });

  it("ping-pongs the curated palette without crossing neutral RGB grey", () => {
    for (const isDark of [false, true]) {
      for (let i = 0; i <= 100; i++) {
        const [r, g, b] = samplePalette(i / 100, isDark);
        const chroma = Math.max(r, g, b) - Math.min(r, g, b);
        expect(chroma).toBeGreaterThan(75);
      }
    }
  });

  it("interpolates bands smoothly via cosine interpolation", () => {
    const arr = new Float32Array(BANDS);
    arr[0] = 0.2;
    arr[BANDS - 1] = 0.8;
    expect(sampleBand(arr, 0)).toBeCloseTo(0.2, 5);
    expect(sampleBand(arr, 1)).toBeCloseTo(0.8, 5);
    expect(cubicEaseInOut(0)).toBe(0);
    expect(cubicEaseInOut(0.5)).toBe(0.5);
    expect(cubicEaseInOut(1)).toBe(1);
  });

  it("scales release decay and peak gravity with BPM tempo", () => {
    expect(tempoReleaseTauSec(150)).toBeLessThan(tempoReleaseTauSec(80));
    expect(tempoPeakGravity(150)).toBeGreaterThan(tempoPeakGravity(80));
  });

  it("produces refresh-rate independent playMix and settles cleanly when paused", () => {
    const playing = { ...DEFAULT_NOW_PLAYING, playing: true, tempoBpm: 122, energy: 0.95 };
    const sim60 = new MusicAudioSim();
    const sim120 = new MusicAudioSim();
    for (let i = 0; i < 60; i++) sim60.update(1 / 60, playing, false);
    for (let i = 0; i < 120; i++) sim120.update(1 / 120, playing, false);

    expect(Math.abs(sim60.playMix - sim120.playMix)).toBeLessThan(0.02);
    expect(sim60.beatEnergy).toBeGreaterThan(0.05);
    expect(sim60.isSettled(true, false, 1)).toBe(false);

    // Pause and let settle over 3 seconds.
    const paused = { ...playing, playing: false };
    for (let i = 0; i < 180; i++) sim60.update(1 / 60, paused, false);
    expect(sim60.isSettled(false, false, 1)).toBe(true);
  });

  it("produces a static calm composition under prefers-reduced-motion", () => {
    const sim = new MusicAudioSim();
    const playing = { ...DEFAULT_NOW_PLAYING, playing: true };
    sim.update(0.016, playing, true);
    const snapA = Array.from(sim.levels);
    sim.update(0.016, playing, true);
    const snapB = Array.from(sim.levels);
    expect(snapA).toEqual(snapB);
    expect(sim.isSettled(true, true, 1)).toBe(true);
  });

  it("integrates disk speed independently of bass and freezes it for reduced motion", () => {
    const sim = new MusicAudioSim();
    const bands = new Float32Array(BANDS).fill(0.42);
    sim.playMix = 1;
    sim.estimatedBpm = 100;
    for (let i = 0; i < 60; i++) sim.updateFromLiveFft(1 / 60, bands, 0.4, false);
    expect(sim.gasPhase).toBeCloseTo(0.375, 5);
    expect(sim.filmHeight).toBeGreaterThan(0);
    sim.estimatedBpm = 150;
    sim.updateFromLiveFft(0.04, bands, 0.4, false);
    expect(sim.gasPhase).toBeCloseTo(0.3975, 5);
    const phase = sim.gasPhase;
    sim.updateFromLiveFft(0.04, bands, 0.4, true);
    expect(sim.gasPhase).toEqual(phase);
  });

  it("eases through a midrange attack over saturated bass and settles without retriggering", () => {
    const sim = new MusicAudioSim();
    const bands = new Float32Array(BANDS).fill(1, 0, 7);
    function tick(count: number) {
      for (let i = 0; i < count; i++) sim.updateFromLiveFft(0.015, bands, 1, false);
    }
    tick(120);
    const resting = sim.lensPower;
    const previous = sim.response?.spectrum[12] ?? 0;
    bands.fill(0.9, 7, 28);
    tick(1);
    expect(sim.lensPower).toBeCloseTo(resting, 4);
    tick(7);
    expect(sim.response?.wavePulse).toBeCloseTo(1);
    expect(sim.response?.pulse).toBeLessThan(1);
    expect(sim.response?.spectrum[12]).toBeGreaterThan(previous);
    tick(4);
    expect(sim.lensPower).toBeCloseTo(resting + 1.47, 4);
    tick(9);
    expect(sim.response?.wavePulse).toBeCloseTo(0);
    expect(sim.response?.pulse).toBeGreaterThan(0.5);
    tick(45);
    expect(sim.lensPower).toBeCloseTo(resting, 4);
    sim.updateFromLiveFft(0.015, bands, 1, true);
    expect(sim.response).toBeUndefined();
  });

  it("moves the visible Event Horizon rim linearly on both legs while Spectrum stays eased", () => {
    const sim = new MusicAudioSim();
    const bands = new Float32Array(BANDS).fill(1, 0, 7);
    function step(frames: number) {
      for (let i = 0; i < frames; i++) sim.updateFromLiveFft(0.00825, bands, 1, false);
      let radius = 1;
      for (let i = 0; i < 64; i++)
        radius = 1 + sim.lensPower * (Math.exp((-radius * radius) / 6.8) - 0.012);
      return radius;
    }
    const rest = step(400);
    bands.fill(0.9, 7, 28);
    const quarter = step(6);
    expect(sim.response?.pulse).toBeCloseTo(0.15625, 5);
    const peak = step(15);
    const halfwayBack = step(19);
    expect(quarter).toBeCloseTo(rest + (peak - rest) * 0.25, 5);
    expect(halfwayBack).toBeCloseTo((rest + peak) / 2, 5);
    expect(step(19)).toBeCloseTo(rest, 5);
  });

  it.each([30, 60, 120])("anticipates a piano pulse through offbeat chatter at %i fps", (fps) => {
    const sim = new MusicAudioSim();
    const bands = new Float32Array(BANDS);
    const period = Math.round(fps * 0.6);
    const peaks: number[] = [];
    let previous = 0,
      rising = false;
    for (let frame = 0; frame < period * 13; frame++) {
      const beat = Math.floor(frame / period);
      const phase = frame % period;
      bands.fill(0);
      bands[12 + (beat % 3)] = 0.9 * Math.exp((-phase / fps) * 5);
      if (beat >= 6 && phase === Math.round(period * 0.36)) bands.fill(0.94, 17, 27);
      sim.updateFromLiveFft(1 / fps, bands, 0.2, false);
      const current = sim.response?.horizonPulse ?? 0;
      if (rising && current < previous && previous > 0.25 && frame - 1 >= 5.5 * period)
        peaks.push(frame - 1);
      rising = current > previous;
      previous = current;
    }
    expect(peaks.map((frame) => Math.round(frame / period))).toEqual([6, 7, 8, 9, 10, 11, 12]);
    for (const frame of peaks)
      expect(Math.abs(frame - Math.round(frame / period) * period) / fps).toBeLessThan(0.06);
    bands.fill(0);
    for (let i = 0; i < fps * 2; i++) {
      sim.updateFromLiveFft(1 / fps, bands, 0, false);
      if (i >= fps) expect(sim.response?.horizonPulse).toBe(0);
    }
  });

  it("relocks after a tempo change and drops the prediction for reduced motion", () => {
    const sim = new MusicAudioSim();
    const bands = new Float32Array(BANDS);
    for (const period of [36, 24]) {
      for (let i = 0; i < period * 24; i++) {
        bands.fill(i % period < 3 ? 0.85 : 0.05, 0, 7);
        sim.updateFromLiveFft(1 / 60, bands, 0.35, false);
        if (i >= period * 20 && i % period === 0)
          expect(sim.response?.horizonPulse).toBeGreaterThan(0.75);
        if (i >= period * 20 && i % period === Math.floor(period / 2))
          expect(sim.response?.horizonPulse).toBeLessThan(0.25);
      }
    }
    sim.updateFromLiveFft(1 / 60, bands, 0.35, true);
    expect(sim.response).toBeUndefined();
  });

  it("drives bands, spectral-flux beatPulse, shockwaves, and tempo estimation from live FFT frames", () => {
    const sim = new MusicAudioSim();
    const quiet = new Float32Array(BANDS);
    const kick = new Float32Array(BANDS);
    for (let i = 0; i < 6; i++) kick[i] = 0.92;
    for (let i = 10; i < 18; i++) kick[i] = 0.65;

    // Simulate 150 BPM kick pulses (every 0.4s) over ~2 seconds, ending on a kick hit.
    for (let step = 0; step <= 122; step++) {
      const isKick = step % 24 < 3;
      sim.updateFromLiveFft(1 / 60, isKick ? kick : quiet, isKick ? 0.72 : 0.02, false);
    }

    expect(sim.beatEnergy).toBeGreaterThan(0.4);
    expect(sim.playMix).toBeGreaterThan(0.3);
    expect(sim.estimatedBpm).toBeGreaterThan(122);
    expect(sim.shockwaves.length).toBeGreaterThan(0);
  });

  it("punches in on a bass drop, releases under sustained bass and resets on reduced motion", () => {
    const sim = new MusicAudioSim();
    const bands = new Float32Array(BANDS);
    for (let i = 0; i < 30; i++) sim.updateFromLiveFft(1 / 60, bands, 0.02, false);
    bands.fill(0.9, 0, 7);
    sim.updateFromLiveFft(1 / 60, bands, 0.5, false);
    expect(sim.drop).toBe(1);
    for (let i = 0; i < 120; i++) sim.updateFromLiveFft(1 / 60, bands, 0.5, false);
    expect(sim.drop).toBeLessThan(0.001);
    sim.applyReducedMotionStatic(true);
    expect([sim.drop, sim.shockwaves.length]).toEqual([0, 0]);
  });

  it("extracts 32 logarithmic vocal bands from Web Audio AnalyserNode FFT bytes", () => {
    const freqBytes = new Uint8Array(512);
    // Inject strong energy around 300-900 Hz (48 kHz / 1024 = 46.875 Hz per bin -> bins 6..20).
    for (let i = 6; i <= 20; i++) freqBytes[i] = 220;
    const out = new Float32Array(BANDS);
    const rms = extractVoiceBands(freqBytes, 48_000, 1024, out);

    expect(rms).toBeGreaterThan(0.2);
    expect(out[10]!).toBeGreaterThan(0.5);
    expect(out[31]!).toBe(0);
  });

  it.each([30, 60, 120])("sweeps out once per attack at %i fps and releases in silence", (fps) => {
    const sim = new MusicAudioSim();
    const bands = new Float32Array(BANDS);
    const step = () => sim.updateFromLiveFft(1 / fps, bands, bands[12] ?? 0, false);
    step();
    bands.fill(0.95, 10, 24);
    for (let i = 0; i < fps / 5; i++) step();
    const response = sim.response;
    if (!response) throw new Error("Missing live audio response");
    expect(response.voice).toBeGreaterThan(0.9);
    expect(response.barLight(0.3)).toBeGreaterThan(0.85);
    expect(response.barLight(0.7)).toBeCloseTo(response.barLight(0.3));
    expect(response.barLight(0.5)).toBeLessThan(0.01);
    for (let i = 0; i < fps / 5; i++) step();
    expect(response.barLight(0.9)).toBeGreaterThan(0.8);
    expect(response.barLight(0.7)).toBeLessThan(0.01);
    for (let i = 0; i < fps; i++) step();
    expect(response.barLight(0.9)).toBe(0);
    bands.fill(0);
    for (let i = 0; i < fps; i++) step();
    expect(response.voice).toBeLessThan(0.001);
    sim.applyReducedMotionStatic(true);
    expect(sim.response).toBeUndefined();
  });

  it.each([true, false])(
    "lights existing Waves bars without changing their geometry (dark %s)",
    (isDark) => {
      const sim = new MusicAudioSim();
      const bands = new Float32Array(BANDS);
      sim.updateFromLiveFft(1 / 60, bands, 0, false);
      bands.fill(0.9, 10, 24);
      for (let i = 0; i < 12; i++) sim.updateFromLiveFft(1 / 60, bands, 0.8, false);
      function draw() {
        const { ctx } = makeMockCanvasCtx();
        const lit: number[] = [];
        vi.mocked(ctx.fillRect).mockImplementation((_x, _y, width, height) => {
          if (typeof ctx.fillStyle === "string" && ctx.fillStyle.startsWith("rgb(")) {
            expect(width).toBe(1.15);
            lit.push(height);
          }
        });
        renderVisualizerMode("waves", { ctx, width: 640, height: 128, safeTop: 40, isDark, sim });
        return { lit, rects: vi.mocked(ctx.fillRect).mock.calls };
      }
      const active = draw();
      expect(new Set(active.lit).size).toBeGreaterThan(4);
      if (!sim.response) throw new Error("Missing live audio response");
      vi.spyOn(sim.response, "barLight").mockReturnValue(0);
      expect(draw()).toEqual({ lit: [], rects: active.rects });
    },
  );

  it("moves the four EQ designs with the audio input even at a fixed animation time", () => {
    const sim = new MusicAudioSim();
    sim.playMix = 1;
    function geometry(mode: MusicVisualizerMode, level: number) {
      sim.levels.fill(level);
      sim.peaks.fill(level);
      sim.smoothedBands.fill(level);
      const { ctx } = makeMockCanvasCtx();
      renderVisualizerMode(mode, { ctx, width: 196, height: 80, safeTop: 28, isDark: true, sim });
      return [
        vi.mocked(ctx.bezierCurveTo).mock.calls,
        vi.mocked(ctx.lineTo).mock.calls,
        vi.mocked(ctx.fillRect).mock.calls,
      ];
    }
    for (const mode of MUSIC_VISUALIZER_MODES) {
      if (mode === "off" || mode === "aura") continue;
      expect(geometry(mode, 0.85)).not.toEqual(geometry(mode, 0.1));
    }
  });

  it("renders all 6 modes cleanly in Light and Dark themes without rgba(0,0,0,0) haze stops", () => {
    const sim = new MusicAudioSim();
    const playing = { ...DEFAULT_NOW_PLAYING, playing: true, tempoBpm: 122, energy: 0.95 };
    for (let i = 0; i < 30; i++) sim.update(1 / 60, playing, false);

    for (const mode of ["spectrum", "waves", "aura", "matrix", "mic", "off"] as const) {
      for (const isDark of [false, true]) {
        const { ctx, gradientStops } = makeMockCanvasCtx();
        renderVisualizerMode(mode, {
          ctx,
          width: 640,
          height: 128,
          safeTop: 52,
          isDark,
          sim,
        });
        expect(gradientStops).not.toContain("rgba(0,0,0,0)");
      }
    }
  });
});
