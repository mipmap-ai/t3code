import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { createAudioFftStream } from "./audioTap.ts";
import { idleNowPlayingSnapshot, readMusicNowPlaying } from "./nowPlaying.ts";

const MUSIC_VISUALIZER_NOW_PLAYING_PATH = "/api/music-visualizer/now-playing";
const MUSIC_VISUALIZER_FFT_STREAM_PATH = "/api/music-visualizer/fft-stream";

const NO_STORE = { "cache-control": "no-store" };

const json = (body: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(body, { status, headers: NO_STORE });

const refuseUnlessReadable = Effect.fn("musicVisualizerHttp.refuseUnlessReadable")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
  if (Option.isNone(session)) return json({ error: "unauthorized" }, 401);
  if (!session.value.scopes.includes(AuthOrchestrationReadScope)) {
    return json({ error: "scope_required" }, 403);
  }
  return undefined;
});

const nowPlayingRoute = HttpRouter.add(
  "GET",
  MUSIC_VISUALIZER_NOW_PLAYING_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessReadable();
    if (refusal !== undefined) return refusal;
    const nowMs = yield* Clock.currentTimeMillis;
    const snapshot = yield* readMusicNowPlaying().pipe(
      Effect.orElseSucceed(() => idleNowPlayingSnapshot(nowMs)),
    );
    return json(snapshot);
  }),
);

const fftStreamRoute = HttpRouter.add(
  "GET",
  MUSIC_VISUALIZER_FFT_STREAM_PATH,
  Effect.gen(function* () {
    const refusal = yield* refuseUnlessReadable();
    if (refusal !== undefined) return refusal;
    const fftStream = yield* createAudioFftStream().pipe(Effect.orElseSucceed(() => null));
    if (!fftStream) {
      return HttpServerResponse.text('event: fallback\ndata: {"reason":"unavailable"}\n\n', {
        status: 200,
        contentType: "text/event-stream",
        headers: { "cache-control": "no-store, no-transform", "x-accel-buffering": "no" },
      });
    }
    const sseLines = fftStream.pipe(Stream.map((frame) => `data: ${JSON.stringify(frame)}\n\n`));
    const heartbeat = Stream.tick(Duration.seconds(20)).pipe(Stream.map(() => ": ping\n\n"));
    return HttpServerResponse.stream(
      sseLines.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }), Stream.encodeText),
      {
        contentType: "text/event-stream",
        headers: { "cache-control": "no-store, no-transform", "x-accel-buffering": "no" },
      },
    );
  }),
);

export const layer = Layer.mergeAll(nowPlayingRoute, fftStreamRoute);
