import {
  playbackArtist,
  playbackSeconds,
  resolvePlayback,
} from "@t3tools/client-runtime/sidebar-media";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthEnvironmentMaintainScope,
  type EnvironmentId,
  type SidebarMedia,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { appAtomRegistry as registry } from "../../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { isMacPlatform } from "../../lib/utils";
import { readMusicHost } from "../chat/musicVisualizer/musicHost";

type Selection = { environmentId: EnvironmentId; id: string };
export const followingAtom = Atom.make<Selection | null>(null).pipe(Atom.keepAlive);
let active: AbortController | undefined;

// The sandboxed Mac app cannot read its host's id, so it finds this Mac by its loopback pairing.
const readLocalId = () =>
  registry.get(localEnvironmentIdAtom) ?? readMusicHost()?.environmentId ?? null;

/** This Mac's server, when it can look up and play the song. */
function readPlaybackHost(environmentId: EnvironmentId, song: SidebarMedia) {
  const localId = readLocalId();
  return window.desktopBridge &&
    localId &&
    localId !== environmentId &&
    (!song.search || playbackArtist(song)) &&
    readEnvironmentScope(localId, AuthEnvironmentMaintainScope)
    ? localId
    : null;
}

const trackInput = (song: SidebarMedia) => ({
  ...(song.search ? {} : { id: song.id }),
  title: song.title,
  artist: playbackArtist(song) ?? "",
  ...(song.durationMs ? { durationMs: song.durationMs } : {}),
});

/** Does a tap's slow lookups ahead of it. A host too old to know the request only ignores it. */
export function prepareSpotify(environmentId: EnvironmentId, song: SidebarMedia) {
  const host = readPlaybackHost(environmentId, song);
  if (!host) return;
  void runAtomCommand(
    registry,
    shellEnvironment.prepareSpotify,
    { environmentId: host, input: trackInput(song) },
    { reportFailure: false, reportDefect: false },
  );
}

function stopFollowing() {
  active?.abort();
  active = undefined;
  registry.set(followingAtom, null);
}

export async function selectSpotify(
  environmentId: EnvironmentId,
  item: SidebarMedia,
  remote: Atom.Atom<readonly SidebarMedia[] | undefined>,
) {
  const selected = registry.get(followingAtom);
  stopFollowing();
  if (selected?.environmentId === environmentId && selected.id === item.id) return true;
  const bridge = window.desktopBridge;
  if (!bridge) return false;
  const localId = readLocalId();
  if (environmentId === localId) return false;
  const controller = new AbortController();
  active = controller;
  const { signal } = controller;
  const now = () => toServerClock(environmentId, Date.now());
  let previousId: string | undefined;
  let native = false;
  const play = async (song: SidebarMedia) => {
    if (!native && localId && readPlaybackHost(environmentId, song) === localId) {
      const result = await runAtomCommand(
        registry,
        shellEnvironment.playSpotify,
        {
          environmentId: localId,
          input: {
            ...trackInput(song),
            ...(previousId ? { previousId } : {}),
            positionMs: Math.floor(
              song.positionMs + Math.max(0, now() - song.sampledAt) * song.rate,
            ),
            playing: song.rate > 0,
          },
        },
        { reportFailure: false, signal: AbortSignal.any([signal, AbortSignal.timeout(11_500)]) },
      );
      if (AsyncResult.isSuccess(result) && result.value) return result.value;
    }
    // A refused follow may mean the user took over. Never retry it through another player.
    if (
      signal.aborted ||
      (previousId && !native) ||
      !bridge.playSpotifyTrack ||
      !isMacPlatform(navigator.platform)
    )
      return;
    const track = await resolvePlayback(song);
    if (signal.aborted || track.search) return;
    native = true;
    if (
      await bridge
        .playSpotifyTrack(track.id, playbackSeconds(track, now()), previousId)
        .catch(() => false)
    )
      return track.id;
    return;
  };

  // Answer the tap now. Spotify takes most of a second to confirm, and a refusal undoes this.
  if (readPlaybackHost(environmentId, item))
    registry.set(followingAtom, { environmentId, id: item.id });
  previousId = await play(item);
  if (signal.aborted) return true;
  if (!previousId) {
    stopFollowing();
    return false;
  }
  let current = item.id;
  let lastLocal: SidebarMedia | undefined;
  let boundary: ReturnType<typeof setTimeout> | undefined;
  const clearBoundary = () => {
    clearTimeout(boundary);
    boundary = undefined;
  };
  signal.addEventListener("abort", clearBoundary, { once: true });
  let changing = false;
  const show = () => registry.set(followingAtom, { environmentId, id: current });
  show();
  const advance = async () => {
    if (changing || signal.aborted) return;
    if (
      registry.get(environmentPresentations.presentationAtom(environmentId))?.connection.phase !==
        "connected" ||
      readLocalId() !== localId
    )
      return stopFollowing();
    const songs = registry.get(remote);
    if (!songs?.length || songs.some((song) => song.id === current)) return;
    const next = songs.length === 1 ? songs[0] : undefined;
    if (!next || next.rate === 0) return;
    changing = true;
    previousId = await play(next);
    if (signal.aborted) return;
    if (!previousId) return stopFollowing();
    clearBoundary();
    lastLocal = undefined;
    current = next.id;
    changing = false;
    show();
    void advance();
  };
  const unsubscribe = registry.subscribe(remote, () => void advance());
  signal.addEventListener("abort", unsubscribe, { once: true });
  if (localId) {
    const local = Atom.make(
      (get) => get(serverEnvironment.configValueAtom(localId))?.hostPressure?.nowPlaying,
    );
    lastLocal = registry.get(local)?.find((song) => song.id === previousId);
    const unwatch = registry.subscribe(local, (songs) => {
      if (changing || signal.aborted) return;
      const track = songs?.find((song) => song.id === previousId);
      if (track?.rate) {
        lastLocal = track;
        return;
      }
      // Local autoplay can beat the remote report. The player still requires the same next ID.
      const other = songs?.[0];
      if (
        other?.rate &&
        lastLocal?.durationMs &&
        !track &&
        Math.abs(
          other.sampledAt -
            other.positionMs -
            (lastLocal.sampledAt + lastLocal.durationMs - lastLocal.positionMs),
        ) < 1500
      ) {
        boundary ??= setTimeout(stopFollowing, 8000);
        return;
      }
      stopFollowing();
    });
    signal.addEventListener("abort", unwatch, { once: true });
  }
  void advance();
  return true;
}
