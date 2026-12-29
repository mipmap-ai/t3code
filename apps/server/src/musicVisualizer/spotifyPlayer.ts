import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import { SpotifyPlaybackInput } from "@t3tools/contracts/rpc";

const encode = Schema.encodeSync(Schema.fromJsonString(SpotifyPlaybackInput));

// The optional host adapter owns Spotify authorization outside the sandboxed desktop client.
export const playSpotify = Effect.fn("SpotifyPlayer.play")(function* (input: SpotifyPlaybackInput) {
  const path = yield* Path.Path;
  const command = path.join(yield* HostProcess.HomeDirectory, ".t3", "tools", "spotify", "play");
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner
    .string(
      ChildProcess.make(command, [encode(input)], {
        stdin: "ignore",
        stderr: "ignore",
      }),
    )
    .pipe(
      Effect.timeout("5 seconds"),
      Effect.map((output) => (/^[a-zA-Z0-9]{22}$/.test(output.trim()) ? output.trim() : null)),
      Effect.orElseSucceed(() => null),
    );
});
