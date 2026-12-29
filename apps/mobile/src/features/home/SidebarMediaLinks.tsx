import { useState, useSyncExternalStore } from "react";
import { useMessages } from "gt-react-native";
import { View } from "react-native";
import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { playingEnvironments, nowPlayingLabel } from "@t3tools/client-runtime/sidebar-media";
import * as Atom from "effect/reactivity/Atom";
import { serverEnvironment } from "../../state/server";
import { useAtomValue } from "@effect/atom-react";
import {
  playbackAppUrl,
  playbackLabel,
  playbackPausedLabel,
  playbackTimeline,
  playbackUrl,
  resolvePlayback,
  spotifyIcon,
  spotifyPlayback,
} from "@t3tools/client-runtime/sidebar-media";
import { secondTick, toServerClock } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SidebarMedia } from "@t3tools/contracts/resourceTelemetry";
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

async function openSong(environmentId: EnvironmentId, song: SidebarMedia) {
  const item = await resolvePlayback(song);
  const webUrl = playbackUrl(
    item,
    toServerClock(environmentId, Date.now()),
    Platform.OS === "ios" && Platform.isPad ? "desktop" : "phone",
  );
  await Linking.openURL(playbackAppUrl(item) ?? webUrl).catch(() => Linking.openURL(webUrl));
}

function Timeline({ environmentId, item }: { environmentId: EnvironmentId; item: SidebarMedia }) {
  const now = useSyncExternalStore(
    secondTick.subscribe,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const timeline = playbackTimeline(item, toServerClock(environmentId, now));
  if (!timeline) return null;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      className="flex-row items-center gap-2 pb-1"
    >
      <AppText className="text-xs text-foreground-muted" style={{ fontVariant: ["tabular-nums"] }}>
        {timeline.elapsed}
      </AppText>
      <View className="h-1 flex-1 overflow-hidden rounded-full bg-foreground/20">
        <View
          className="h-full rounded-full bg-foreground"
          style={{ width: `${timeline.percent}%` }}
        />
      </View>
      <AppText className="text-xs text-foreground-muted" style={{ fontVariant: ["tabular-nums"] }}>
        {timeline.remaining}
      </AppText>
    </View>
  );
}

export function SidebarMediaLinks({ environmentId }: { environmentId: EnvironmentId }) {
  const items = useAtomValue(playing(environmentId));
  const m = useMessages();
  return (
    items?.map((item) => {
      return (
        <Pressable
          key={item.id}
          accessibilityRole="link"
          onPress={(event) => {
            event.stopPropagation();
            void openSong(environmentId, item);
          }}
        >
          <View className="min-h-8 flex-row items-center gap-1.5">
            <Svg width={16} height={16} viewBox="0 0 24 24">
              <Path fill={spotifyIcon.color} fillRule="evenodd" d={spotifyIcon.path} />
            </Svg>
            <AppText className="flex-1 text-sm" numberOfLines={1}>
              {playbackLabel(item)}
            </AppText>
            {item.rate === 0 && (
              <AppText className="text-xs text-foreground-muted">{m(playbackPausedLabel)}</AppText>
            )}
          </View>
          <Timeline environmentId={environmentId} item={item} />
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
