import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { useEffect, useEffectEvent, useRef } from "react";

import { layerForCurrentOrigin } from "../../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../../environments/primary/target";
import { BANDS } from "./musicVisualizerEngine";

const FFT_STREAM_PATH = "/api/music-visualizer/fft-stream";
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface LiveFftBufferRef {
  readonly bands: Float32Array;
  rms: number;
  lastFrameAtMs: number;
  connected: boolean;
}

function runFftStream(
  buffer: LiveFftBufferRef,
  onFrame: () => void,
  signal: AbortSignal,
): Promise<void> {
  const streamEffect = Effect.gen(function* () {
    const response = yield* HttpClient.get(resolvePrimaryEnvironmentHttpUrl(FFT_STREAM_PATH));
    yield* HttpClientResponse.filterStatusOk(response);
    yield* response.stream.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) =>
        Effect.sync(() => {
          if (!line.startsWith("data:")) return;
          const payload = line.slice(5).trim();
          if (!payload.startsWith("{")) return;
          const decoded = decodeJsonUnknown(payload);
          if (Option.isNone(decoded) || !decoded.value || typeof decoded.value !== "object") {
            return;
          }
          const parsed = decoded.value as {
            bands?: unknown;
            rms?: unknown;
            reason?: unknown;
          };
          if (typeof parsed.reason === "string") {
            buffer.connected = false;
            return;
          }
          if (Array.isArray(parsed.bands) && parsed.bands.length === BANDS) {
            for (let i = 0; i < BANDS; i++) {
              const v = Number(parsed.bands[i]);
              buffer.bands[i] = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
            }
            const r = Number(parsed.rms);
            buffer.rms = Number.isFinite(r) ? Math.max(0, Math.min(1, r)) : 0;
            buffer.lastFrameAtMs = performance.now();
            buffer.connected = true;
            onFrame();
          }
        }),
      ),
    );
  });

  return Effect.runPromise(streamEffect.pipe(Effect.provide(layerForCurrentOrigin())), {
    signal,
  });
}

/**
 * Connects to `GET /api/music-visualizer/fft-stream` (SSE) while the visualizer is active and
 * stores incoming 30 Hz 32-band CoreAudio FFT frames in a mutable ref (zero React re-renders).
 */
export function useMusicFftStream(
  enabled: boolean,
  onFrame?: () => void,
): React.RefObject<LiveFftBufferRef> {
  const notifyFrame = useEffectEvent(() => {
    onFrame?.();
  });
  const ref = useRef<LiveFftBufferRef>({
    bands: new Float32Array(BANDS),
    rms: 0,
    lastFrameAtMs: 0,
    connected: false,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds live SSE connection to /api/music-visualizer/fft-stream until unmount or off
  useEffect(() => {
    if (!enabled) {
      ref.current.connected = false;
      ref.current.lastFrameAtMs = 0;
      ref.current.rms = 0;
      return;
    }

    let disposed = false;
    let activeController: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      if (disposed || document.hidden) return;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;

      void runFftStream(ref.current, notifyFrame, controller.signal)
        .catch(() => {
          // Handled in finally below.
        })
        .finally(() => {
          ref.current.connected = false;
          if (!disposed && !document.hidden && !controller.signal.aborted) {
            reconnectTimer = setTimeout(connect, 4_000);
          }
        });
    };

    const handleVisibility = () => {
      if (document.hidden) {
        activeController?.abort();
        if (reconnectTimer !== null) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
      } else {
        connect();
      }
    };

    connect();
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      disposed = true;
      ref.current.connected = false;
      activeController?.abort();
      if (reconnectTimer !== null) clearTimeout(reconnectTimer);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [enabled]);

  return ref;
}
