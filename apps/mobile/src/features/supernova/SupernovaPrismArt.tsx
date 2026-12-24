import { memo } from "react";
import { Image, View } from "react-native";

import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { PRISM_EMPTY_DARK, PRISM_EMPTY_LIGHT } from "./prismArtData";

/**
 * Prism wave shown above the empty detail prompt in Supernova.
 * Uses react-native Image (not expo-image) so Vitest React suites stay free of expo runtime globals.
 */
export const SupernovaEmptyArc = memo(function SupernovaEmptyArc() {
  const { themeId, themeAppearance } = useAppearancePreferences();
  if (themeId !== "supernova") return null;

  const isDark = themeAppearance === "dark";
  return (
    <View className="mb-3 w-full items-center overflow-hidden" pointerEvents="none">
      <Image
        source={{ uri: isDark ? PRISM_EMPTY_DARK : PRISM_EMPTY_LIGHT }}
        resizeMode="contain"
        style={{
          width: 340,
          height: 150,
          opacity: isDark ? 0.96 : 0.9,
        }}
      />
    </View>
  );
});
