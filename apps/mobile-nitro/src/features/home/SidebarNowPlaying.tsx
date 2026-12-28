import { useAtomValue } from "@effect/atom-react";
import {
  playingEnvironments,
  nowPlayingLabel,
  mediaIcons,
  playbackAppUrl,
  playbackUrl,
} from "@t3tools/client-runtime/sidebar-media";
import { Image, Text, View } from "nitro-ui-renderer";
import { useState } from "react";
import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { svgImageLoaderFor } from "../../ui/RemoteImage.tsx";
import { useTheme } from "../../ui/theme.ts";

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
              const icon = mediaIcons[item.source];
              const uri =
                "data:image/svg+xml," +
                encodeURIComponent(
                  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="${icon.color}" fill-rule="evenodd" d="${icon.path}"/></svg>`,
                );
              return (
                <Pressable
                  key={item.id}
                  onPress={() => {
                    const webUrl = playbackUrl(item, Date.now());
                    openUrl(playbackAppUrl(item) ?? webUrl, webUrl);
                  }}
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
                    layout={{ flexShrink: 1 }}
                  >
                    {item.title}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ))}
    </View>
  );
}
