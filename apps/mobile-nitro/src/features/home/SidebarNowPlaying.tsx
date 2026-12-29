import { useAtomValue } from "@effect/atom-react";
import {
  playingEnvironments,
  nowPlayingLabel,
  playbackAppUrl,
  playbackLabel,
  playbackPausedLabel,
  playbackTimeline,
  playbackUrl,
  resolvePlayback,
  spotifyIcon,
} from "@t3tools/client-runtime/sidebar-media";
import { toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SidebarMedia } from "@t3tools/contracts/resourceTelemetry";
import { Image, Text, View } from "nitro-ui-renderer";
import { useState } from "react";
import { useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { openUrl } from "../../platform/native.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";

async function openSong(environmentId: EnvironmentId, song: SidebarMedia) {
  const item = await resolvePlayback(song);
  const webUrl = playbackUrl(item, toServerClock(environmentId, Date.now()), "phone");
  openUrl(playbackAppUrl(item) ?? webUrl, webUrl);
}

function Timeline({ environmentId, item }: { environmentId: EnvironmentId; item: SidebarMedia }) {
  const now = useSecondClock(true);
  const theme = useTheme();
  const timeline = playbackTimeline(item, toServerClock(environmentId, now));
  if (!timeline) return null;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingBottom: 6 }}>
      <Text fontSize={12} color={theme.muted}>
        {timeline.elapsed}
      </Text>
      <View
        layout={{ height: 4, flexGrow: 1, overflow: "hidden" }}
        style={{ background: theme.border, cornerRadius: 2 }}
      >
        <View
          layout={{ height: 4, width: `${timeline.percent}%` }}
          style={{ background: theme.foreground, cornerRadius: 2 }}
        />
      </View>
      <Text fontSize={12} color={theme.muted}>
        {timeline.remaining}
      </Text>
    </View>
  );
}

export function SidebarNowPlaying() {
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  const groups = playingEnvironments(
    environments,
    (id) => environments.get(id)?.serverConfig?.hostPressure?.nowPlaying,
  );
  const [collapsed, setCollapsed] = useState(false);
  const m = useMessages();
  const theme = useTheme();
  if (!groups.length) return null;
  const expanded = groups.length === 1 || !collapsed;
  return (
    <View layout={{ paddingHorizontal: 12 }}>
      {groups.length > 1 && (
        <Pressable layout={{ paddingVertical: 8 }} onPress={() => setCollapsed(!collapsed)}>
          <Text color={theme.foreground} fontSize={14}>
            {m(nowPlayingLabel)} {String(groups.length)} {expanded ? "⌄" : "›"}
          </Text>
        </Pressable>
      )}
      {expanded &&
        groups.map((group) => (
          <View key={group.id}>
            <Text fontSize={12} color={theme.muted} numberOfLines={1}>
              {group.label}
            </Text>
            {group.items.map((item) => {
              const uri =
                "data:image/svg+xml," +
                encodeURIComponent(
                  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="${spotifyIcon.color}" fill-rule="evenodd" d="${spotifyIcon.path}"/></svg>`,
                );
              return (
                <Pressable key={item.id} onPress={() => void openSong(group.id, item)}>
                  <View
                    layout={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingVertical: 6,
                    }}
                  >
                    <Image image={svgImageLoaderFor(uri, 48)} layout={{ width: 16, height: 16 }} />
                    <Text
                      fontSize={14}
                      color={theme.foreground}
                      numberOfLines={1}
                      layout={{ flexShrink: 1, flexGrow: 1 }}
                    >
                      {playbackLabel(item)}
                    </Text>
                    {item.rate === 0 && (
                      <Text fontSize={12} color={theme.muted}>
                        {m(playbackPausedLabel)}
                      </Text>
                    )}
                  </View>
                  <Timeline environmentId={group.id} item={item} />
                </Pressable>
              );
            })}
          </View>
        ))}
    </View>
  );
}
