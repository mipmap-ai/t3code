import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { connectedGetHeaders } from "../../../environments/connectedHeaders";
import { layerForCurrentOrigin } from "../../../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../../../environments/primary/target";
import { isLocalEnvironmentDisabled } from "../../../localEnvironment";
import { readMusicHost } from "./musicHost";

class MusicHostUnavailable extends Schema.TaggedError<MusicHostUnavailable>()(
  "MusicHostUnavailable",
  { cause: Schema.optional(Schema.Unknown) },
) {}

export const musicVisualizerGet = Effect.fn("musicVisualizer.get")(function* (path: string) {
  if (!isLocalEnvironmentDisabled()) {
    return yield* HttpClient.get(resolvePrimaryEnvironmentHttpUrl(path)).pipe(
      Effect.provide(layerForCurrentOrigin()),
    );
  }
  const host = readMusicHost();
  if (!host) return yield* new MusicHostUnavailable({});
  const url = host.httpBaseUrl.replace(/\/+$/u, "") + path;
  const headers = yield* Effect.tryPromise({
    try: (signal) => connectedGetHeaders(host.environmentId, host.httpAuthorization, url, signal),
    catch: (cause) => new MusicHostUnavailable({ cause }),
  });
  return yield* HttpClient.get(url, { headers }).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.RequestInit, {
      credentials: host.httpAuthorization === null ? "include" : "omit",
    }),
  );
});
