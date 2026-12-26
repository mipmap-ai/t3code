import {
  botEmptyLabels,
  type BotChoice,
  type BotChoiceGroup,
} from "@t3tools/client-runtime/bot-editor";
import type { PreferredBotChoiceGroup } from "@t3tools/client-runtime/bot-preferences";
import { avatarCharacter } from "@t3tools/client-runtime/bot-portal";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { Image } from "expo-image";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { useAvatarImage } from "./BotPortal";
import { portalArt } from "./botPortalArt";

/** A Bot's portrait: its generated still when it has one, otherwise its stock character. */
export function BotThumb({
  environmentId,
  bot,
  size = 24,
}: {
  environmentId: EnvironmentId;
  bot: Pick<UltraBot, "name" | "avatarDescription" | "avatar">;
  size?: number;
}) {
  const still = useAvatarImage(environmentId, bot.avatar?.still);
  return (
    <Image
      source={still ?? portalArt[avatarCharacter(bot.avatarDescription, bot.name)].idleStill}
      contentFit="cover"
      style={{ width: size, height: size, borderRadius: size / 2 }}
    />
  );
}

/** The host name, marked with a globe when it is not this composer's own machine. */
export function botHostLabel(choice: Pick<BotChoice, "environment" | "remote">) {
  return (choice.remote ? "🌐 " : "") + choice.environment;
}

export function BotChoiceList({
  groups,
  selectedKey,
  empty,
  onChoose,
  onTogglePin,
  heading = true,
}: {
  groups: readonly (BotChoiceGroup | PreferredBotChoiceGroup)[];
  selectedKey: string | undefined;
  empty: keyof typeof botEmptyLabels | null;
  onChoose: (choice: BotChoice) => void;
  /** Shows a star on each row that pins the Bot to the top of the list. */
  onTogglePin?: (logicalBotId: string) => void;
  /** Off when a surrounding menu titles the section itself. */
  heading?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <>
      {heading && (
        <Text className="px-3 pt-2 text-xs font-medium text-foreground-muted">{gt`Bots`}</Text>
      )}
      {groups.map((group) => {
        const c = group.primary;
        const pinned = "pinned" in group && group.pinned;
        return (
          <View key={group.logicalBotId}>
            <View className="flex-row items-center">
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: selectedKey === c.key, disabled: !c.project }}
                disabled={!c.project}
                className="min-h-11 flex-1 flex-row items-center gap-2 px-3"
                onPress={() => onChoose(c)}
              >
                <BotThumb environmentId={c.environmentId} bot={c.bot} />
                <View className="min-w-0 flex-1">
                  <Text className="text-sm text-foreground" numberOfLines={1}>
                    {c.bot.name}
                  </Text>
                  <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                    {botHostLabel(c) + " · " + (c.project ?? gt`Bot or project unavailable`)}
                  </Text>
                </View>
                {selectedKey === c.key && <Text className="text-sm text-foreground">✓</Text>}
              </Pressable>
              {onTogglePin && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    pinned ? gt`Unpin ${{ name: c.bot.name }}` : gt`Pin ${{ name: c.bot.name }}`
                  }
                  accessibilityState={{ selected: pinned }}
                  className="min-h-11 min-w-11 items-center justify-center"
                  onPress={() => onTogglePin(group.logicalBotId)}
                >
                  <Text
                    className={
                      pinned
                        ? "text-base text-warning-foreground"
                        : "text-base text-foreground-muted"
                    }
                  >
                    {pinned ? "★" : "☆"}
                  </Text>
                </Pressable>
              )}
            </View>
            {group.installations.length > 1 && (
              <View
                accessibilityLabel={gt`Choose a host for ${{ name: c.bot.name }}`}
                className="flex-row flex-wrap gap-1.5 pb-2 pl-11 pr-3"
              >
                {group.installations.map((install) => (
                  <Pressable
                    key={install.key}
                    accessibilityRole="button"
                    accessibilityState={{ selected: selectedKey === install.key }}
                    disabled={!install.project}
                    className={
                      "min-h-8 justify-center rounded-full border px-3 " +
                      (selectedKey === install.key ? "border-foreground" : "border-border")
                    }
                    onPress={() => onChoose(install)}
                  >
                    <Text className="text-xs text-foreground">{botHostLabel(install)}</Text>
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        );
      })}
      {empty && (
        <Text className="px-3 py-2 text-xs text-foreground-muted">{m(botEmptyLabels[empty])}</Text>
      )}
    </>
  );
}
