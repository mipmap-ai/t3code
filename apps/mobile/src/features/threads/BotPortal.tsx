import Animated from "react-native-reanimated";
import { use } from "react";
import { Pressable, Text, View } from "react-native";
import { Image } from "expo-image";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { openSettings } from "../settings/settings-navigation";
import { nextBotSettingsRequestId } from "@t3tools/client-runtime/bot-settings-target";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import {
  avatarAsset,
  avatarCharacter,
  generatedAvatarFile,
  portalLabels,
  portalClip,
  type PortalActivity,
} from "@t3tools/client-runtime/bot-portal";
import type { EnvironmentId, UltraBot } from "@t3tools/contracts";
import { assetImageCacheKey } from "../../lib/assetImageSource";
import { useAssetUrlState } from "../../state/assets";
import { portalArt } from "./botPortalArt";

/** An avatar file as an expo-image source; attachment ids never change, so the disk cache keeps it. */
export function useAvatarImage(
  environmentId: EnvironmentId | null,
  attachmentId: string | undefined,
) {
  const resource = attachmentId ? avatarAsset(attachmentId) : null;
  const asset = useAssetUrlState(environmentId, resource);
  if (!resource || !environmentId || asset._tag !== "Success") return null;
  return { uri: asset.url, cacheKey: assetImageCacheKey(environmentId, resource) };
}

export function BotPortal({
  environmentId,
  bot,
  activity,
  compact = false,
}: {
  environmentId: EnvironmentId;
  bot: Pick<UltraBot, "id" | "name" | "avatarDescription" | "avatar">;
  activity: PortalActivity;
  compact?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const closeInspectorSheet = use(InspectorSheetContext);
  const focused = useIsFocused();
  const foreground = useAppActive();
  const reduced = useReduceMotionEnabled();
  const animate = foreground && focused && !reduced;
  const pose = portalClip(activity);
  const art = portalArt[avatarCharacter(bot.avatarDescription, bot.name)];
  // A generated avatar plays its clip for the pose; the still stands in when paused or loading.
  const file = generatedAvatarFile(bot.avatar, pose, animate);
  const generatedStill = useAvatarImage(environmentId, bot.avatar?.still);
  const generatedPose = useAvatarImage(
    environmentId,
    file !== bot.avatar?.still ? file : undefined,
  );
  const source = bot.avatar
    ? (generatedPose ?? generatedStill)
    : animate
      ? art[pose]
      : pose === "work"
        ? art.workStill
        : art.idleStill;
  const size = compact ? 48 : 82;
  const color = pose === "found" ? "#7affdc" : pose === "reply" ? "#ffa5df" : "#77ddff";
  return (
    <View style={{ alignItems: "center", paddingVertical: compact ? 4 : 12 }}>
      <Image
        source={portalArt.rays}
        contentFit="fill"
        style={{
          position: "absolute",
          width: "100%",
          maxWidth: 600,
          height: size + 18,
          opacity: pose === "idle" ? 0.52 : 1,
        }}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Edit Bot` + " · " + bot.name}
        onPress={() => {
          const open = () =>
            openSettings(navigation, "SettingsBots", {
              environmentId,
              botId: bot.id,
              requestId: nextBotSettingsRequestId(),
            });
          if (closeInspectorSheet) closeInspectorSheet(open);
          else open();
        }}
        style={{ alignItems: "center", gap: compact ? 2 : 6, maxWidth: "90%" }}
      >
        <View
          style={{
            width: size,
            height: size,
            borderRadius: size / 2,
            borderWidth: 1,
            borderColor: color,
            boxShadow: "0 0 14px #9075fe88, 0 0 4px " + color,
          }}
        >
          <View
            style={{
              position: "absolute",
              inset: -5,
              borderRadius: size,
              borderWidth: 1,
              borderColor: "#ba9bff77",
              borderLeftColor: color,
              borderRightColor: color,
            }}
          />
          <View style={{ flex: 1, overflow: "hidden", borderRadius: size }}>
            <Image source={portalArt.room} style={{ position: "absolute", inset: 0 }} />
            <Image
              source={source}
              transition={animate && (bot.avatar || art === portalArt.capybara) ? 160 : 0}
              contentFit="contain"
              style={{
                position: "absolute",
                width: "90%",
                height: "90%",
                bottom: "2%",
                left: "5%",
              }}
            />
            <View
              style={{
                position: "absolute",
                inset: 0,
                borderRadius: size,
                borderWidth: 1,
                borderColor: "#deffffb0",
                boxShadow: "inset 0 -4px 9px #80dfffaa, inset 0 0 9px #061a4ec9",
              }}
            />
            <View
              style={{
                position: "absolute",
                width: "29%",
                height: "7%",
                left: "12%",
                top: "13%",
                borderRadius: 50,
                backgroundColor: "#ffffff99",
                transform: [{ rotate: "-34deg" }],
              }}
            />
          </View>
        </View>
        {!compact && (
          <Text numberOfLines={1} className="text-sm font-t3-bold text-foreground">
            {bot.name}
          </Text>
        )}
      </Pressable>
      {activity !== "idle" && (
        <Text
          accessibilityLiveRegion="polite"
          style={{
            marginTop: 3,
            fontSize: 12,
            lineHeight: 17,
            paddingHorizontal: 11,
            paddingVertical: 2,
            backgroundColor: "#131d36",
            borderRadius: 15,
            borderWidth: 1,
            borderColor: color + "88",
            color: "#e0edff",
            overflow: "hidden",
          }}
        >
          {messages(portalLabels[activity])}
        </Text>
      )}
    </View>
  );
}
export function BotTyping() {
  const gt = useGT();
  const focused = useIsFocused();
  const active = useAppActive();
  const reduced = useReduceMotionEnabled();
  return (
    <View
      accessible
      accessibilityLabel={gt`Typing`}
      style={{
        alignSelf: "flex-start",
        flexDirection: "row",
        gap: 5,
        borderRadius: 16,
        borderBottomLeftRadius: 5,
        backgroundColor: "#162139",
        paddingHorizontal: 13,
        paddingVertical: 10,
      }}
    >
      {["#96eaff", "#bcaaff", "#ffbcd1"].map((color, i) => (
        <Animated.View
          key={color}
          style={{
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: color,
            ...(focused && active && !reduced
              ? {
                  animationName: {
                    from: { opacity: 0.45 },
                    "35%": { opacity: 1, transform: [{ translateY: -3 }] },
                    to: { opacity: 0.45 },
                  },
                  animationDuration: "1.2s",
                  animationDelay: i * 150,
                  animationIterationCount: "infinite",
                }
              : {}),
          }}
        />
      ))}
    </View>
  );
}
