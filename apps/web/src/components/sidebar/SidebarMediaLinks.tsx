import { AuthEnvironmentMaintainScope } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { readEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { useState } from "react";
import { useMessages } from "gt-react";
import { AudioLinesIcon, ChevronDownIcon, ChevronRightIcon, PauseIcon } from "lucide-react";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  playbackPausedLabel,
  playingEnvironments,
  nowPlayingLabel,
} from "@t3tools/client-runtime/sidebar-media";
import { clientHostEnvironmentAtom } from "../../state/clientHostEnvironment";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { Atom } from "effect/reactivity";
import { serverEnvironment } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  playbackArtist,
  playbackAppUrl,
  playbackLabel,
  playbackSeconds,
  playbackTimeline,
  playbackUrl,
  resolvePlayback,
  spotifyIcon,
  spotifyPlayback,
} from "@t3tools/client-runtime/sidebar-media";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId, SidebarMedia } from "@t3tools/contracts";
import { useNowSecond } from "../../hooks/useNowSecond";
import { isMacPlatform } from "../../lib/utils";
import { ensureLocalApi } from "../../localApi";
import { environmentPresentations } from "../../state/presentation";

const playing = Atom.family((id: EnvironmentId) =>
  Atom.make((get) => {
    const env = get(environmentPresentations.presentationAtom(id));
    if (
      env?.connection.phase !== "connected" ||
      get(clientHostEnvironmentAtom(id)) ||
      isDesktopLocalConnectionTarget(env.entry.target)
    )
      return undefined;
    return spotifyPlayback(get(serverEnvironment.configValueAtom(id))?.hostPressure?.nowPlaying);
  }),
);

function Timeline({ environmentId, item }: { environmentId: EnvironmentId; item: SidebarMedia }) {
  const timeline = playbackTimeline(item, toServerClock(environmentId, useNowSecond()));
  if (!timeline) return null;
  return (
    <span aria-hidden className="flex items-center gap-2 text-xs text-secondary-label tabular-nums">
      {timeline.elapsed}
      <span className="h-1 flex-1 overflow-hidden rounded-full bg-foreground/20">
        <span
          className="block h-full rounded-full bg-foreground"
          style={{ width: `${timeline.percent}%` }}
        />
      </span>
      {timeline.remaining}
    </span>
  );
}

export function SidebarMediaLinks({ environmentId }: { environmentId: EnvironmentId }) {
  const items = useAtomValue(playing(environmentId));
  const localId = useAtomValue(localEnvironmentIdAtom);
  const playSpotify = useAtomCommand(shellEnvironment.playSpotify, { reportFailure: false });
  const m = useMessages();
  return (
    items?.map((item) => {
      const label = playbackLabel(item);
      const paused = item.rate === 0;
      const description = `Spotify · ${label}${paused ? ` · ${m(playbackPausedLabel)}` : ""}`;
      const launch = async () => {
        const now = () => toServerClock(environmentId, Date.now());
        const bridge = window.desktopBridge;
        if (bridge && localId && readEnvironmentScope(localId, AuthEnvironmentMaintainScope)) {
          const artist = playbackArtist(item);
          if (!item.search || artist) {
            const result = await playSpotify(
              {
                environmentId: localId,
                input: {
                  ...(item.search ? {} : { id: item.id }),
                  title: item.title,
                  artist: artist ?? "",
                  positionMs: Math.floor(
                    item.positionMs + Math.max(0, now() - item.sampledAt) * item.rate,
                  ),
                  ...(item.durationMs ? { durationMs: Math.round(item.durationMs) } : {}),
                  playing: !paused,
                },
              },
              { signal: AbortSignal.timeout(6500) },
            );
            if (AsyncResult.isSuccess(result) && result.value) return;
          }
        }
        if (bridge?.playSpotifyTrack && isMacPlatform(navigator.platform)) {
          const track = await resolvePlayback(item);
          if (
            !track.search &&
            (await bridge
              .playSpotifyTrack(track.id, playbackSeconds(track, now()))
              .catch(() => false))
          )
            return;
        }
        const appUrl = playbackAppUrl(item);
        if (appUrl && (await bridge?.openExternal(appUrl).catch(() => false))) return;
        await ensureLocalApi().shell.openExternal(playbackUrl(item, now()));
      };
      return (
        <SharedTooltipTrigger
          key={item.id}
          label={description}
          render={
            <button
              type="button"
              aria-label={description}
              className="mt-0.5 block w-full min-w-0 cursor-pointer rounded-sm text-left text-sm hover:bg-accent focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring"
              onClick={(e) => {
                e.stopPropagation();
                void launch();
              }}
            />
          }
        >
          <span className="flex min-h-6 items-center gap-2">
            <svg aria-hidden className="size-4 shrink-0" viewBox="0 0 24 24">
              <path fill={spotifyIcon.color} fillRule="evenodd" d={spotifyIcon.path} />
            </svg>
            <span className="truncate">{label}</span>
            {paused && <PauseIcon aria-hidden className="ml-auto size-3 shrink-0 fill-current" />}
          </span>
          <Timeline environmentId={environmentId} item={item} />
        </SharedTooltipTrigger>
      );
    }) ?? null
  );
}

const groupsAtom = Atom.make((get) =>
  playingEnvironments(get(environmentPresentations.presentationsAtom), (id) => get(playing(id))),
);
export function SidebarNowPlaying() {
  const groups = useAtomValue(groupsAtom);
  const [collapsed, setCollapsed] = useState(false);
  const m = useMessages();
  if (!groups.length) return null;
  const expanded = groups.length === 1 || !collapsed;
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <section aria-label={m(nowPlayingLabel)} className="shrink-0">
      {groups.length > 1 && (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setCollapsed(!collapsed)}
          className="flex w-full cursor-pointer items-center gap-2 bg-info/10 px-3 py-1.5 text-left text-sm font-semibold text-info hover:bg-info/15"
        >
          <AudioLinesIcon className="size-4" />
          {m(nowPlayingLabel)} <span className="text-xs">{groups.length}</span>
          <Chevron className="ml-auto size-4" />
        </button>
      )}
      {expanded &&
        groups.map((group) => (
          <div key={group.id} className="border-b border-sidebar-border px-3 py-1.5">
            <div className="flex items-center gap-2 text-xs text-secondary-label">
              <EnvironmentMachineIcon kind={group.machine} className="size-4 shrink-0" />
              <span className="truncate">{group.label}</span>
            </div>
            <SidebarMediaLinks environmentId={group.id} />
          </div>
        ))}
    </section>
  );
}
