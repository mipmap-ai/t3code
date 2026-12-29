import type { SidebarMedia } from "@t3tools/contracts/resourceTelemetry";
import { windowsPowerShellPath } from "@t3tools/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const WindowsSession = Schema.Struct({
  app: Schema.String,
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  seconds: Schema.Number,
  rate: Schema.Number,
  length: Schema.Number,
});
type WindowsSession = typeof WindowsSession.Type;

// Starting PowerShell costs most of a second of CPU, so one process reports for as long as
// someone listens. It watches the server's pid because Windows does not end orphaned children.
// The script has no double quotes: Windows PowerShell strips them from -Command.
const mediaScript = (serverPid: number) => String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation?1'
} | Select-Object -First 1
function Await($operation, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  if (-not $task.Wait(3000)) { throw 'timed out' }
  $task.Result
}
$managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType = WindowsRuntime]
$mediaType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType = WindowsRuntime]
$manager = Await ($managerType::RequestAsync()) $managerType
while (Get-Process -Id ${serverPid} -ErrorAction SilentlyContinue) {
  $rows = @()
  foreach ($session in $manager.GetSessions()) {
    try {
      $playback = $session.GetPlaybackInfo()
      $status = [string]$playback.PlaybackStatus
      if ($status -ne 'Playing' -and $status -ne 'Paused') { continue }
      $media = Await ($session.TryGetMediaPropertiesAsync()) $mediaType
      $timeline = $session.GetTimelineProperties()
      $rate = if ($status -eq 'Paused') { 0 } elseif ($playback.PlaybackRate) { $playback.PlaybackRate } else { 1 }
      $seconds = $timeline.Position.TotalSeconds
      if ($timeline.LastUpdatedTime.Year -gt 2000) {
        $seconds += ([DateTimeOffset]::Now - $timeline.LastUpdatedTime).TotalSeconds * $rate
      }
      $end = $timeline.EndTime.TotalSeconds
      if ($end -gt 0) { $seconds = [Math]::Min($seconds, $end) }
      $rows += [pscustomobject]@{
        app = [string]$session.SourceAppUserModelId
        title = [string]$media.Title
        artist = [string]$media.Artist
        album = [string]$media.AlbumTitle
        seconds = [Math]::Max(0, $seconds)
        rate = $rate
        length = $end
      }
    } catch {}
  }
  [Console]::Out.WriteLine((ConvertTo-Json -Compress -InputObject @($rows)))
  Start-Sleep -Seconds 2
}
`;

const spotifyApp = /^(?:Spotify\.exe$|SpotifyAB\.)/i;
// 308046B0AF4A39CB is Firefox's default app id.
const browser = /^(?:Chrome|MSEdge|Brave|Firefox|308046B0AF4A39CB)/i;

/**
 * Windows names the app but never the page or track link. A browser counts as Spotify only when
 * it reports an album, which ordinary video pages do not, so other viewing is never shared.
 */
export function parseWindowsSessions(
  sessions: readonly WindowsSession[],
  sampledAt: number,
): SidebarMedia[] {
  const items: SidebarMedia[] = [];
  for (const { app, title: rawTitle, artist, album, seconds, rate, length } of sessions) {
    const title = rawTitle.trim().slice(0, 256).trimEnd();
    const performer = artist.trim().slice(0, 256).trimEnd();
    if (!title || !performer || rate < 0 || seconds < 0) continue;
    if (!spotifyApp.test(app) && !(browser.test(app) && album.trim())) continue;
    const search = `${title} ${performer}`;
    items.push({
      source: "spotify",
      id: search,
      search,
      title,
      artist: performer,
      ...(length > 0 && { durationMs: Math.round(length * 1000) }),
      positionMs: Math.round(seconds * 1000),
      rate,
      sampledAt,
    });
  }
  return items;
}

const decodeSessions = Schema.decodeEffect(Schema.fromJsonString(Schema.Array(WindowsSession)));

export function windowsMediaStream(
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  env: NodeJS.ProcessEnv,
  serverPid: number,
): Stream.Stream<SidebarMedia[]> {
  const command = ChildProcess.make(
    windowsPowerShellPath(env),
    ["-NoProfile", "-NonInteractive", "-Command", mediaScript(serverPid)],
    { stderr: "ignore", stdin: "ignore" },
  );
  const parseLine = Effect.fnUntraced(function* (line: string) {
    const sessions = yield* decodeSessions(line);
    return parseWindowsSessions(sessions, yield* Clock.currentTimeMillis);
  });
  return Stream.unwrap(Effect.map(spawner.spawn(command), (child) => child.stdout)).pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.mapEffect((line) => parseLine(line).pipe(Effect.orElseSucceed(() => []))),
    Stream.catch(() => Stream.empty),
    // Clears the last song when the helper dies; older Windows has no media API and always exits.
    (sessions) => Stream.concat(sessions, Stream.succeed<SidebarMedia[]>([])),
    Stream.repeat(Schedule.spaced("1 minute")),
  );
}
