import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { useEffect, useState } from "react";

import { layerForCurrentOrigin } from "../../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../../environments/primary/target";
import { DEFAULT_NOW_PLAYING, type MusicNowPlaying } from "./musicVisualizerTypes";

const NOW_PLAYING_PATH = "/api/music-visualizer/now-playing";
const POLL_INTERVAL_MS = 2_500;

function parseNowPlaying(raw: unknown): MusicNowPlaying {
  if (!raw || typeof raw !== "object") return DEFAULT_NOW_PLAYING;
  const obj = raw as Record<string, unknown>;
  const source =
    obj.source === "spotify" || obj.source === "apple-music" || obj.source === "mock"
      ? obj.source
      : "none";
  return {
    ...(typeof obj.artworkHue === "number" && obj.artworkHue >= 0 && obj.artworkHue < 360
      ? { artworkHue: obj.artworkHue }
      : {}),
    playing: Boolean(obj.playing),
    source,
    trackName: typeof obj.trackName === "string" ? obj.trackName : null,
    artistName: typeof obj.artistName === "string" ? obj.artistName : null,
    durationMs: typeof obj.durationMs === "number" ? obj.durationMs : null,
    positionMs: typeof obj.positionMs === "number" ? obj.positionMs : null,
    tempoBpm:
      typeof obj.tempoBpm === "number" && Number.isFinite(obj.tempoBpm) ? obj.tempoBpm : 118,
    energy: typeof obj.energy === "number" && Number.isFinite(obj.energy) ? obj.energy : 0.86,
    sampledAtMs: typeof obj.sampledAtMs === "number" ? obj.sampledAtMs : Date.now(),
  };
}

async function fetchMusicNowPlaying(signal?: AbortSignal): Promise<MusicNowPlaying> {
  const effect = Effect.gen(function* () {
    const response = yield* HttpClient.get(resolvePrimaryEnvironmentHttpUrl(NOW_PLAYING_PATH));
    yield* HttpClientResponse.filterStatusOk(response);
    return yield* response.json;
  });
  const json = await Effect.runPromise(
    effect.pipe(Effect.provide(layerForCurrentOrigin())),
    signal ? { signal } : undefined,
  );
  return parseNowPlaying(json);
}

export function useMusicNowPlaying(enabled: boolean): MusicNowPlaying {
  const [snapshot, setSnapshot] = useState<MusicNowPlaying>(DEFAULT_NOW_PLAYING);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls /api/music-visualizer/now-playing on an interval and visibilitychange until unmount
  useEffect(() => {
    if (!enabled) {
      return;
    }

    let disposed = false;
    let activeController: AbortController | null = null;
    let timerId: ReturnType<typeof setInterval> | null = null;

    const poll = () => {
      if (disposed || document.hidden) return;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      void fetchMusicNowPlaying(controller.signal)
        .then((next) => {
          if (!disposed) setSnapshot(next);
        })
        .catch(() => {
          if (!disposed && !controller.signal.aborted) {
            setSnapshot((prev) => (prev.playing ? { ...prev, playing: false } : prev));
          }
        });
    };

    const handleVisibilityChange = () => {
      if (!document.hidden) poll();
    };

    poll();
    timerId = setInterval(poll, POLL_INTERVAL_MS);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      disposed = true;
      activeController?.abort();
      if (timerId !== null) clearInterval(timerId);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [enabled]);

  return enabled ? snapshot : DEFAULT_NOW_PLAYING;
}
