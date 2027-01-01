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

const isSameReport = (a: SidebarMedia, b: SidebarMedia) =>
  a.id === b.id && a.sampledAt === b.sampledAt;

/** Whether a song is still where the earlier report puts it, rather than sought or resumed. */
const isContinuing = (earlier: SidebarMedia, later: SidebarMedia) =>
  Math.abs(
    later.positionMs - earlier.positionMs - (later.sampledAt - earlier.sampledAt) * earlier.rate,
  ) < 1500;

const endsAt = ({ sampledAt, positionMs, durationMs = Infinity }: SidebarMedia) =>
  sampledAt + durationMs - positionMs;

/** A song that ran out stops at its start or end, so only the user pauses one partway through. */
const isPausedPartway = ({ rate, positionMs, durationMs = Infinity }: SidebarMedia) =>
  !rate && positionMs > 1500 && durationMs - positionMs > 1500;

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
  // This Mac plays a paused song from where it was paused.
  let synced = item.rate ? item : { ...item, rate: 1, sampledAt: now() };
  let attempted = item;
  previousId = await play(item);
  if (signal.aborted) return true;
  if (!previousId) {
    stopFollowing();
    return false;
  }
  const show = () => registry.set(followingAtom, { environmentId, id: synced.id });
  show();

  const local = Atom.make((get) =>
    localId ? get(serverEnvironment.configValueAtom(localId))?.hostPressure?.nowPlaying : undefined,
  );
  const readLocal = () => registry.get(local)?.find((song) => song.id === previousId && song.rate);
  let lastLocal: SidebarMedia | undefined;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  // Gives the other machine time to report its next song, or a corrected position.
  const waitForNext = () => {
    giveUp ??= setTimeout(stopFollowing, 8000);
  };
  const stopWaiting = () => {
    clearTimeout(giveUp);
    giveUp = undefined;
  };
  signal.addEventListener("abort", stopWaiting, { once: true });

  let changing = false;
  const advance = async () => {
    if (changing || signal.aborted) return;
    if (
      registry.get(environmentPresentations.presentationAtom(environmentId))?.connection.phase !==
        "connected" ||
      readLocalId() !== localId
    )
      return stopFollowing();
    const songs = registry.get(remote);
    const next =
      songs?.find((song) => song.id === synced.id) ?? (songs?.length === 1 ? songs[0] : undefined);
    if (!next?.rate || isSameReport(next, attempted)) return;
    // A song can end here before this Mac reports the new position, and its end would then look
    // like the user's change.
    if (next.id === synced.id && (isContinuing(synced, next) || endsAt(next) - now() < 10_000))
      return;
    changing = true;
    stopWaiting();
    attempted = next;
    const playedId = await play(next);
    changing = false;
    if (signal.aborted) return;
    if (playedId) {
      previousId = playedId;
      synced = next;
      lastLocal = readLocal();
      show();
    } else {
      // Windows can name the next song before it has that song's length and position.
      waitForNext();
    }
    void advance();
  };
  const unsubscribe = registry.subscribe(remote, () => void advance());
  signal.addEventListener("abort", unsubscribe, { once: true });
  if (localId) {
    lastLocal = readLocal();
    const unwatch = registry.subscribe(local, (songs) => {
      if (changing || signal.aborted) return;
      const ours = readLocal();
      if (ours) {
        lastLocal = ours;
        stopWaiting();
        return;
      }
      // At the end of a song Spotify stops or picks a similar one. Before that, it was the user.
      const other = songs?.[0];
      if (other && isPausedPartway(other)) return stopFollowing();
      const changedAt = other?.rate
        ? other.sampledAt - other.positionMs
        : toServerClock(localId, Date.now());
      if (!lastLocal || changedAt >= endsAt(lastLocal) - 1500) waitForNext();
      else stopFollowing();
    });
    signal.addEventListener("abort", unwatch, { once: true });
  }
  void advance();
  return true;
}
