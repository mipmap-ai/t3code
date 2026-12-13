import { renderEventHorizon } from "./eventHorizon";
import type { MusicNowPlaying, MusicVisualizerMode } from "./musicVisualizerTypes";

export type RgbTuple = readonly [number, number, number];

export const BANDS = 32;
export const CROSSFADE_SEC = 0.32;

const MIN_BPM = 70;
const MAX_BPM = 172;
const DEFAULT_BPM = 118;

// Curated 6-stop jewel palette; ping-ponged so RGB lerp never crosses neutral grey or olive.
const PALETTE_LIGHT: readonly RgbTuple[] = [
  [238, 49, 96], // rose
  [219, 39, 149], // magenta
  [124, 58, 237], // violet
  [37, 99, 235], // electric blue
  [6, 158, 196], // deep cyan
  [13, 158, 114], // jewel emerald
];

const PALETTE_DARK: readonly RgbTuple[] = [
  [251, 90, 128], // luminous rose
  [236, 72, 169], // hot magenta
  [156, 108, 252], // electric violet
  [82, 148, 255], // bright azure
  [34, 211, 238], // neon cyan
  [45, 212, 154], // vibrant mint-emerald
];

export function samplePalette(t: number, isDark: boolean): RgbTuple {
  const pal = isDark ? PALETTE_DARK : PALETTE_LIGHT;
  const wrapped = ((t % 1) + 1) % 1;
  // Ping-pong 0 -> 1 -> 0 so emerald returns via cyan/blue/violet/magenta back to rose.
  const pingPong = wrapped < 0.5 ? wrapped * 2 : (1 - wrapped) * 2;
  const pos = pingPong * (pal.length - 1);
  const i0 = Math.min(pal.length - 2, Math.floor(pos));
  const i1 = i0 + 1;
  const f = pos - i0;
  const s = f * f * (3 - 2 * f);
  const a = pal[i0] ?? pal[0]!;
  const b = pal[i1] ?? pal[pal.length - 1]!;
  return [
    Math.round(a[0] + (b[0] - a[0]) * s),
    Math.round(a[1] + (b[1] - a[1]) * s),
    Math.round(a[2] + (b[2] - a[2]) * s),
  ];
}

function rgba(rgb: RgbTuple, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${clamped.toFixed(4)})`;
}

/** Cosine interpolation across the 32-band spectrum to eliminate stair-step kinks. */
export function sampleBand(arr: Float32Array, normX: number): number {
  const x = Math.max(0, Math.min(1, normX)) * (BANDS - 1);
  const i0 = Math.floor(x);
  const i1 = Math.min(BANDS - 1, i0 + 1);
  const f = x - i0;
  const mu = (1 - Math.cos(f * Math.PI)) * 0.5;
  return (arr[i0] ?? 0) * (1 - mu) + (arr[i1] ?? 0) * mu;
}

export function cubicEaseInOut(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped < 0.5 ? 4 * clamped * clamped * clamped : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}

/** Tempo-locked release decay constant (seconds) so bars bounce cleanly in lockstep with BPM. */
export function tempoReleaseTauSec(bpm: number): number {
  const clampedBpm = Math.max(MIN_BPM, Math.min(MAX_BPM, bpm));
  const beatSec = 60 / clampedBpm;
  return Math.max(0.055, Math.min(0.22, beatSec * 0.24));
}

/** Tempo-locked peak-cap gravity so falling caps stay rhythmic at both slow and fast tempos. */
export function tempoPeakGravity(bpm: number): number {
  const clampedBpm = Math.max(MIN_BPM, Math.min(MAX_BPM, bpm));
  return Math.max(1.55, Math.min(4.2, (clampedBpm / DEFAULT_BPM) * 2.5));
}

export interface SupernovaShockwave {
  age: number;
  strength: number;
}

function easedPulse(age: number, rise: number, fall: number) {
  const t = age < rise ? age / rise : Math.max(0, 1 - (age - rise) / fall);
  return t * t * (3 - 2 * t);
}

class BandFilter {
  readonly levels = new Float32Array(BANDS);
  private readonly first = new Float32Array(BANDS);

  private readonly tau: number;
  constructor(tau: number) {
    this.tau = tau;
  }

  update(target: Float32Array, dt: number) {
    const alpha = 1 - Math.exp(-dt / this.tau);
    for (let i = 0; i < BANDS; i++) {
      const first = this.first[i] ?? 0;
      const level = this.levels[i] ?? 0;
      const next = first + alpha * ((target[i] ?? 0) - first);
      this.first[i] = next;
      this.levels[i] = level + alpha * (next - level);
    }
  }
}

// The shader maps the visible rim back to unit radius. Interpolate in screen space
// because a linear change in lens power would slow the rim near its peak.
function lensFalloff(radius: number) {
  return Math.exp((-radius * radius) / 6.8) - 0.012;
}

function horizonRadius(power: number) {
  let radius = 1;
  for (let i = 0; i < 4; i++) {
    const falloff = lensFalloff(radius);
    const slope = 1 + (power * (falloff + 0.012) * radius) / 3.4;
    radius -= (radius - 1 - power * falloff) / slope;
  }
  return radius;
}

type Accent = { time: number; strength: number };

class HorizonBeat {
  private readonly accents: Accent[] = [];
  private clock = 0;
  private start = 0;
  private interval = 0;
  private next = 0;
  private lastMatch = 0;
  private lastPeak = -1;
  private quiet = 0;
  private strength = 0;
  private peakStrength = 0;
  private release = 0.3135;

  // Fit a regular beat grid to recent attacks. Each slot gets at most one vote,
  // so a cluster of syllables cannot outweigh a sustained rhythmic pattern.
  private fit() {
    let best = 0,
      period = 0,
      peak = 0,
      amplitude = 0;
    if (this.accents.length < 4) return;
    for (const anchor of this.accents) {
      if (this.clock - anchor.time > 0.94) continue;
      for (let step = 70; step <= 171; step++) {
        const spacing = step * 0.005;
        if (this.clock - anchor.time > spacing + 0.08) continue;
        let score = 0,
          error = 0,
          count = 0,
          total = 0;
        let index = this.accents.length - 1;
        const slots = Math.min(10, 1 + Math.floor((anchor.time - this.start + 0.07) / spacing));
        for (let k = 0; k < slots; k++) {
          const target = anchor.time - k * spacing;
          while (index >= 0 && (this.accents[index]?.time ?? 0) > target + 0.08) index--;
          const match = this.accents[index];
          if (!match) break;
          const delta = match.time - target;
          if (Math.abs(delta) > 0.08) continue;
          const weight = match.strength * (1 - (delta / 0.08) ** 2);
          score += weight;
          error += delta * weight;
          total += match.strength;
          count++;
        }
        if (count < 4 || count < slots * 0.6) continue;
        // Account for the 33 ms capture cadence and the center of the FFT window.
        const predicted = anchor.time + error / score - 0.025;
        const delta = predicted - this.next;
        const aligned =
          this.interval &&
          Math.abs(spacing - this.interval) < 0.035 &&
          Math.abs(delta - Math.round(delta / this.interval) * this.interval) < 0.09;
        const quality = (score / Math.sqrt(slots)) * (aligned ? 1.22 : 1);
        if (quality > best) {
          best = quality;
          peak = predicted;
          amplitude = total / count;
          period = spacing;
        }
      }
    }
    if (!period) return;
    if (this.interval && Math.abs(period - this.interval) < 0.035) {
      const delta = peak - this.next;
      const shift = delta - Math.round(delta / this.interval) * this.interval;
      if (Math.abs(shift) < 0.09) {
        peak = this.next + shift * 0.45;
        period = this.interval * 0.65 + period * 0.35;
      }
    }
    // Finish the current reactive stroke before beginning a predicted one.
    if (!this.interval && peak < this.clock + 0.165) peak += period;
    this.interval = period;
    this.lastMatch = this.clock;
    while (peak < this.clock - 0.08 || peak - this.lastPeak < period * 0.65) peak += period;
    this.next = peak;
    this.strength = Math.min(1, 0.25 + amplitude * 0.55);
  }

  update(dt: number, attack: number, hit: number, audible: boolean) {
    this.clock += dt;
    this.quiet = audible ? 0 : this.quiet + dt;
    if (this.quiet > 0.85) {
      this.start = this.clock;
      this.accents.length = 0;
      this.interval = 0;
    }
    while (this.clock - (this.accents[0]?.time ?? this.clock) > 7) this.accents.shift();
    if (this.interval && this.clock - this.lastMatch > this.interval * 2.2) this.interval = 0;
    const wasLocked = this.interval > 0;
    if (attack > 0.33 && audible) {
      const last = this.accents.at(-1);
      const strength = Math.min(1.6, attack);
      if (!last || this.clock - last.time > 0.11) {
        const accent = { time: this.clock, strength };
        this.accents.push(accent);
        this.fit();
      } else if (strength > last.strength) {
        last.strength = strength;
        last.time = this.clock;
      }
    }
    if (wasLocked) {
      if (
        this.next - this.clock <= 0.165 &&
        this.next - this.lastPeak > 0.27 &&
        this.quiet < 0.18
      ) {
        this.lastPeak = this.next;
        this.peakStrength = this.strength;
        this.release = Math.min(0.36, this.interval * 0.54);
        this.next += this.interval;
      }
    } else if (hit > 0.24 && this.clock + 0.165 - this.lastPeak >= 0.275) {
      this.lastPeak = this.clock + 0.165;
      this.peakStrength = hit;
      this.release = 0.3135;
    }
    if (!wasLocked && this.clock + 0.165 - this.lastPeak < 0.034)
      this.peakStrength = Math.max(this.peakStrength, hit);
    const age = this.clock - this.lastPeak;
    return {
      phase: Math.max(0, age < 0 ? 1 + age / 0.165 : 1 - age / this.release),
      strength: this.peakStrength,
    };
  }
}

class MusicResponse {
  private readonly beat = new HorizonBeat();
  readonly spectrum = new Float32Array(BANDS);
  readonly waves = new BandFilter(0.027);
  private readonly undertow = new BandFilter(0.046);
  private readonly average = new Float32Array(BANDS);
  private readonly target = new Float32Array(BANDS);
  private readonly previous = new Float32Array(BANDS);
  private previousRms = 0;
  private readonly hits: { age: number; strength: number }[] = [];
  private bass = 0;
  horizonPulse = 0;
  radius = 1;
  pulse = 0;
  wavePulse = 0;
  readonly voiceBands = new Float32Array(BANDS);
  voice = 0;
  private voiceMean = 0.55;

  updateVoice(dt: number, raw: Float32Array, flux: number) {
    let energy = 0;
    const attack = 1 - Math.exp(-dt / 0.01955);
    const release = 1 - Math.exp(-dt / 0.08854);
    for (let i = 10; i < 24; i++) {
      const value = raw[i] ?? 0;
      energy += value / 14;
      const previous = this.voiceBands[i] ?? 0;
      this.voiceBands[i] = previous + (value - previous) * (value > previous ? attack : release);
    }
    this.voiceMean += (energy - this.voiceMean) * (1 - Math.exp(-dt / 0.652));
    const target = Math.min(
      1,
      Math.max(0, 0.56 * energy + (energy - this.voiceMean) * 3.1 + 0.19 * flux),
    );
    this.voice +=
      (target - this.voice) * (1 - Math.exp(-dt / (target > this.voice ? 0.037 : 0.1015)));
  }

  barLight(position: number) {
    const distance = Math.abs(2 * position - 1);
    let power = 0;
    for (const hit of this.hits) {
      const phase = hit.age / 0.51;
      const delta = distance - phase;
      const front = Math.exp(-0.5 * (delta / (delta < 0 ? 0.096 : 0.038)) ** 2);
      power = Math.max(
        power,
        front * Math.min(1, phase * 16, (1 - phase) * 5) * (0.68 + 0.32 * hit.strength),
      );
    }
    return 0.95 * power;
  }

  constructor(raw: Float32Array, rms: number, levels: Float32Array) {
    this.previous.set(raw.subarray(0, BANDS));
    this.previousRms = rms;
    this.average.set(levels);
  }

  update(dt: number, raw: Float32Array, rms: number, levels: Float32Array, audible: boolean) {
    let strongestRise = 0,
      trebleRise = 0,
      attack = 0,
      bassRise = 0,
      low = 0;
    const follow = 1 - Math.exp(-dt / 0.68);
    for (let i = 0; i < BANDS; i++) {
      const input = raw[i] ?? 0;
      const rise = Math.max(0, input - (this.previous[i] ?? 0));
      this.previous[i] = input;
      strongestRise = Math.max(strongestRise, rise);
      if (i < 7) {
        bassRise += rise / 7;
        low += input / 7;
      } else if (i < 28) attack += rise / 21;
      else trebleRise += rise / 4;
      const level = levels[i] ?? 0;
      const average = this.average[i] ?? level;
      this.average[i] = average + follow * (level - average);
      this.target[i] = Math.min(
        1,
        Math.max(0, 0.8 * level + 1.64 * (level - (this.average[i] ?? 0))),
      );
    }
    this.undertow.update(this.target, dt);
    this.waves.update(this.target, dt);
    this.bass += (low - this.bass) * (1 - Math.exp(-dt / 0.15));
    // Bass can stay saturated for a whole verse. Detect attacks before gain and release smoothing.
    const hit = Math.min(
      1,
      Math.max(
        0,
        (attack - 0.021) * 11.5 +
          Math.max(0, bassRise - 0.014) * 5.6 +
          Math.max(0, rms - this.previousRms - 0.06) * 0.71,
      ),
    );
    this.previousRms = rms;
    const last = this.hits.at(-1);
    if (hit > 0.24 && (!last || last.age >= 0.275)) this.hits.push({ age: 0, strength: hit });
    else if (last && last.age < 0.034) last.strength = Math.max(last.strength, hit);
    const restingPower = 0.16 + 0.32 * this.bass;
    const restingRadius = horizonRadius(restingPower);
    const beat = this.beat.update(
      dt,
      Math.max(strongestRise, bassRise * 3.5 + attack * 10 + trebleRise * 3),
      Math.max(hit, strongestRise > 0.45 ? strongestRise : 0),
      audible,
    );
    const peak = horizonRadius(restingPower + 1.47 * beat.strength);
    this.radius = restingRadius + (peak - restingRadius) * beat.phase;
    this.horizonPulse = beat.phase * beat.strength;
    let energy = 0,
      waveEnergy = 0;
    for (const pulse of this.hits) {
      energy += (easedPulse(pulse.age, 0.165, 0.3135) * pulse.strength) ** 4;
      waveEnergy += (easedPulse(pulse.age, 0.105, 0.195) * pulse.strength) ** 4;
      pulse.age += dt;
    }
    if ((this.hits[0]?.age ?? 0) >= 0.51) this.hits.shift();
    this.pulse = Math.min(1, energy ** 0.25);
    this.wavePulse = waveEnergy ** 0.25;
    for (let i = 0; i < BANDS; i++)
      this.spectrum[i] = Math.min(1, (this.undertow.levels[i] ?? 0) + this.pulse * 0.125);
  }
}

export class MusicAudioSim {
  readonly levels = new Float32Array(BANDS);
  readonly smoothedBands = new Float32Array(BANDS);
  readonly peaks = new Float32Array(BANDS);
  readonly peakVel = new Float32Array(BANDS);
  readonly shockwaves: SupernovaShockwave[] = [];
  drop = 0;
  private bassFloor = 0;
  private dropCooldown = 0;
  playMix = 0;
  simTime = 1.4;
  beatEnergy = 0;
  midEnergy = 0;
  highEnergy = 0;
  beatPulse = 0;
  vocalEnv = 0;
  flux = 0;
  estimatedBpm = DEFAULT_BPM;
  gasPhase = 0;
  filmHeight = 0;
  filmLag = 0;
  private filmVelocity = 0;

  response: MusicResponse | undefined;

  get lensPower() {
    if (this.response) return (this.response.radius - 1) / lensFalloff(this.response.radius);
    return 1.16 * this.beatEnergy + 0.31 * this.beatPulse;
  }

  private prevBassAvg = 0;
  private prevMidAvg = 0;
  private agcPeak = 0.65;
  private onsetClockSec = 0;
  private lastOnsetSec = -10;
  private readonly onsetIntervals: number[] = [];

  /**
   * Drives all 32 bands, real-time onset/BPM tempo estimation, gentle auto-gain, spectral-flux
   * shockwaves, and tempo-locked peak-hold physics from real-time CoreAudio or Mic FFT bands.
   */
  updateFromLiveFft(
    dtSec: number,
    liveBands: Float32Array,
    liveRms: number,
    reducedMotion: boolean,
  ): void {
    const rawMax = this.maxBand(liveBands);
    const isAudible = liveRms > 0.004 || rawMax > 0.015;
    if (reducedMotion) {
      this.applyReducedMotionStatic(isAudible);
      return;
    }

    const dt = Math.min(0.05, Math.max(0.001, dtSec));
    const targetMix = isAudible ? 1 : 0;
    const mixAlpha = 1 - Math.exp(-dt / 0.15);
    this.playMix += (targetMix - this.playMix) * mixAlpha;
    if (Math.abs(this.playMix - targetMix) < 0.002) {
      this.playMix = targetMix;
    }

    // Advance ambient phase only while real audio is audible.
    this.simTime += dt * this.playMix;
    this.gasPhase += ((dt * this.playMix * this.estimatedBpm) / 60) * 0.225;
    this.onsetClockSec += dt;

    // Gentle dynamic auto-gain so quiet verses stay lively and loud choruses keep full separation.
    if (isAudible) {
      const agcTau = rawMax > this.agcPeak ? 0.14 : 2.6;
      this.agcPeak += (Math.max(0.36, rawMax) - this.agcPeak) * (1 - Math.exp(-dt / agcTau));
    } else {
      this.agcPeak += (0.65 - this.agcPeak) * (1 - Math.exp(-dt / 2.0));
      this.estimatedBpm += (DEFAULT_BPM - this.estimatedBpm) * (1 - Math.exp(-dt / 4.0));
    }
    const agcGain = Math.min(1.55, Math.max(0.88, 0.92 / Math.max(0.36, this.agcPeak)));

    const releaseTau = tempoReleaseTauSec(this.estimatedBpm);
    const peakGravity = tempoPeakGravity(this.estimatedBpm);
    const attackAlpha = 1 - Math.exp(-dt / 0.015);
    const releaseAlpha = 1 - Math.exp(-dt / releaseTau);

    let bSum = 0;
    let mSum = 0;
    let hSum = 0;
    for (let i = 0; i < BANDS; i++) {
      const raw = Math.max(0, Math.min(1, liveBands[i] ?? 0));
      const target = Math.min(1, raw * agcGain);
      const current = this.levels[i] ?? 0;
      const a = target > current ? attackAlpha : releaseAlpha;
      const nextLevel = current + (target - current) * a;
      this.levels[i] = nextLevel < 0.0005 && target === 0 ? 0 : nextLevel;

      const currentPeak = this.peaks[i] ?? 0;
      if (this.levels[i]! >= currentPeak) {
        this.peaks[i] = this.levels[i]!;
        this.peakVel[i] = 0;
      } else {
        const nextVel = (this.peakVel[i] ?? 0) + peakGravity * dt;
        this.peakVel[i] = nextVel;
        this.peaks[i] = Math.max(this.levels[i]!, currentPeak - nextVel * dt);
      }

      if (i < 7) bSum += this.levels[i]!;
      else if (i < 20) mSum += this.levels[i]!;
      else hSum += this.levels[i]!;
    }

    for (let i = 0; i < BANDS; i++) {
      const l = this.levels[Math.max(0, i - 1)] ?? 0;
      const c = this.levels[i] ?? 0;
      const r = this.levels[Math.min(BANDS - 1, i + 1)] ?? 0;
      this.smoothedBands[i] = l * 0.22 + c * 0.56 + r * 0.22;
    }

    this.beatEnergy = bSum / 7;
    this.midEnergy = mSum / 13;
    this.highEnergy = hSum / 12;

    const bassFlux = Math.max(0, this.beatEnergy - this.prevBassAvg) * 3.8;
    const midFlux = Math.max(0, this.midEnergy - this.prevMidAvg) * 4.2;
    this.prevBassAvg = this.beatEnergy;
    this.prevMidAvg = this.midEnergy;

    this.response ??= new MusicResponse(liveBands, liveRms, this.smoothedBands);
    this.response.update(dt, liveBands, liveRms, this.smoothedBands, isAudible);
    this.recordOnsetAndTempo(bassFlux, midFlux);
    this.updateDynamicEffects(dt, bassFlux, midFlux);
    this.response.updateVoice(dt, liveBands, this.flux);
  }

  private recordOnsetAndTempo(bassFlux: number, midFlux: number): void {
    const combinedFlux = bassFlux + midFlux * 0.45;
    const sinceLast = this.onsetClockSec - this.lastOnsetSec;
    if (combinedFlux > 0.28 && sinceLast >= 0.31) {
      if (sinceLast <= 0.92) {
        this.onsetIntervals.push(sinceLast);
        if (this.onsetIntervals.length > 8) {
          this.onsetIntervals.shift();
        }
        if (this.onsetIntervals.length >= 2) {
          const sorted = [...this.onsetIntervals].sort((a, b) => a - b);
          const medianSec = sorted[Math.floor(sorted.length / 2)] ?? 0.5;
          const instantBpm = Math.max(MIN_BPM, Math.min(MAX_BPM, 60 / medianSec));
          this.estimatedBpm += (instantBpm - this.estimatedBpm) * 0.25;
        }
      }
      this.lastOnsetSec = this.onsetClockSec;
    }
  }

  private updateDynamicEffects(dt: number, bassFlux: number, midFlux: number): void {
    const targetPulse = Math.min(1, Math.max(this.beatEnergy * 0.72, bassFlux));
    const pulseTau =
      targetPulse > this.beatPulse ? 0.018 : tempoReleaseTauSec(this.estimatedBpm) * 1.4;
    this.beatPulse += (targetPulse - this.beatPulse) * (1 - Math.exp(-dt / pulseTau));
    if (this.beatPulse < 0.001 && targetPulse === 0) this.beatPulse = 0;

    this.filmVelocity += (235 * (this.lensPower - this.filmHeight) - 19 * this.filmVelocity) * dt;
    this.filmHeight += this.filmVelocity * dt;
    this.filmLag += (this.filmVelocity * 0.17 - this.filmLag) * (1 - Math.exp(-dt / 0.065));

    const nextFlux = Math.min(1, bassFlux * 0.85 + midFlux * 0.9);
    this.flux = Math.max(this.flux * Math.exp(-dt / 0.11), nextFlux);
    if (this.flux < 0.001 && nextFlux === 0) this.flux = 0;

    const vocalTarget = Math.min(1, this.midEnergy * 1.45 + this.flux * 0.42);
    const vocalTau = vocalTarget > this.vocalEnv ? 0.018 : 0.11;
    this.vocalEnv += (vocalTarget - this.vocalEnv) * (1 - Math.exp(-dt / vocalTau));
    if (this.vocalEnv < 0.001 && vocalTarget === 0) this.vocalEnv = 0;

    // Spawn expanding supernova shockwave rings on strong bass hits.
    const latestRing = this.shockwaves[this.shockwaves.length - 1];
    if (bassFlux > 0.34 && this.playMix > 0.1 && (!latestRing || latestRing.age > 0.24)) {
      this.shockwaves.push({ age: 0, strength: Math.min(1, 0.55 + bassFlux * 0.55) });
      if (this.shockwaves.length > 5) {
        this.shockwaves.shift();
      }
    }
    for (let i = this.shockwaves.length - 1; i >= 0; i--) {
      const ring = this.shockwaves[i]!;
      ring.age += dt;
      if (ring.age >= 1.05) {
        this.shockwaves.splice(i, 1);
      }
    }

    this.dropCooldown = Math.max(0, this.dropCooldown - dt);
    this.drop *= Math.exp(-dt / 0.19);
    if (
      this.dropCooldown === 0 &&
      this.playMix > 0.15 &&
      bassFlux > 0.32 &&
      this.beatEnergy > this.bassFloor + 0.22
    ) {
      this.drop = 1;
      this.dropCooldown = 120 / this.estimatedBpm;
    }
    this.bassFloor += (this.beatEnergy - this.bassFloor) * (1 - Math.exp(-dt / 0.85));
  }

  private maxBand(bands: Float32Array): number {
    let m = 0;
    for (let i = 0; i < bands.length; i++) {
      const v = bands[i] ?? 0;
      if (v > m) m = v;
    }
    return m;
  }

  applyReducedMotionStatic(isPlaying: boolean): void {
    this.response = undefined;
    this.filmHeight = this.filmLag = this.filmVelocity = 0;
    const mix = isPlaying ? 1 : 0.16;
    for (let i = 0; i < BANDS; i++) {
      const n = i / (BANDS - 1);
      const v =
        (0.34 +
          0.36 * Math.exp(-Math.pow((n - 0.18) / 0.25, 2)) +
          0.2 * Math.sin(n * Math.PI * 2.5)) *
        mix;
      const clamped = Math.max(0.05, Math.min(0.72, v));
      this.levels[i] = clamped;
      this.smoothedBands[i] = clamped;
      this.peaks[i] = clamped;
      this.peakVel[i] = 0;
    }
    this.beatEnergy = 0.45 * mix;
    this.midEnergy = 0.38 * mix;
    this.highEnergy = 0.3 * mix;
    this.beatPulse = 0.25 * mix;
    this.vocalEnv = 0.42 * mix;
    this.flux = 0.2 * mix;
    this.playMix = isPlaying ? 1 : 0;
    this.shockwaves.length = 0;
    this.drop = 0;
    this.dropCooldown = 0;
    this.bassFloor = 0;
  }

  update(dtSec: number, nowPlaying: MusicNowPlaying, reducedMotion: boolean): void {
    this.response = undefined;
    if (reducedMotion) {
      this.applyReducedMotionStatic(nowPlaying.playing);
      return;
    }

    const dt = Math.min(0.05, Math.max(0.001, dtSec));
    const targetMix = nowPlaying.playing ? 1 : 0;
    const mixAlpha = 1 - Math.exp(-dt / 0.2);
    this.playMix += (targetMix - this.playMix) * mixAlpha;
    if (Math.abs(this.playMix - targetMix) < 0.002) {
      this.playMix = targetMix;
    }

    this.simTime += dt * this.playMix;
    const t = this.simTime;

    const bpm = Math.max(MIN_BPM, Math.min(MAX_BPM, nowPlaying.tempoBpm || DEFAULT_BPM));
    this.estimatedBpm = bpm;
    const energy = Math.max(0.3, Math.min(1.25, nowPlaying.energy || 0.86));
    const bps = bpm / 60;
    const beatPhase = (t * bps) % 1;
    const kick = Math.exp(-beatPhase * 6.8);
    const snarePhase = ((t * bps + 0.5) % 2) / 2;
    const snare = snarePhase < 0.22 ? Math.exp(-snarePhase * 17) : 0;
    const hatPhase = (t * bps * 4) % 1;
    const hat = Math.exp(-hatPhase * 11.5) * (0.42 + 0.58 * Math.sin(t * 3.2 + 0.8));
    const phrase = 0.58 + 0.42 * (0.5 + 0.5 * Math.sin(t * 0.85 - 0.3));

    const releaseTau = tempoReleaseTauSec(bpm);
    const peakGravity = tempoPeakGravity(bpm);
    const attackAlpha = 1 - Math.exp(-dt / 0.024);
    const releaseAlpha = 1 - Math.exp(-dt / releaseTau);

    let bSum = 0;
    let mSum = 0;
    let hSum = 0;
    for (let i = 0; i < BANDS; i++) {
      const norm = i / (BANDS - 1);
      let target = 0;
      if (this.playMix > 0.004) {
        const bassW = Math.exp(-Math.pow(norm / 0.25, 2));
        const midW = Math.exp(-Math.pow((norm - 0.48) / 0.24, 2));
        const highW = Math.exp(-Math.pow((norm - 0.82) / 0.22, 2));
        const mel1 = Math.max(0, Math.sin(t * 2.5 + i * 0.38)) * midW;
        const mel2 = Math.max(0, Math.cos(t * 3.9 - i * 0.29)) * (midW * 0.62 + highW * 0.52);
        const detail = (Math.sin(t * 7.4 + i * 1.65) * 0.5 + 0.5) * 0.12;
        target =
          Math.min(
            1,
            Math.max(
              0.03,
              (kick * bassW * 1.15 +
                snare * midW * 0.82 +
                mel1 * 0.68 +
                mel2 * 0.48 +
                hat * highW * 0.72 +
                detail) *
                phrase *
                energy,
            ),
          ) * this.playMix;
      }

      const current = this.levels[i] ?? 0;
      const a = target > current ? attackAlpha : releaseAlpha;
      const nextLevel = current + (target - current) * a;
      this.levels[i] = nextLevel < 0.0005 && target === 0 ? 0 : nextLevel;

      const currentPeak = this.peaks[i] ?? 0;
      if (this.levels[i]! >= currentPeak) {
        this.peaks[i] = this.levels[i]!;
        this.peakVel[i] = 0;
      } else {
        const nextVel = (this.peakVel[i] ?? 0) + peakGravity * dt;
        this.peakVel[i] = nextVel;
        this.peaks[i] = Math.max(this.levels[i]!, currentPeak - nextVel * dt);
      }

      if (i < 7) bSum += this.levels[i]!;
      else if (i < 20) mSum += this.levels[i]!;
      else hSum += this.levels[i]!;
    }

    for (let i = 0; i < BANDS; i++) {
      const l = this.levels[Math.max(0, i - 1)] ?? 0;
      const c = this.levels[i] ?? 0;
      const r = this.levels[Math.min(BANDS - 1, i + 1)] ?? 0;
      this.smoothedBands[i] = l * 0.22 + c * 0.56 + r * 0.22;
    }

    this.beatEnergy = bSum / 7;
    this.midEnergy = mSum / 13;
    this.highEnergy = hSum / 12;

    const bassFlux = Math.max(0, this.beatEnergy - this.prevBassAvg) * 3.8;
    const midFlux = Math.max(0, this.midEnergy - this.prevMidAvg) * 4.2;
    this.prevBassAvg = this.beatEnergy;
    this.prevMidAvg = this.midEnergy;

    this.updateDynamicEffects(dt, bassFlux, midFlux);
  }

  isSettled(isPlaying: boolean, reducedMotion: boolean, transitionT: number): boolean {
    if (transitionT < 1) return false;
    if (reducedMotion) return true;
    return (
      !isPlaying &&
      this.playMix === 0 &&
      this.beatPulse < 0.005 &&
      this.beatEnergy < 0.002 &&
      this.midEnergy < 0.002 &&
      this.highEnergy < 0.002 &&
      this.shockwaves.length === 0
    );
  }
}

export interface VisualizerRenderContext {
  readonly ctx: CanvasRenderingContext2D;
  readonly width: number;
  readonly height: number;
  readonly safeTop: number;
  readonly isDark: boolean;
  readonly sim: MusicAudioSim;
}

const tau = Math.PI * 2;
const particles = Array.from({ length: 1750 }, (_, i) => ({
  orbit: (i * 0.61803399) % 1,
  angle: tau * ((i * 0.41421356) % 1),
  depth: (i * 0.73205081) % 1,
  size: (i * 0.23606798 + i * i * 0.037) % 1,
}));

function glow(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  rx: number,
  ry: number,
  color: string,
) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(rx, ry);
  const g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
  g.addColorStop(0, color);
  g.addColorStop(
    1,
    color.startsWith("#") ? color.slice(0, 7) + "00" : color.replace(/,[^,]+\)$/, ",0)"),
  );
  ctx.fillStyle = g;
  ctx.fillRect(-1, -1, 2, 2);
  ctx.restore();
}

function glint(c: CanvasRenderingContext2D, x: number, y: number, r: number) {
  glow(c, x, y, r * 1.8, r * 0.29, "#ffffff");
  glow(c, x, y, r * 0.23, r, "#ffffff");
  glow(c, x, y, r * 0.48, r * 0.48, "#ffffff");
}

function renderAura({ ctx: c, width: w, height: h, sim, isDark }: VisualizerRenderContext) {
  const t = sim.simTime;
  const r =
    Math.min(w * 0.13, h * 0.22225, 68) * (sim.response?.radius ?? 1 + 0.46 * sim.lensPower);
  c.translate(w * 0.57, h * 0.51);
  c.rotate(isDark ? -0.105 + 0.034 * Math.sin(t * 0.65) : -0.13 + 0.075 * Math.sin(t * 0.9));
  if (!isDark) {
    const corona = c.createRadialGradient(0, 0, r * 0.95, 0, 0, r * 1.83);
    ["#ffca31", "#ff6913", "#ffac5477", "#ffbc4200"].forEach((col, i) =>
      corona.addColorStop(i / 3, col),
    );
    c.fillStyle = corona;
    c.fillRect(-2 * r, -2 * r, 4 * r, 4 * r);
    for (let i = 0; i < 260; i++) {
      const p = particles[i];
      if (!p) continue;
      const a = p.angle + t * 0.14;
      const span = r * (1.06 + p.size ** 4 * (0.42 + sim.beatPulse * 0.6 + sim.drop));
      c.beginPath();
      c.moveTo(r * Math.cos(a), r * Math.sin(a));
      c.lineTo(span * Math.cos(a + 0.035), span * Math.sin(a + 0.035));
      c.strokeStyle = i % 3 === 0 ? "#cb381b66" : "#ef8b0b77";
      c.lineWidth = 0.25 + p.depth * 0.67;
      c.stroke();
    }
  }
  glow(c, 0, 0, w * 0.67, h, isDark ? "#36128e" : "#fff6df");
  glow(c, -r * 2, 0, w * 0.34, h * 0.45, isDark ? "#1e51db" : "#50b8ff");
  glow(c, r * 2, 0, w * 0.31, h * 0.42, isDark ? "#a0234c" : "#ffbd37");
  glow(c, 0, 0, w * 0.7, r * 0.45, isDark ? "#ec724dbb" : "#ff6410bf");
  for (const front of [false, true]) {
    for (const { orbit, angle, depth, size } of particles) {
      const u = (orbit + 1 - ((t * 0.045) % 1)) % 1;
      const radius = r + (w * 0.58 - r) * u * u;
      const phase = angle + 2.4 * (1 - u) ** 3 + t * 0.38;
      const s = Math.sin(phase);
      if (s > 0 !== front) continue;
      const x = radius * Math.cos(phase);
      const bend = Math.exp((-x * x) / (r * r * 2.3));
      const y =
        s * (radius * 0.115 + r * (front ? 0.21 : 0.94) * bend) + (depth - 0.5) * (3 + u * 15);
      c.globalAlpha = Math.sin(Math.PI * u) ** 0.35 * (1 - u * 0.68) * (0.28 + size * 0.72);
      c.fillStyle = isDark
        ? x < 0
          ? depth > 0.47
            ? "#55aaff"
            : "#a979ff"
          : depth > 0.4
            ? "#ff7942"
            : "#ff368b"
        : x < 0
          ? depth > 0.47
            ? "#003eaa"
            : "#001132"
          : depth > 0.4
            ? "#ff6400"
            : "#a20c0c";
      c.fillRect(x, y, 0.8 + size * Math.abs(s) * 8, 0.6 + size + sim.highEnergy);
    }
    c.globalAlpha = 1;
    if (front) break;
    c.globalCompositeOperation = "source-over";
    c.beginPath();
    c.arc(0, 0, r, 0, tau);
    c.fillStyle = isDark ? "#02010a" : "#010d25";
    c.fill();
    c.globalCompositeOperation = isDark ? "lighter" : "source-over";
    for (let n = 0; n < 18; n++) {
      c.beginPath();
      c.arc(0, 0, r + n * 0.72, 0, tau);
      c.strokeStyle =
        (isDark ? "rgba(255,143,90," : "rgba(255,182,49,") + 0.82 * Math.exp(-n * 0.24) + ")";
      c.lineWidth = 1.35;
      c.stroke();
    }
    if (!isDark) {
      c.strokeStyle = "#fffbea";
      c.lineWidth = 1.8;
      c.beginPath();
      c.arc(0, 0, r, 0, tau);
      c.stroke();
    }
    glow(c, -r * 0.82, -r * 0.59, r, r * 0.68, isDark ? "#75caff" : "#5adeee");
    glow(c, r, 0, r * 1.35, r, isDark ? "#ff8439" : "#ffc142");
  }
  for (let n = 0; n < 16; n++) {
    c.beginPath();
    for (let x = -w * 0.61; x < w * 0.61; x += 4) {
      c.lineTo(
        x,
        r * (0.16 + n * 0.019) * Math.exp((-x * x) / (14 * r * r)) +
          1.2 * Math.sin(x * 0.03 + t + n * 0.27),
      );
    }
    c.lineWidth = 0.8;
    c.strokeStyle =
      n % 5 === 0 ? (isDark ? "#ffcb9966" : "#fff2adbf") : isDark ? "#ff643630" : "#b469132b";
    c.stroke();
  }
  glow(c, 0, r * 0.29, w * 0.49, 3, isDark ? "#ffbc92aa" : "#ffffffed");
  glow(c, r * 1.24, r * 0.25, r * 2, 5, "#fff5d0");
  if (!isDark) {
    const a = -0.62 + 0.24 * Math.sin(t * 1.4);
    glint(c, r * Math.cos(a), r * Math.sin(a), r * (0.64 + sim.beatPulse * 0.7));
    glint(c, -r * 0.96, r * 0.29, r * 0.45);
  }
  for (const ring of sim.shockwaves) {
    c.beginPath();
    c.ellipse(0, 0, r + ring.age * w * 0.57, r + ring.age * h * 0.4, 0, 0, tau);
    c.strokeStyle = rgba(
      isDark ? [255, 174, 123] : [188, 100, 12],
      ring.strength * (1 - ring.age) ** 2 * 0.56,
    );
    c.stroke();
  }
}

function driftX(p: (typeof particles)[number], t: number, w: number, j: number) {
  const x = (p.orbit + j * 0.317) % 1,
    edge = Math.abs(2 * x - 1);
  return (
    w * x +
    (0.18 + 0.82 * edge) *
      (15 * Math.sin(0.32 * t + p.angle) + 6 * Math.sin(t * 0.54 + 5 * p.depth + j))
  );
}
function renderBands(
  mode: Exclude<MusicVisualizerMode, "aura" | "off">,
  { ctx: c, width: w, height: h, isDark: dark, sim: s }: VisualizerRenderContext,
) {
  if (w <= 0 || h <= 0) return;
  c.save();
  const time = s.simTime,
    { sin, cos, PI } = Math,
    noiseAt = (n: number) => (((Math.sin(n * 123.23 + 51) * 41243.132) % 1) + 1) % 1;
  function wash(x: number, y: number, r: number, col: string, a: number, aspect = 1) {
    c.save();
    c.translate(x, y);
    c.scale(1, aspect);
    const g = c.createRadialGradient(0, 0, 0, 0, 0, r);
    g.addColorStop(0, col);
    g.addColorStop(0.32, col + "77");
    g.addColorStop(1, col + "00");
    c.globalAlpha = Math.max(0, Math.min(1, a));
    c.fillStyle = g;
    c.fillRect(-r, -r, 2 * r, 2 * r);
    c.restore();
  }
  function drawParticle(x: number, y: number, r: number, color: string, a = 1, ratio = 1, rot = 0) {
    c.fillStyle = color;
    c.globalAlpha = a;
    c.beginPath();
    c.ellipse(x, y, r, r * ratio, rot, 0, 2 * PI);
    c.fill();
  }
  function stroke(color: string | CanvasGradient, a: number, l: number) {
    c.strokeStyle = color;
    c.lineWidth = l;
    c.globalAlpha = a;
    c.stroke();
  }
  if (mode === "waves") {
    plasma();
  } else {
    const bg = c.createLinearGradient(0, 0, 0, h);
    const colors =
      mode === "spectrum"
        ? dark
          ? ["#03061b", "#091535", "#02071b"]
          : ["#f4faff", "#e6faff", "#c5e4fc"]
        : mode === "mic"
          ? dark
            ? ["#09051d", "#080c2a", "#05031a"]
            : ["#fcf9ff", "#e7f2ff", "#fffaff"]
          : dark
            ? ["#020a13", "#031a23", "#020914"]
            : ["#f1f8fc", "#d9f1f0", "#eff5ff"];
    colors.forEach((a, i) => bg.addColorStop(i * 0.5, a));
    c.fillStyle = bg;
    c.fillRect(0, 0, w, h);
    c.globalCompositeOperation = dark ? "lighter" : "source-over";

    switch (mode) {
      case "spectrum":
        undertow();
        break;
      case "matrix":
        pulseGrid();
        break;
      case "mic":
        vocalAurora();
        break;
    }
  }
  c.restore();
  if (s.playMix < 1) {
    c.save();
    c.globalCompositeOperation = "destination-in";
    c.fillStyle = rgba([0, 0, 0], 0.16 + 0.84 * s.playMix);
    c.fillRect(0, 0, w, h);
    c.restore();
  }

  function undertow() {
    const bands = s.response?.spectrum ?? s.smoothedBands;
    const flux = s.response ? s.response.pulse * 0.69 : s.flux;
    for (let i = 0; i < 6; i++)
      wash((w * i) / 5, h * 0.79, w * 0.26, i % 2 ? "#00bfff" : "#631aff", dark ? 0.2 : 0.09, 0.64);
    for (let n = 0; n < 156; n++) {
      const p = particles[n];
      if (!p) continue;
      const x = driftX(p, time, w, 0),
        y = h * (p.depth + 0.055 * cos(time * 0.41 + n));
      drawParticle(
        x,
        y,
        0.26 + noiseAt(n) * 0.89,
        dark ? "#94efff" : "#5a6ae5",
        0.1 + 0.4 * noiseAt(25 + n),
      );
    }
    const count = Math.max(1, Math.floor(w / 1.72));
    for (let layer = 0; layer < 3; layer++) {
      const ridge: [number, number][] = [],
        q = time * 0.95 + layer * 0.94;
      const g = c.createLinearGradient(0, 0, w, 0);
      const shades = dark
        ? ["#00ffbc", "#009aff", "#8c45ff", "#ff36c8", "#7b42ff", "#008eff", "#03ffda"]
        : ["#009888", "#007add", "#5217dc", "#db0087", "#8e16ca", "#036cdc", "#00a5ac"];
      shades.forEach((v, i) => g.addColorStop(i / 6, v));
      for (let i = -20; i <= count + 20; i++) {
        const f = i / count,
          x = w * f,
          d = Math.min(1, Math.abs(2 * f - 1));
        let band = 0;
        for (let j = -2; j <= 2; j++)
          band +=
            sampleBand(bands, Math.max(0, Math.min(1, d + j * 0.027))) *
            (j === 0 ? 0.4 : Math.abs(j) === 1 ? 0.22 : 0.08);
        const phase = q - f * 10.3,
          current = sin(phase) + 0.48 * sin(f * 21 + q * 0.82);
        const height =
          h *
          (0.12 + 0.78 * band + 0.07 * sin(phase * 2.15) + 0.047 * cos(f * 39 + q * 1.7)) *
          (layer === 0 ? 0.85 : layer === 1 ? 1 : 0.67);
        const dx = height * 0.46 * current,
          dy = height * (1 - 0.09 * current * current);
        const tipX = x + dx,
          tipY = h - dy;
        ridge.push([tipX, tipY]);
        const bend = height * 0.47 * sin(f * 13.7 - q - 1.7);
        c.beginPath();
        c.moveTo(x, h + 2);
        c.bezierCurveTo(
          x + bend,
          h - height * 0.36,
          tipX - dx * 0.85 + height * 0.19 * cos(phase),
          tipY + height * 0.1,
          tipX,
          tipY,
        );
        stroke(
          g,
          (layer === 0 ? 0.14 : layer === 1 ? 0.47 : 0.29) * (0.62 + 0.38 * noiseAt(i)),
          0.85,
        );
        if (i % 3 === 0) {
          const y = tipY - noiseAt(i + layer * 33) * (0.04 + 0.13 * flux) * h;
          drawParticle(
            tipX,
            y,
            0.32 + 0.65 * noiseAt(i + 37),
            dark ? "#bffaff" : (shades[Math.min(6, Math.max(0, Math.round(f * 6)))] ?? "#00bfff"),
            0.65,
          );
        }
      }
      for (let j = 0; j < 22; j++) {
        c.beginPath();
        for (let i = 0; i < ridge.length; i++) {
          const point = ridge[i];
          if (!point) continue;
          const [x, y] = point,
            u = j / 21,
            f = i / count;
          c.lineTo(
            x + 10 * u * sin(f * 15 - q),
            y + (h - y) * u * u * (0.24 + 0.13 * sin(q + f * 23)) + u * 4 * cos(31 * f + q),
          );
        }
        stroke(g, 0.06 + 0.14 * (1 - j / 22), 1.2);
        if (j === 0) stroke(dark ? "#daffff" : g, layer === 1 ? 0.83 : 0.42, 1.05);
      }
      for (let i = 0; i < ridge.length; i += 9) {
        const point = ridge[i];
        if (!point) continue;
        const [x, y] = point;
        wash(
          x,
          y,
          21,
          shades[Math.min(6, Math.max(0, Math.round((x / w) * 6)))] ?? "#00bfff",
          dark ? 0.18 : 0.1,
          0.64,
        );
      }
    }
  }

  function plasma() {
    const bands = s.response?.waves.levels ?? s.smoothedBands;
    const pulse = s.response?.wavePulse ?? s.beatPulse;
    const response = s.response;
    const blend = response ? 0.8 * s.playMix : 0;
    const voice = response?.voice ?? 0;
    const width = 0.22 + 0.06 * blend;
    const focus = (f: number) => Math.exp(-Math.pow(Math.abs(f - 0.5) / width, 3.6));
    const center = (f: number) => h * (0.5 + 0.022 * sin(13 * f - time * 1.45));
    const gain = 0.52 + 0.48 * voice;
    const throat = (f: number, j: number, u: number) => {
      const a = (f - 0.5) / (0.52 + blend * 0.09),
        p = time * (1.44 + j * 0.19) + j * 1.78;
      const phase = (u + 1) * PI + p;
      const lobe =
        sin(13 * a + p + 0.63 * sin(phase + 7 * a)) * 0.7 +
        0.41 * sin(17 * a + p * 0.54 + phase) +
        0.19 * cos(31 * a - p + (u + 1));
      const vowel = sampleBand(bands, 0.32 + Math.abs(a) * 0.65);
      const end = Math.max(0, cos(PI * a)) ** 1.8;
      return center(f) + h * end * (0.018 + 0.19 * voice + 0.073 * vowel) * lobe;
    };

    c.globalCompositeOperation = "source-over";
    c.globalAlpha = 1;
    c.fillStyle = dark ? "#090319" : "#fff8f7";
    c.fillRect(0, 0, w, h);
    c.globalCompositeOperation = dark ? "lighter" : "source-over";
    const palette = dark
      ? ["#7620ff", "#ec1075", "#ff4614", "#ffb020"]
      : ["#4410ba", "#ba007f", "#fb2253", "#f55300"];
    const n = Math.ceil(w / 3),
      paths: [number, number, number, number][] = [];
    for (let i = 0; i <= n; i++) {
      const f = i / n,
        d = Math.abs(2 * f - 1),
        b = sampleBand(bands, d),
        env = 0.48 + 0.52 * sin(PI * f);
      const a = h * (0.048 + 0.312 * b + 0.11 * pulse * 0.88) * env;
      const spine =
        h *
        (0.51 +
          0.074 * sin(9 * f - time * 0.83) +
          0.053 * cos(16 * f + time * 0.91) +
          0.135 * pulse * sin(22 * f - 3 * time));
      paths.push([f, spine, a, focus(f) * Math.min(1, blend * (0.72 + 0.57 * voice))]);
    }
    for (const [j, col] of palette.entries()) {
      const p = time * (1.08 + j * 0.16) + j * 1.84;
      function wave(i: number, u: number) {
        const point = paths[i];
        if (!point) return h / 2;
        const [f, spine, a, weight] = point,
          phase = 12 * f - p + 0.84 * sin(8 * f + time * 0.7) + u * 0.9;
        const raw =
          spine +
          a *
            (0.82 * sin(phase) +
              0.43 * cos(21 * f + p * 0.7 + u) +
              0.64 * u * cos(phase * 0.73 + u) +
              0.1 * sin(44 * f + u * 3 - p));
        const merged = weight === 0 ? raw : raw + (throat(f, j, u) - raw) * weight;
        const offset = merged / h - 0.5;
        const magnitude = Math.abs(offset);
        if (magnitude < 0.325) return merged;
        const reach = 0.325 + 0.17 * Math.tanh((magnitude - 0.325) / 0.17);
        return h * (0.5 + Math.sign(offset) * reach);
      }
      for (let i = 0; i < n; i += 7)
        wash(w * (i / n), wave(i, 0), h * 0.52, col, dark ? 0.125 : 0.08, 0.56);
      for (let r = 0; r < 31; r++) {
        const u = (r / 30 - 0.5) * 2;
        c.beginPath();
        for (let i = 0; i <= n; i++) c.lineTo(w * (i / n), wave(i, u));
        stroke(col, (0.064 + 0.1 * (0.5 + 0.5 * sin(u * 8 + p))) * (dark ? 1 : 0.74), 1.15);
        if (r % 15 === 0)
          stroke(dark ? (["#ad7aff", "#ff739f", "#ffab56", "#fff1b6"][j] ?? col) : col, 0.86, 1.16);
      }
      for (let i = 0; i < 77; i++) {
        const pt = particles[i];
        if (!pt) continue;
        const x = driftX(pt, time, w, j),
          idx = Math.max(0, Math.min(n, Math.round((x / w) * n))),
          y = wave(idx, pt.depth * 2 - 1) + (pt.angle / tau - 0.5) * h * 0.54;
        if (pt.size > 0.9) wash(x, y, 7, col, 0.51);
        drawParticle(x, y, 0.32 + pt.size * 1.03, dark && pt.size > 0.9 ? "#fffde6" : col, 0.8);
      }
    }
    if (response && blend > 0) {
      const g = c.createLinearGradient(w * 0.25, 0, w * 0.75, 0);
      g.addColorStop(0, dark ? "#62a2ff" : "#4633ce");
      g.addColorStop(0.5, dark ? "#bceeff" : "#671eb7");
      g.addColorStop(1, dark ? "#ff9bdc" : "#c2126b");
      const count = Math.max(1, Math.round((w * 0.46) / 2));
      for (let k = 0; k < count; k++) {
        const a = k / count,
          f = 0.27 + a * 0.46,
          x = f * w;
        const band = sampleBand(response.voiceBands, 0.29 + Math.abs(a - 0.5) * 0.81);
        const env = sin(a * PI) ** 1.65;
        const v =
          h * env * (0.012 + 0.26 * band + 0.067 * voice) * (0.22 + 0.78 * noiseAt(k + 512));
        const mid = center(f);
        c.fillStyle = g;
        c.globalAlpha = Math.min(1, blend * gain * (0.51 + 0.44 * noiseAt(k + 14)) * env ** 0.38);
        const light = response.barLight(a);
        if (light > 0.003) {
          c.globalCompositeOperation = "source-over";
          c.globalAlpha += light * (1 - c.globalAlpha);
          c.fillStyle = dark
            ? "rgb(" + Math.round(54 + 201 * light) + " 255 255)"
            : "rgb(" + Math.round(45 + 205 * light) + " " + Math.round(52 + 201 * light) + " 255)";
        }
        c.fillRect(x, mid - v, 1.15, 2 * v + 0.45);
        if (light > 0.003) c.globalCompositeOperation = dark ? "lighter" : "source-over";
      }
      for (let j = 0; j < 4; j++) {
        c.beginPath();
        for (let k = 0; k <= count; k++) {
          const a = k / count,
            f = 0.26 + 0.48 * a;
          c.lineTo(w * f, center(f) + sin(a * PI) ** 2 * (throat(f, j, 0) - center(f)) * 0.74);
        }
        stroke(
          dark ? (["#59eaff", "#9a8cff", "#ff61cf", "#ffe198"][j] ?? g) : g,
          Math.min(0.88, blend * 0.8) * gain,
          1,
        );
      }
    }
  }

  function pulseGrid() {
    const columns = Math.max(1, Math.round(w / 7)),
      rows = 20,
      dx = w / columns,
      dy = h * 0.042,
      baseline = h * 0.84;
    for (let i = 0; i < columns; i++) {
      const f = (i + 0.5) / columns,
        x = dx * (i + 0.5),
        dist = Math.abs(f * 2 - 1);
      const level = sampleBand(s.levels, dist) * (rows - 1),
        peak = sampleBand(s.peaks, dist) * (rows - 1);
      const heat = sin(f * 13 + time * 0.78) * 9,
        lit = dist > 0.59 ? "#00ffb0" : dist > 0.26 ? "#00aeff" : "#aa4bff";
      const beam = (time * (0.28 + 0.33 * noiseAt(i)) + noiseAt(i + 8)) % 1;
      const flash = Math.max(0, 1 - Math.abs(dist - ((time * 0.76) % 1.4)) * 13) ** 2;
      wash(x, baseline - dy * level * 0.54, dx * 2.6, lit, dark ? 0.12 : 0.105, 1 + level * 0.11);
      for (let r = 0; r < rows; r++) {
        const y = baseline - dy * r,
          cap = r === Math.round(peak),
          on = Math.min(1, Math.max(0, level + 0.5 - r));
        const hue = 258 - 113 * dist - (50 * r) / rows + heat,
          hot = r >= 15;
        const bright = Math.max(0, 1 - Math.abs(beam - (1 - r / rows)) * 6) * noiseAt(i);
        const pigment = "hsl(" + hue + ",100%," + (dark ? 49 + flash * 23 : 36) + "%)";
        c.fillStyle = cap
          ? hot
            ? dark
              ? "#ffe284"
              : "#e43900"
            : dark
              ? "#ddffff"
              : "#0c458c"
          : on
            ? pigment
            : dark
              ? "#32eedf"
              : "#0b819f";
        c.globalAlpha = cap ? 1 : on ? 0.54 + 0.33 * on : 0.067 + 0.7 * bright;
        c.fillRect(x - dx * 0.38, y, dx * 0.76, dy * 0.69);
        if (on || cap) {
          c.fillStyle = dark ? "#cffaff" : "#ffffff";
          c.globalAlpha = 0.26 + 0.4 * flash;
          c.fillRect(x - dx * 0.36, y, dx * 0.72, 1);
          if (r < 7) {
            c.globalAlpha = 0.42 * (1 - r / 7);
            c.fillStyle = pigment;
            c.fillRect(x - dx * 0.38, baseline + 7 + r * 2.55, dx * 0.76, 1.4);
          }
        }
        if (cap) {
          wash(x, y, dx * 1.52, hot ? "#ff7415" : lit, 0.49, 0.83);
          if (noiseAt(i + 4) > 0.53) {
            const life = (time * 0.95 + noiseAt(i)) % 1;
            c.fillStyle = hot ? "#ff9911" : lit;
            c.globalAlpha = 1 - life;
            c.fillRect(x - 1, y - 4 - life * 24, 2, 2.5);
          }
        }
      }
    }
    wash(w * 0.5, baseline + 4, w * 0.74, dark ? "#24fcff" : "#268aff", 0.65, 0.006);
    for (const pulse of s.shockwaves)
      for (const sign of [-1, 1])
        wash(
          w * (0.5 + sign * pulse.age * 0.87),
          h * 0.58,
          15,
          "#5ffaff",
          0.48 * (1 - pulse.age),
          5,
        );
  }

  function vocalAurora() {
    const amp = Math.min(1, s.vocalEnv * 0.64 + s.midEnergy * 0.56 + 0.16 * s.flux);
    const cy = h * 0.5;
    const tones = dark
      ? ["#014aff", "#8c20ff", "#ff126c", "#00cfef"]
      : ["#005adf", "#7c0dc9", "#ea087d", "#008697"];
    for (const [i, tone] of tones.entries())
      wash(w * (0.22 + 0.195 * i), cy, w * 0.21, tone, 0.07 + 0.24 * amp, (h / w) * 1.48);
    const samples: { x: number; a: number; v: number }[] = [];
    for (let x = 0; x <= w + 2; x += 2) {
      const f = x / w,
        a = f - 0.5,
        e = sin(PI * Math.min(1, f)) ** 1.7;
      const band = sampleBand(s.smoothedBands, Math.abs(a) * 1.85);
      const v = h * e * (0.024 + 0.32 * amp + 0.105 * band);
      samples.push({ x, a, v });
    }
    for (const [j, col] of tones.entries()) {
      const p = time * (1.44 + j * 0.19) + j * 1.78;
      for (let n = 0; n < 33; n++) {
        const u = n / 32,
          theta = u * 6.283 + p;
        c.beginPath();
        for (const { x, a, v } of samples) {
          const lobe =
            sin(13 * a + p + 0.63 * sin(theta + 7 * a)) * 0.7 +
            0.41 * sin(theta + 17 * a + p * 0.54) +
            0.19 * cos(31 * a - p + u * 2);
          c.lineTo(x, cy + v * lobe);
        }
        stroke(col, dark ? 0.095 : 0.105, 0.82);
        if (n % 16 === 0)
          stroke(dark ? (["#6befff", "#c27bff", "#ff83b9", "#56ffed"][j] ?? col) : col, 0.69, 1.12);
      }
    }
    for (let i = 0; i < 158; i++) {
      const f = noiseAt(i + 75),
        d = 2 * f - 1,
        phase = time * (0.47 + 0.35 * noiseAt(i)) + noiseAt(i + 53) * 6.28;
      const x = f * w + 6 * cos(phase),
        y =
          cy +
          h * (0.04 + 0.36 * amp) * (1 - d * d) * sin(phase + 10 * f) * (0.23 + noiseAt(i + 3));
      if (i % 9 === 0) wash(x, y, 6, tones[i % 4] ?? "#008697", amp * 0.56);
      drawParticle(
        x,
        y,
        0.46 + 0.74 * noiseAt(i),
        dark
          ? (["#58ebff", "#ae83ff", "#ff86dc"][i % 3] ?? "#58ebff")
          : (tones[i % 4] ?? "#008697"),
        amp * 0.86,
      );
    }
    for (let i = 0; i < 270; i++) {
      const f = (i + 0.5) / 270,
        x = w * f,
        band = sampleBand(s.smoothedBands, Math.abs(f * 2 - 1)),
        a = sin(f * PI) ** 2;
      const v = h * a * (0.015 + 0.23 * band + 0.09 * s.flux) * (0.21 + 0.79 * noiseAt(i));
      c.fillStyle = dark ? "#d7ebff" : "#2c147d";
      c.globalAlpha = 0.19 + 0.36 * noiseAt(i + 94);
      c.fillRect(x, cy - v, 1, 2 * v + 0.6);
    }
    wash(w * 0.5, cy, w * 0.36, dark ? "#81dfff" : "#ffffff", 0.45, 0.021);
  }
}

function renderScene(
  scene: VisualizerRenderContext,
  paint: (scene: VisualizerRenderContext) => void,
) {
  const { ctx, width: w, height: h, sim, isDark } = scene;
  if (w <= 0 || h <= 0) return;
  ctx.save();
  ctx.fillStyle = isDark ? "#040312" : "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.globalCompositeOperation = isDark ? "lighter" : "multiply";
  ctx.fillStyle = isDark ? "#d8dcff" : "#54758380";
  for (let i = 0; i < 320; i++) {
    const p = particles[i];
    if (!p) continue;
    ctx.globalAlpha = p.depth ** 2 * (0.55 + 0.4 * Math.sin(p.angle * 5 + sim.simTime * 3));
    ctx.fillRect(
      (p.orbit * w + sim.simTime * 4 * p.depth) % w,
      (p.angle / tau) * h,
      p.size * 1.6,
      p.size * 1.6,
    );
  }
  ctx.globalAlpha = 1;
  paint(scene);
  ctx.restore();
  ctx.save();
  ctx.globalCompositeOperation = "destination-in";
  ctx.fillStyle = rgba([0, 0, 0], (0.16 + 0.84 * sim.playMix) * (isDark ? 1 : 0.91));
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

export function renderVisualizerMode(
  mode: MusicVisualizerMode,
  renderCtx: VisualizerRenderContext,
): void {
  if (mode === "off") return;
  if (mode === "aura") {
    if (!renderEventHorizon(renderCtx)) renderScene(renderCtx, renderAura);
    return;
  }
  renderBands(mode, renderCtx);
}
