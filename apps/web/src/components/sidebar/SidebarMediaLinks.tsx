import { useState } from "react";
import { useMessages } from "gt-react";
import { AudioLinesIcon, ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { playingEnvironments, nowPlayingLabel } from "@t3tools/client-runtime/sidebar-media";
import { clientHostEnvironmentAtom } from "../../state/clientHostEnvironment";
import { isDesktopLocalConnectionTarget } from "../../connection/desktopLocal";
import { Atom } from "effect/reactivity";
import { serverEnvironment } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  mediaIcons,
  playbackAppUrl,
  playbackUrl,
  playbackSeconds,
} from "@t3tools/client-runtime/sidebar-media";
import type { EnvironmentId } from "@t3tools/contracts";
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
    return get(serverEnvironment.configValueAtom(id))?.hostPressure?.nowPlaying;
  }),
);

export function SidebarMediaLinks({ environmentId }: { environmentId: EnvironmentId }) {
  const items = useAtomValue(playing(environmentId));
  return (
    items?.map((item) => {
      const icon = mediaIcons[item.source];

      const description = `${item.source === "youtube" ? "YouTube" : "Spotify"} · ${item.title}`;
      const launch = async () => {
        if (
          item.source === "spotify" &&
          !item.search &&
          window.desktopBridge?.playSpotifyTrack &&
          (await window.desktopBridge
            .playSpotifyTrack(item.id, playbackSeconds(item, Date.now()))
            .catch(() => false))
        )
          return;
        const appUrl = playbackAppUrl(item);
        if (appUrl && (await window.desktopBridge?.openExternal(appUrl).catch(() => false))) return;
        await ensureLocalApi().shell.openExternal(playbackUrl(item, Date.now()));
      };
      return (
        <SharedTooltipTrigger
          key={item.id}
          label={description}
          render={
            <button
              type="button"
              aria-label={description}
              className="flex min-h-6 mt-0.5 w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm text-left text-sm hover:bg-accent focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring"
              onClick={(e) => {
                e.stopPropagation();
                void launch();
              }}
            />
          }
        >
          <svg aria-hidden className="size-4 shrink-0" viewBox="0 0 24 24">
            <path fill={icon.color} fillRule="evenodd" d={icon.path} />
          </svg>
          <span className="truncate">{item.title}</span>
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
