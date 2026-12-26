import { MOBILE_HEADER_NAME } from "../lib/mobileHeader";
import { NATIVE_WORKSPACE_COLUMNS_SUPPORTED } from "../native/NativeWorkspaceColumns";
import Constants from "expo-constants";
import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Platform, View } from "react-native";

import { AppText as Text } from "./ui/AppText";
import { T3_CODE_BRAND_MARK_SOURCE } from "./brandAssets";
import { T3Wordmark } from "./T3Wordmark";
import { IPAD_HOME_TITLE_OFFSET } from "../lib/layoutMetrics";
import { resolveMobileStageLabel } from "../lib/mobileBranding";
import { useAndroidControlSizing } from "./ui/useAndroidControlSizing";

const BRAND_MAX_FONT_SCALE = 1.4;
const SHOW_T3_WORDMARK = MOBILE_HEADER_NAME === "T3 Code";
const WORDMARK_SUFFIX = "Code";

export function brandTitleOffset(): number {
  if (Platform.OS !== "ios") return 0;
  return Platform.isPad && !NATIVE_WORKSPACE_COLUMNS_SUPPORTED ? IPAD_HOME_TITLE_OFFSET : 0;
}

export function CompactBrandTitle(
  props: {
    readonly allowFontScaling?: boolean;
    readonly accessibilityLabel?: string;
    /** Fills the row and hides the stage badge when the full title does not fit. */
    readonly fit?: boolean;
  } = {},
) {
  const gt = useGT();
  const stageLabel = resolveMobileStageLabel(Constants.expoConfig?.extra?.appVariant);
  const titleOffset = brandTitleOffset();
  const { scale } = useAndroidControlSizing();
  const [availableWidth, setAvailableWidth] = useState<number | null>(null);
  // Measured only while the badge shows, so hiding it does not make it look like it fits.
  const [fullWidth, setFullWidth] = useState<number | null>(null);
  const showStage =
    stageLabel !== null &&
    (!props.fit || availableWidth === null || fullWidth === null || fullWidth <= availableWidth);

  const title = (
    <View
      onLayout={
        props.fit && showStage ? (event) => setFullWidth(event.nativeEvent.layout.width) : undefined
      }
      aria-level={1}
      accessibilityLabel={
        props.accessibilityLabel ??
        (SHOW_T3_WORDMARK ? gt`T3 Code, Threads` : gt`${{ appName: MOBILE_HEADER_NAME }}, Threads`)
      }
      accessible
      role="heading"
      className="flex-row items-center gap-1.5"
      style={[
        { marginLeft: titleOffset },
        Platform.OS === "android" && { gap: 5.25 * scale },
        props.fit && { flexShrink: SHOW_T3_WORDMARK ? 0 : 1 },
      ]}
    >
      {SHOW_T3_WORDMARK ? (
        <T3Wordmark colorClassName="accent-icon" height={Math.round(15 * scale)} />
      ) : (
        <Image
          source={T3_CODE_BRAND_MARK_SOURCE}
          accessible={false}
          accessibilityIgnoresInvertColors
          style={{ width: 24 * scale, height: 24 * scale, borderRadius: 5.5 * scale }}
        />
      )}
      {/* A logo beside a fixed-size wordmark: it may grow with Dynamic Type, not crowd the bar. */}
      <Text
        allowFontScaling={props.allowFontScaling}
        maxFontSizeMultiplier={BRAND_MAX_FONT_SCALE}
        {...(!SHOW_T3_WORDMARK ? { numberOfLines: 1, adjustsFontSizeToFit: true } : {})}
        className={
          SHOW_T3_WORDMARK ? "font-t3-medium text-foreground-muted" : "font-t3-bold text-foreground"
        }
        style={{
          fontSize: 21 * scale,
          letterSpacing: -0.5 * scale,
          flexShrink: SHOW_T3_WORDMARK ? 0 : 1,
        }}
      >
        {SHOW_T3_WORDMARK ? WORDMARK_SUFFIX : MOBILE_HEADER_NAME}
      </Text>
      {showStage ? (
        <View
          className="rounded-full bg-subtle px-1.5 py-0.5"
          style={
            Platform.OS === "android"
              ? { paddingHorizontal: 5.25 * scale, paddingVertical: 1.75 * scale }
              : undefined
          }
        >
          <Text
            allowFontScaling={props.allowFontScaling}
            maxFontSizeMultiplier={BRAND_MAX_FONT_SCALE}
            className="font-t3-bold text-foreground-muted"
            style={{ fontSize: 9 * scale, letterSpacing: 0.9 * scale }}
          >
            {stageLabel.toUpperCase()}
          </Text>
        </View>
      ) : null}
    </View>
  );

  return props.fit ? (
    <View
      className="min-w-0 flex-1 flex-row items-center"
      onLayout={
        stageLabel !== null
          ? (event) => setAvailableWidth(event.nativeEvent.layout.width)
          : undefined
      }
    >
      {title}
    </View>
  ) : (
    title
  );
}
