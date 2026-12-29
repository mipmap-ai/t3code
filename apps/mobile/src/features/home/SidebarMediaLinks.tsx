import { useState } from "react";
import { useMessages } from "gt-react-native";
import { View } from "react-native";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { playingEnvironments, nowPlayingLabel } from "@t3tools/client-runtime/sidebar-media";
import { Atom } from "effect/reactivity";
import { serverEnvironment } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import {
  playbackAppUrl,
  playbackUrl,
  spotifyIcon,
  spotifyPlayback,
} from "@t3tools/client-runtime/sidebar-media";
import type { EnvironmentId } from "@t3tools/contracts";
import { Linking, Platform, Pressable } from "react-native";
import Svg, { Path } from "react-native-svg";
import { AppText } from "../../components/ui/AppText";

import { environmentPresentations } from "../../state/presentation";

const playing = Atom.family((id: EnvironmentId) =>
  Atom.make((get) => {
    const env = get(environmentPresentations.presentationAtom(id));
    if (env?.connection.phase !== "connected") return undefined;
    return spotifyPlayback(get(serverEnvironment.configValueAtom(id))?.hostPressure?.nowPlaying);
  }),
);

export function SidebarMediaLinks({ environmentId }: { environmentId: EnvironmentId }) {
  const items = useAtomValue(playing(environmentId));
  return (
    items?.map((item) => {
      return (
        <Pressable
          key={item.id}
          accessibilityRole="link"
          className="min-h-8 flex-row items-center gap-1.5"
          onPress={(event) => {
            event.stopPropagation();
            const webUrl = playbackUrl(
              item,
              Date.now(),
              Platform.OS === "ios" && Platform.isPad ? "desktop" : "phone",
            );
            void Linking.openURL(playbackAppUrl(item) ?? webUrl).catch(() =>
              Linking.openURL(webUrl),
            );
          }}
        >
          <Svg width={16} height={16} viewBox="0 0 24 24">
            <Path fill={spotifyIcon.color} fillRule="evenodd" d={spotifyIcon.path} />
          </Svg>
          <AppText className="flex-1 text-sm" numberOfLines={1}>
            {item.title}
          </AppText>
        </Pressable>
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
  return (
    <View>
      {groups.length > 1 && (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          className="min-h-11 flex-row items-center justify-between px-3"
          onPress={() => setCollapsed(!collapsed)}
        >
          <AppText className="font-semibold">
            {m(nowPlayingLabel)} {groups.length}
          </AppText>
          <AppText>{expanded ? "⌄" : "›"}</AppText>
        </Pressable>
      )}
      {expanded &&
        groups.map((group) => (
          <View key={group.id} className="px-3 py-1">
            <View className="flex-row items-center gap-1.5">
              <EnvironmentMachineSymbol
                kind={group.machine}
                size={14}
                tintColorClassName="accent-icon-subtle"
              />
              <AppText numberOfLines={1} className="flex-1 text-xs">
                {group.label}
              </AppText>
            </View>
            <SidebarMediaLinks environmentId={group.id} />
          </View>
        ))}
    </View>
  );
}
