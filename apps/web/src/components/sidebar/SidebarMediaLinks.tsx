import { useAtomValue } from "@effect/atom-react";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { mediaIcons, playbackUrl, playbackSeconds } from "@t3tools/client-runtime/sidebar-media";
import type { EnvironmentId } from "@t3tools/contracts";
import { ensureLocalApi } from "../../localApi";
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";

export function SidebarMediaLinks({ environmentId }: { environmentId?: EnvironmentId }) {
  const samples = useAtomValue(environmentHostPressureAtom);
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  return [...samples].flatMap(([id, sample]) => {
    const environment = environments.get(id);
    if ((environmentId && id !== environmentId) || environment?.connection.phase !== "connected")
      return [];
    return (sample.nowPlaying ?? []).map((item) => {
      const icon = mediaIcons[item.source];
      const label = environment.entry.target.label;
      const description = `${label} · ${item.source === "youtube" ? "YouTube" : "Spotify"} · ${item.title}`;
      const launch = async () => {
        if (
          item.source === "spotify" &&
          window.desktopBridge?.playSpotifyTrack &&
          (await window.desktopBridge
            .playSpotifyTrack(item.id, playbackSeconds(item, Date.now()))
            .catch(() => false))
        )
          return;
        await ensureLocalApi().shell.openExternal(playbackUrl(item, Date.now()));
      };
      return (
        <SharedTooltipTrigger
          key={id + item.id}
          label={description}
          render={
            <button
              type="button"
              aria-label={description}
              className="flex min-h-7 w-full min-w-0 cursor-pointer items-center gap-2 rounded-sm px-2 text-left text-xs hover:bg-accent focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => void launch()}
            />
          }
        >
          <svg aria-hidden className="size-4 shrink-0" viewBox="0 0 24 24">
            <path fill={icon.color} fillRule="evenodd" d={icon.path} />
          </svg>
          {!environmentId && (
            <span className="max-w-1/3 truncate text-muted-foreground">{label}</span>
          )}
          <span className="truncate">{item.title}</span>
        </SharedTooltipTrigger>
      );
    });
  });
}
