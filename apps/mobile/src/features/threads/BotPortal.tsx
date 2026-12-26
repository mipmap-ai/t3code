import {
  animationPreview,
  avatarCompleted,
  avatarRender,
  subscribeAvatarRenders,
} from "@t3tools/client-runtime/avatar-distribution";
import {
  headshotLayout,
  measureHeadshot,
  subscribeHeadshots,
} from "@t3tools/client-runtime/bot-headshot";
import Animated from "react-native-reanimated";
import { use, useEffect, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { Image } from "expo-image";
import type { ImageManipulatorContext, ImageRef } from "expo-image-manipulator";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { openBotEditorFromChat } from "../settings/botSettingsNavigation";
import { useAppActive, useReduceMotionEnabled } from "../../lib/appState";
import {
  avatarAsset,
  avatarCharacter,
  avatarScenery,
  generatedAvatarFile,
  portalHeadshot,
  portalLabels,
  portalClip,
  portalStatus,
  portalStatusDetail,
  portalStatusLabels,
  type PortalActivity,
  type PortalStatus,
} from "@t3tools/client-runtime/bot-portal";
import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { useAssetUrlState } from "../../state/assets";
import { portalArt } from "./botPortalArt";
import { BotSettingsPaneContext } from "./botSettingsPaneContext";

const statusColors: Record<PortalStatus, string | null> = {
  idle: null,
  answering: "#2ec4d6",
  job: "#4d7cff",
  approval: "#f5a524",
  waiting: "#f5a524",
  queue: "#f5a524",
  input: "#b18cff",
  offline: "#a7abb3",
};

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

type AvatarImage = NonNullable<ReturnType<typeof useAvatarImage>>;

// Native images expose no pixels to JS, so a thumbnail goes through a PNG to read its transparency.
async function readSilhouette(source: AvatarImage) {
  const [{ ImageManipulator, SaveFormat }, { File }, { decode }] = await Promise.all([
    import("expo-image-manipulator"),
    import("expo-file-system"),
    import("fast-png"),
  ]);
  const still = await Image.loadAsync(source, { maxWidth: 128, maxHeight: 128 });
  let edit: ImageManipulatorContext | undefined;
  let thumbnail: ImageRef | undefined;
  let file: InstanceType<typeof File> | undefined;
  try {
    edit = ImageManipulator.manipulate(still);
    thumbnail = await edit.renderAsync();
    file = new File((await thumbnail.saveAsync({ format: SaveFormat.PNG })).uri);
    const { width, height, data, channels, depth } = decode(await file.bytes());
    const half = 2 ** (depth - 1);
    return {
      width,
      height,
      opaque: (index: number) => channels === 4 && data[index * 4 + 3]! >= half,
    };
  } finally {
    thumbnail?.release();
    edit?.release();
    still.release();
    try {
      if (file?.exists) file.delete();
    } catch (error) {
      console.warn("[bot-portal] could not remove the avatar thumbnail", error);
    }
  }
}

function useHeadshot(
  environmentId: EnvironmentId,
  bot: Pick<UltraBot, "name" | "avatarDescription" | "avatar">,
  pose: ReturnType<typeof portalClip>,
) {
  const still = bot.avatar?.still;
  const image = useAvatarImage(environmentId, still);
  const uri = image?.uri;
  const cacheKey = image?.cacheKey;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- decodes the still natively to find its head; the result is cached outside React.
  useEffect(() => {
    if (still && uri && cacheKey)
      void measureHeadshot(still, () => readSilhouette({ uri, cacheKey }));
  }, [still, uri, cacheKey]);
  return useSyncExternalStore(subscribeHeadshots, () => portalHeadshot(bot, pose));
}

export function BotPortal({
  environmentId,
  bot,
  activity,
  status: knownStatus,
  compact = false,
}: {
  environmentId: EnvironmentId;
  bot: Pick<UltraBot, "id" | "name" | "avatarDescription" | "avatar" | "avatarDraft">;
  activity: PortalActivity;
  /** Omitted where the thread's requests and host are unknown, such as a draft's composer. */
  status?: PortalStatus;
  compact?: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const closeInspectorSheet = use(InspectorSheetContext);
  const openBotSettingsPane = use(BotSettingsPaneContext);
  const focused = useIsFocused();
  const foreground = useAppActive();
  const reduced = useReduceMotionEnabled();
  const animate = foreground && focused && !reduced;
  const saving = useSyncExternalStore(subscribeAvatarRenders, () =>
    avatarRender(environmentId, bot.id),
  );
  const completed = useSyncExternalStore(subscribeAvatarRenders, () =>
    avatarCompleted(environmentId, bot.id),
  );
  const animating = animationPreview(bot);
  const avatar = saving?.avatar ?? animating ?? bot.avatar;
  const assetHost = saving?.avatar ? saving.environmentId : environmentId;
  const status =
    knownStatus ?? portalStatus({ activity, request: null, offline: false, job: false });
  const avatarLabel = saving
    ? gt`Saving avatar…`
    : animating
      ? bot.avatarDraft?.animation?.stage === "saving"
        ? gt`Saving avatar…`
        : gt`Animating avatar…`
      : completed
        ? gt`Avatar updated`
        : null;
  const detail = portalStatusDetail(status, activity);
  const label =
    avatarLabel && (status === "idle" || status === "answering" || status === "job")
      ? avatarLabel
      : status === "idle"
        ? null
        : messages(portalStatusLabels[status]) +
          (detail ? " · " + messages(portalLabels[detail]) : "");
  const pose = portalClip(activity);
  const background = useAvatarImage(assetHost, avatar?.background);
  const art = portalArt[avatarCharacter(bot.avatarDescription, bot.name)];
  // A generated avatar plays its clip for the pose; the still stands in when paused or loading.
  const file = generatedAvatarFile(avatar, pose, animate);
  const generatedStill = useAvatarImage(assetHost, avatar?.still);
  const generatedPose = useAvatarImage(assetHost, file !== avatar?.still ? file : undefined);
  const source = avatar
    ? (generatedPose ?? generatedStill)
    : animate
      ? art[pose]
      : pose === "work"
        ? art.workStill
        : art.idleStill;
  const size = compact ? 58 : 98;
  // A design still being saved or animated is a preview, shown whole.
  const closeUp = useHeadshot(environmentId, bot, pose);
  const headshot = avatar === bot.avatar ? closeUp : null;
  const color =
    pose === "found"
      ? "#7affdc"
      : pose === "reply"
        ? "#ffa5df"
        : pose === "queue"
          ? "#ffd17a"
          : "#77ddff";
  const ring = statusColors[status];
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
          if (openBotSettingsPane?.({ environmentId, botId: bot.id })) return;
          const open = () => openBotEditorFromChat(navigation, { environmentId, botId: bot.id });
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
            boxShadow: "0 0 14px " + (ring ? ring + "88" : "#9075fe88") + ", 0 0 4px " + color,
          }}
        >
          <View
            style={
              ring
                ? {
                    position: "absolute",
                    inset: compact ? -3 : -4,
                    borderRadius: size,
                    borderWidth: compact ? 2 : 3,
                    borderColor: ring,
                  }
                : {
                    position: "absolute",
                    inset: -5,
                    borderRadius: size,
                    borderWidth: 1,
                    borderColor: "#ba9bff77",
                    borderLeftColor: color,
                    borderRightColor: color,
                  }
            }
          />
          <View
            style={{
              flex: 1,
              overflow: "hidden",
              borderRadius: size,
              opacity: status === "offline" ? 0.7 : 1,
            }}
          >
            <Image
              source={background ?? portalArt[avatarScenery(avatar?.description)]}
              style={{ position: "absolute", inset: 0 }}
            />
            <Image
              source={headshot === "measuring" ? null : source}
              transition={animate && (avatar || art === portalArt.capybara) ? 160 : 0}
              contentFit="contain"
              style={{
                position: "absolute",
                ...(headshot && headshot !== "measuring"
                  ? headshotLayout(headshot)
                  : { width: "90%", height: "90%", top: "8%", left: "5%" }),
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
      {label && (
        <View
          accessible
          accessibilityLiveRegion="polite"
          accessibilityLabel={label}
          style={{
            marginTop: 3,
            maxWidth: "90%",
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 11,
            paddingVertical: 2,
            backgroundColor: "#131d36",
            borderRadius: 15,
            borderWidth: 1,
            borderColor: (ring ?? color) + "99",
          }}
        >
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: ring ?? color }} />
          <Text
            numberOfLines={1}
            style={{ flexShrink: 1, fontSize: 12, lineHeight: 17, color: "#e0edff" }}
          >
            {label}
          </Text>
        </View>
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
