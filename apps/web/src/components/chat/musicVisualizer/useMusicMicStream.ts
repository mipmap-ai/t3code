import { useEffect, useEffectEvent, useRef } from "react";

import { BANDS } from "./musicVisualizerEngine";

export type MicStreamStatus = "idle" | "listening" | "speaking" | "unavailable";

export interface LiveMicBufferRef {
  readonly bands: Float32Array;
  rms: number;
  speaking: boolean;
  lastFrameAtMs: number;
  status: MicStreamStatus;
}

const VOICE_MIN_HZ = 85;
const VOICE_MAX_HZ = 4200;
const VAD_HANGOVER_MS = 260;

/**
 * Pure helper to fold raw linear FFT magnitude bytes (0..255) from a Web Audio AnalyserNode into
 * 32 logarithmic vocal bands (85 Hz - 4.2 kHz) and compute vocal RMS.
 */
export function extractVoiceBands(
  freqBytes: Uint8Array,
  sampleRate: number,
  fftSize: number,
  outBands: Float32Array,
): number {
  const binHz = sampleRate / Math.max(1, fftSize);
  const maxBin = freqBytes.length - 1;
  const logMin = Math.log(VOICE_MIN_HZ);
  const logSpan = Math.log(VOICE_MAX_HZ) - logMin;

  let energySum = 0;
  for (let b = 0; b < BANDS; b++) {
    const fLo = Math.exp(logMin + (b / BANDS) * logSpan);
    const fHi = Math.exp(logMin + ((b + 1) / BANDS) * logSpan);
    const iLo = Math.max(1, Math.min(maxBin, Math.floor(fLo / binHz)));
    const iHi = Math.max(iLo, Math.min(maxBin, Math.ceil(fHi / binHz)));

    let sum = 0;
    for (let i = iLo; i <= iHi; i++) {
      sum += (freqBytes[i] ?? 0) / 255;
    }
    const avg = sum / Math.max(1, iHi - iLo + 1);
    // Gentle voice presence curve so spoken fundamentals & formants pop cleanly.
    const shaped = Math.min(1, Math.pow(Math.max(0, (avg - 0.08) / 0.82), 1.15));
    outBands[b] = shaped;
    energySum += shaped * shaped;
  }

  return Math.sqrt(energySum / BANDS);
}

/**
 * Opens the user's microphone via Web Audio AnalyserNode ONLY while `enabled` is true (`mode === "mic"`),
 * applying an adaptive noise-floor + voice-activity gate so background noise / remote Zoom audio
 * stays silent and waves animate only when the user is speaking.
 */
export function useMusicMicStream(
  enabled: boolean,
  onFrame?: () => void,
): React.RefObject<LiveMicBufferRef> {
  const notifyFrame = useEffectEvent(() => {
    onFrame?.();
  });

  const ref = useRef<LiveMicBufferRef>({
    bands: new Float32Array(BANDS),
    rms: 0,
    speaking: false,
    lastFrameAtMs: 0,
    status: "idle",
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- manages Web Audio mic stream and rAF polling lifecycle while mic visualizer mode is active
  useEffect(() => {
    const buf = ref.current;
    if (!enabled) {
      buf.bands.fill(0);
      buf.rms = 0;
      buf.speaking = false;
      buf.lastFrameAtMs = 0;
      buf.status = "idle";
      return;
    }

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== "function" ||
      typeof AudioContext === "undefined"
    ) {
      buf.status = "unavailable";
      return;
    }

    let disposed = false;
    let stream: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (stream) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        stream = null;
      }
      if (audioCtx) {
        void audioCtx.close().catch(() => {});
        audioCtx = null;
      }
      buf.bands.fill(0);
      buf.rms = 0;
      buf.speaking = false;
      buf.lastFrameAtMs = 0;
      buf.status = "idle";
    };

    const startMic = async () => {
      try {
        const mediaStream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        if (disposed) {
          for (const track of mediaStream.getTracks()) track.stop();
          return;
        }
        stream = mediaStream;
        const ctx = new AudioContext();
        audioCtx = ctx;
        const source = ctx.createMediaStreamSource(mediaStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.45;
        source.connect(analyser);

        const freqBytes = new Uint8Array(analyser.frequencyBinCount);
        const rawBands = new Float32Array(BANDS);
        let noiseFloor = 0.014;
        let lastSpeechAtMs = 0;
        buf.status = "listening";

        // Poll at ~30 Hz (matching the native FFT stream cadence) with zero React re-renders.
        pollTimer = setInterval(() => {
          if (disposed || document.hidden) return;
          analyser.getByteFrequencyData(freqBytes);
          const rawRms = extractVoiceBands(freqBytes, ctx.sampleRate, analyser.fftSize, rawBands);
          const now = performance.now();

          // Adaptive background noise floor: tracks slow ambient room level when not speaking.
          const speechThreshold = Math.max(0.028, noiseFloor * 2.35 + 0.012);
          if (rawRms > speechThreshold) {
            lastSpeechAtMs = now;
            noiseFloor += (rawRms - noiseFloor) * 0.004;
          } else {
            noiseFloor += (rawRms - noiseFloor) * 0.04;
            noiseFloor = Math.max(0.006, Math.min(0.14, noiseFloor));
          }

          const isSpeaking = rawRms > speechThreshold || now - lastSpeechAtMs < VAD_HANGOVER_MS;
          buf.speaking = isSpeaking;
          buf.status = isSpeaking ? "speaking" : "listening";
          buf.lastFrameAtMs = now;

          if (isSpeaking) {
            // Normalize above noise floor so normal speaking volume drives full expressive ribbons.
            const gain = Math.min(2.2, 0.72 / Math.max(0.16, rawRms + 0.14));
            for (let i = 0; i < BANDS; i++) {
              const v = Math.max(0, (rawBands[i] ?? 0) - noiseFloor * 0.9);
              buf.bands[i] = Math.min(1, v * gain);
            }
            buf.rms = Math.min(1, Math.max(0, rawRms - noiseFloor * 0.6) * gain);
          } else {
            buf.bands.fill(0);
            buf.rms = 0;
          }

          notifyFrame();
        }, 33);
      } catch {
        if (!disposed) {
          buf.status = "unavailable";
        }
      }
    };

    void startMic();

    return () => {
      disposed = true;
      cleanup();
    };
  }, [enabled]);

  return ref;
}
