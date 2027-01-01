import * as NodeModule from "node:module";
import type { SpotifyPlaybackInput, SpotifyTrackInput } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

class SpotifyHelperError extends Schema.TaggedError<SpotifyHelperError>()("SpotifyHelperError", {
  cause: Schema.Defect(),
}) {}

interface SpotifyHelper {
  readonly prepare: (input: SpotifyTrackInput) => Promise<void>;
  readonly play: (input: SpotifyPlaybackInput, signal: AbortSignal) => Promise<string | null>;
}

// The optional host adapter owns Spotify authorization outside the sandboxed desktop client. It
// loads into this process because starting Node and reconnecting to Spotify delayed every tap.
const loadHelper = Effect.gen(function* () {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const file = path.join(yield* HostProcess.HomeDirectory, ".t3", "tools", "spotify", "play");
  // A loaded module outlives its file, and deleting the file is how the user turns this off.
  if (!(yield* fileSystem.exists(file))) return null;
  // Single executables can `require` a file from disk but cannot `import` one.
  return yield* Effect.try({
    try: (): SpotifyHelper => NodeModule.createRequire(file)(file),
    catch: (cause) => new SpotifyHelperError({ cause }),
  });
});

const callHelper = <A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: (cause) => new SpotifyHelperError({ cause }) });

export const prepareSpotify = Effect.fn("SpotifyPlayer.prepare")(function* (
  input: SpotifyTrackInput,
) {
  yield* loadHelper.pipe(
    Effect.flatMap((helper) => (helper ? callHelper(() => helper.prepare(input)) : Effect.void)),
    Effect.timeout("10 seconds"),
    Effect.ignore,
  );
});

export const playSpotify = Effect.fn("SpotifyPlayer.play")(function* (input: SpotifyPlaybackInput) {
  return yield* loadHelper.pipe(
    Effect.flatMap((helper) =>
      helper ? callHelper((signal) => helper.play(input, signal)) : Effect.succeed(null),
    ),
    // Leaves time for the adapter to start Spotify.
    Effect.timeout("10 seconds"),
    Effect.map((id) => (id && /^[a-zA-Z0-9]{22}$/.test(id) ? id : null)),
    Effect.tapError((error) => Effect.logWarning("Spotify helper could not play the song", error)),
    Effect.orElseSucceed(() => null),
  );
});
