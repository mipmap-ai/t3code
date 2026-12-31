import { followingAtom, prepareSpotify, selectSpotify } from "./spotifyFollow";
import { useEffect, useEffectEvent, useState } from "react";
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
  playbackAppUrl,
  playbackLabel,
  playbackTimeline,
  playbackUrl,
  spotifyIcon,
  spotifyPlayback,
} from "@t3tools/client-runtime/sidebar-media";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId, SidebarMedia } from "@t3tools/contracts";
import { useNowSecond } from "../../hooks/useNowSecond";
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

function MediaLink({ environmentId, item }: { environmentId: EnvironmentId; item: SidebarMedia }) {
  const following = useAtomValue(followingAtom);
  const m = useMessages();
  const label = playbackLabel(item);
  const paused = item.rate === 0;
  const description = `Spotify · ${label}${paused ? ` · ${m(playbackPausedLabel)}` : ""}`;
  const selected = following?.environmentId === environmentId && following.id === item.id;
  const prepare = useEffectEvent(() => {
    if (item.search) prepareSpotify(environmentId, item);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- finding a song by name takes longer than a pointer takes to reach it
  useEffect(() => prepare(), []);
  const launch = async () => {
    if (await selectSpotify(environmentId, item, playing(environmentId))) return;
    const now = () => toServerClock(environmentId, Date.now());
    const bridge = window.desktopBridge;
    const appUrl = playbackAppUrl(item);
    if (appUrl && (await bridge?.openExternal(appUrl).catch(() => false))) return;
    await ensureLocalApi().shell.openExternal(playbackUrl(item, now()));
  };
  return (
    <SharedTooltipTrigger
      label={description}
      render={
        <button
          type="button"
          aria-label={description}
          aria-pressed={selected}
          className="mt-0.5 block w-full min-w-0 cursor-pointer rounded-sm text-left text-sm hover:bg-accent focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring"
          onPointerEnter={() => prepareSpotify(environmentId, item)}
          onClick={(e) => {
            e.stopPropagation();
            // The second click of a double-click would stop the song the first one started.
            if (e.detail < 2) void launch();
          }}
        />
      }
    >
      <span className="flex min-h-6 items-center gap-2">
        <svg aria-hidden className="size-4 shrink-0" viewBox="0 0 24 24">
          <path fill={spotifyIcon.color} fillRule="evenodd" d={spotifyIcon.path} />
        </svg>
        <span className={selected ? "truncate font-semibold text-success-foreground" : "truncate"}>
          {label}
        </span>
        {paused && <PauseIcon aria-hidden className="ml-auto size-3 shrink-0 fill-current" />}
      </span>
      <Timeline environmentId={environmentId} item={item} />
    </SharedTooltipTrigger>
  );
}

export function SidebarMediaLinks({ environmentId }: { environmentId: EnvironmentId }) {
  const items = useAtomValue(playing(environmentId));
  return (
    items?.map((item) => <MediaLink key={item.id} environmentId={environmentId} item={item} />) ??
    null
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
