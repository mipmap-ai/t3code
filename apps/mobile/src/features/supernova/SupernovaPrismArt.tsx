import { memo, useId, useState } from "react";
import { Image, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import {
  PRISM_EMPTY_DARK,
  PRISM_EMPTY_LIGHT,
  PRISM_LOW_DARK,
  PRISM_LOW_LIGHT,
  PRISM_UP_DARK,
  PRISM_UP_LIGHT,
} from "./prismArtData";

export type SupernovaPrismPlacement = "viewport" | "header" | "composer";

const HEADER_FADE_DARK = [
  { offset: "0%", opacity: 0.06 },
  { offset: "22%", opacity: 0.12 },
  { offset: "48%", opacity: 0.65 },
  { offset: "75%", opacity: 0.94 },
  { offset: "100%", opacity: 1 },
] as const;

const HEADER_FADE_LIGHT = [
  { offset: "0%", opacity: 0.18 },
  { offset: "22%", opacity: 0.32 },
  { offset: "48%", opacity: 0.78 },
  { offset: "75%", opacity: 0.97 },
  { offset: "100%", opacity: 1 },
] as const;

const COMPOSER_FADE = [
  { offset: "0%", opacity: 1 },
  { offset: "30%", opacity: 1 },
  { offset: "58%", opacity: 0.84 },
  { offset: "82%", opacity: 0.42 },
  { offset: "100%", opacity: 0.18 },
] as const;

/**
 * Static bent-light prism artwork along the perimeter of Supernova surfaces.
 * Uses react-native Image (not expo-image) so Vitest React suites stay free of expo runtime globals.
 */
export const SupernovaPrismBackdrop = memo(function SupernovaPrismBackdrop(props: {
  readonly placement?: SupernovaPrismPlacement;
  readonly showBottom?: boolean;
  /** Composer placement: the scrim's top is opaque, so it must stop below the feed's last row. */
  readonly maxHeight?: number;
}) {
  const { themeId, themeAppearance } = useAppearancePreferences();
  const idPrefix = useId().replaceAll(":", "");
  if (themeId !== "supernova") return null;

  const isDark = themeAppearance === "dark";
  const placement = props.placement ?? "viewport";
  const scrimColor = isDark ? "#070A14" : "#F5F7FD";

  if (placement === "header") {
    const stops = isDark ? HEADER_FADE_DARK : HEADER_FADE_LIGHT;
    const gradientId = `${idPrefix}-prism-header-scrim`;
    return (
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          height: 84,
          overflow: "hidden",
        }}
      >
        <Image
          source={{ uri: isDark ? PRISM_UP_DARK : PRISM_UP_LIGHT }}
          resizeMode="stretch"
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            width: "100%",
            height: 84,
            opacity: isDark ? 0.8 : 0.42,
          }}
        />
        <Svg height="100%" width="100%" style={StyleSheet.absoluteFill}>
          <Defs>
            <LinearGradient id={gradientId} x1="0%" x2="0%" y1="0%" y2="100%">
              {stops.map((stop) => (
                <Stop
                  key={stop.offset}
                  offset={stop.offset}
                  stopColor={scrimColor}
                  stopOpacity={stop.opacity}
                />
              ))}
            </LinearGradient>
          </Defs>
          <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${gradientId})`} />
        </Svg>
      </View>
    );
  }

  if (placement === "composer") {
    const height = Math.min(isDark ? 96 : 88, props.maxHeight ?? Number.POSITIVE_INFINITY);
    const gradientId = `${idPrefix}-prism-composer-scrim`;
    return (
      <View
        pointerEvents="none"
        style={{
          position: "absolute",
          bottom: 0,
          left: 0,
          right: 0,
          height,
          overflow: "hidden",
        }}
      >
        <Image
          source={{ uri: isDark ? PRISM_LOW_DARK : PRISM_LOW_LIGHT }}
          resizeMode="stretch"
          style={{
            position: "absolute",
            bottom: 0,
            left: 0,
            right: 0,
            width: "100%",
            height,
            opacity: isDark ? 0.34 : 0.2,
          }}
        />
        <Svg height="100%" width="100%" style={StyleSheet.absoluteFill}>
          <Defs>
            <LinearGradient id={gradientId} x1="0%" x2="0%" y1="0%" y2="100%">
              {COMPOSER_FADE.map((stop) => (
                <Stop
                  key={stop.offset}
                  offset={stop.offset}
                  stopColor={scrimColor}
                  stopOpacity={stop.opacity}
                />
              ))}
            </LinearGradient>
          </Defs>
          <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${gradientId})`} />
        </Svg>
      </View>
    );
  }

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Image
        source={{ uri: isDark ? PRISM_UP_DARK : PRISM_UP_LIGHT }}
        resizeMode="cover"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          width: "100%",
          height: 220,
          opacity: isDark ? 0.78 : 0.48,
        }}
      />
      {props.showBottom !== false ? (
        <Image
          source={{ uri: isDark ? PRISM_LOW_DARK : PRISM_LOW_LIGHT }}
          resizeMode="cover"
          style={{
            position: "absolute",
            bottom: 0,
            left: 0,
            right: 0,
            width: "100%",
            height: 160,
            opacity: isDark ? 0.62 : 0.38,
          }}
        />
      ) : null}
    </View>
  );
});

/** Glowing prism wave shown above the empty detail prompt in Supernova · Parallax. */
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

/** Prismatic cyan -> violet -> coral 1dp hairline border for floating Supernova composer cards. */
export const SupernovaPrismBorder = memo(function SupernovaPrismBorder(props: {
  readonly radius?: number;
}) {
  const { themeId, themeAppearance } = useAppearancePreferences();
  const idPrefix = useId().replaceAll(":", "");
  const [size, setSize] = useState<{ readonly width: number; readonly height: number }>({
    width: 0,
    height: 0,
  });

  if (themeId !== "supernova") return null;

  const handleLayout = (event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
  };

  const isDark = themeAppearance === "dark";
  const stroke = 1;
  const inset = stroke / 2;
  const r = Math.max(0, (props.radius ?? 26) - inset);
  const gradientId = `${idPrefix}-prism-border`;
  const strokeOpacity = isDark ? 0.78 : 0.6;

  return (
    <View onLayout={handleLayout} pointerEvents="none" style={StyleSheet.absoluteFill}>
      {size.width > stroke && size.height > stroke ? (
        <Svg height={size.height} width={size.width}>
          <Defs>
            <LinearGradient id={gradientId} x1="0%" x2="100%" y1="0%" y2="100%">
              <Stop
                offset="0%"
                stopColor={isDark ? "#74e4ff" : "#006687"}
                stopOpacity={strokeOpacity}
              />
              <Stop
                offset="50%"
                stopColor={isDark ? "#c4a7ff" : "#5440bd"}
                stopOpacity={strokeOpacity}
              />
              <Stop
                offset="100%"
                stopColor={isDark ? "#ffae89" : "#9a461f"}
                stopOpacity={strokeOpacity}
              />
            </LinearGradient>
          </Defs>
          <Rect
            x={inset}
            y={inset}
            width={size.width - stroke}
            height={size.height - stroke}
            rx={r}
            ry={r}
            fill="none"
            stroke={`url(#${gradientId})`}
            strokeWidth={stroke}
          />
        </Svg>
      ) : null}
    </View>
  );
});
