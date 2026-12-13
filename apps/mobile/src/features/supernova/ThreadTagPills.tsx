import { memo } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { useMobileThreadTagColorRegistries } from "../../state/thread-tags";
import { MOBILE_TAG_CHIP_PALETTES, resolveMobileTagColor } from "./mobileThreadTags.logic";

export const ThreadTagPills = memo(function ThreadTagPills(props: {
  readonly tags: ReadonlyArray<string> | undefined;
  readonly maxVisible?: number;
  readonly compact?: boolean;
  readonly onPress?: () => void;
}) {
  const { themeAppearance } = useAppearancePreferences();
  const colorRegistries = useMobileThreadTagColorRegistries();
  const tags = props.tags;
  if (!tags || tags.length === 0) return null;

  const limit = props.maxVisible ?? 3;
  const visible = tags.slice(0, limit);
  const overflow = tags.length - visible.length;

  const content = (
    <View className="flex-row flex-wrap items-center gap-1">
      {visible.map((tag) => {
        const colorName = resolveMobileTagColor(tag, colorRegistries);
        const palette = MOBILE_TAG_CHIP_PALETTES[themeAppearance][colorName];
        return (
          <View
            key={tag}
            className={
              props.compact
                ? "flex-row items-center gap-1 rounded-full border px-1.5 py-0.5"
                : "flex-row items-center gap-1.5 rounded-full border px-2 py-0.5"
            }
            style={{
              backgroundColor: palette.background,
              borderColor: palette.border,
            }}
          >
            <View
              className={props.compact ? "h-1.5 w-1.5 rounded-full" : "h-2 w-2 rounded-full"}
              style={{ backgroundColor: palette.dot }}
            />
            <Text
              className={props.compact ? "text-2xs font-t3-medium" : "text-xs font-t3-medium"}
              numberOfLines={1}
              style={{ color: palette.text }}
            >
              {tag}
            </Text>
          </View>
        );
      })}
      {overflow > 0 ? (
        <View className="rounded-full bg-subtle px-1.5 py-0.5">
          <Text className="text-2xs font-t3-medium text-foreground-muted">+{overflow}</Text>
        </View>
      ) : null}
    </View>
  );

  if (!props.onPress) return content;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      style={({ pressed }) => ({ opacity: pressed ? 0.72 : 1 })}
    >
      {content}
    </Pressable>
  );
});
