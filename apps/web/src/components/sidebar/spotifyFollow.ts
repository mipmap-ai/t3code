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
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { isMacPlatform } from "../../lib/utils";
import { readMusicHost } from "../chat/musicVisualizer/musicHost";

const NEXT_SONG_MS = 12_000;
/** A song this close to its end is left to run out. */
const ENDING_MS = 10_000;
/** How long a pause on the other machine can last before its next song no longer plays here. */
const MAX_PAUSE_MS = 10 * 60_000;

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
  const readRemote = () => {
    const songs = registry.get(remote);
    return (
      songs?.find((song) => song.id === synced.id) ?? (songs?.length === 1 ? songs[0] : undefined)
    );
  };
  // Spotify rests at either end of a song that ran out. Anything else playing or paused partway is
  // the user's, or a similar song Spotify picked.
  const isSilentHere = () =>
    !registry
      .get(local)
      ?.some(
        ({ source, rate, positionMs, durationMs = Infinity }) =>
          source === "spotify" && (rate || (positionMs > 2000 && durationMs - positionMs > 2000)),
      );
  // The song ran out here while the other machine is paused, or has just resumed its last seconds.
  const isPausedThere = () => {
    const sinceEnd = now() - endsAt(synced);
    if (!(sinceEnd >= 0 && sinceEnd < MAX_PAUSE_MS && isSilentHere())) return false;
    const there = readRemote();
    return !there?.rate || (there.id === synced.id && Math.abs(endsAt(there) - now()) < ENDING_MS);
  };
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  // Gives the other machine time to report its next song, and this Mac time to correct a reading.
  const waitForNext = () => {
    giveUp ??= setTimeout(() => {
      giveUp = undefined;
      if (isPausedThere()) waitForNext();
      else stopFollowing();
    }, NEXT_SONG_MS);
  };
  const stopWaiting = () => {
    clearTimeout(giveUp);
    giveUp = undefined;
  };
  signal.addEventListener("abort", stopWaiting, { once: true });

  let changing = false;
  const advance = async () => {
    if (changing || signal.aborted) return;
    const next = readRemote();
    if (!next?.rate || isSameReport(next, attempted)) return;
    // The timer does not run while this Mac sleeps.
    if (now() - endsAt(synced) > MAX_PAUSE_MS) return stopFollowing();
    // A song can end here before this Mac reports the new position, and its end would then look
    // like the user's change.
    if (next.id === synced.id && (isContinuing(synced, next) || endsAt(next) - now() < ENDING_MS))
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
      show();
    } else {
      // Windows can name the next song before it has that song's length and position.
      waitForNext();
    }
    void advance();
  };
  const unsubscribe = registry.subscribe(remote, () => void advance());
  signal.addEventListener("abort", unsubscribe, { once: true });
  // A reading can miss a song that is loading or show the one before it, and the next one is over
  // four seconds away, so only a lasting change ends the follow. The host checks Spotify itself before it plays the next song over the user's.
  const unwatch = registry.subscribe(local, (songs) => {
    if (changing) return;
    if (songs?.some((song) => song.id === previousId && song.rate)) stopWaiting();
    else waitForNext();
  });
  signal.addEventListener("abort", unwatch, { once: true });
  void advance();
  return true;
}
