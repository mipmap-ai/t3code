import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

const play = `
on run argv
  set trackUri to "spotify:track:" & item 1 of argv
  set offsetSeconds to (item 2 of argv) as integer
  set previousId to item 3 of argv
  if previousId is not "" and not (application id "com.spotify.client" is running) then error "Stopped"
  tell application id "com.spotify.client"
    if previousId is not "" then
      if player state is not playing then error "Playback stopped"
      if (id of current track) is not ("spotify:track:" & previousId) and (id of current track) is not trackUri then error "Playback changed"
    end if
    if player state is not playing or (id of current track) is not trackUri then
      play track trackUri
    end if
    if (id of current track) is not trackUri then error "Track unavailable"
    set player position to offsetSeconds
  end tell
end run`;

export const playSpotifyTrack = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PLAY_SPOTIFY_TRACK_CHANNEL,
  payload: Schema.Struct({
    id: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9]{22}$/)),
    previousId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9]{22}$/))),
    seconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.spotify.playTrack")(function* ({ id, seconds, previousId }) {
    if ((yield* HostProcess.Platform) !== "darwin") return false;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* spawner
      .exitCode(
        ChildProcess.make(
          "/usr/bin/osascript",
          ["-e", play, id, String(seconds), previousId ?? ""],
          {
            stdin: "ignore",
            stderr: "ignore",
          },
        ),
      )
      .pipe(
        Effect.timeout("6 seconds"),
        Effect.map((code) => code === 0),
        Effect.orElseSucceed(() => false),
      );
  }),
});
