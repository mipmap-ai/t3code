import { useAtomValue } from "@effect/atom-react";
import { mediaIcons, playbackUrl } from "@t3tools/client-runtime/sidebar-media";
import type { EnvironmentId } from "@t3tools/contracts";
import { Linking, Pressable } from "react-native";
import Svg, { Path } from "react-native-svg";
import { AppText } from "../../components/ui/AppText";
import { useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";

export function SidebarMediaLinks({ environmentId }: { environmentId?: EnvironmentId }) {
  const configs = useServerConfigs();
  const environments = useAtomValue(environmentPresentations.presentationsAtom);
  return [...configs].flatMap(([id, config]) => {
    const environment = environments.get(id);
    if ((environmentId && id !== environmentId) || environment?.connection.phase !== "connected")
      return [];
    return (config.hostPressure?.nowPlaying ?? []).map((item) => {
      const icon = mediaIcons[item.source];
      return (
        <Pressable
          key={id + item.id}
          accessibilityRole="link"
          className="min-h-11 flex-row items-center gap-2 px-3"
          onPress={() => void Linking.openURL(playbackUrl(item, Date.now()))}
        >
          <Svg width={16} height={16} viewBox="0 0 24 24">
            <Path fill={icon.color} fillRule="evenodd" d={icon.path} />
          </Svg>
          <AppText className="flex-1 text-sm" numberOfLines={1}>
            {environmentId ? item.title : `${config.environment.label} · ${item.title}`}
          </AppText>
        </Pressable>
      );
    });
  });
}
