import type {
  BotConfigurationHost,
  BotConfigurationIds,
} from "@t3tools/client-runtime/bot-configuration";
import { BOT_CONFIG_PATCH_VERSION } from "@t3tools/contracts/botFleet";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import type { MessageResolver } from "../../../i18n/messages.ts";
import { randomUUID } from "../../../platform/native.ts";
import { Icon } from "../../../ui/Icon.tsx";
import { MenuOverlay, type MenuItem } from "../../../ui/MenuButton.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { useTheme } from "../../../ui/theme.ts";

export const botConfigureIds: BotConfigurationIds = {
  newGroupId: () => randomUUID(),
  newOperationId: () => randomUUID(),
};

/** Why an installation cannot be edited from here, or null when it can. */
export function botHostBlockText(
  host: BotConfigurationHost,
  resolve: MessageResolver,
): string | null {
  if (
    host.revision === undefined ||
    host.configPatchVersion === undefined ||
    host.configPatchVersion < BOT_CONFIG_PATCH_VERSION
  )
    return resolve(msg("Update this environment to edit from here"));
  switch (host.status) {
    case "ready":
      return null;
    case "stale":
      return resolve(msg("Reconnecting · showing saved values"));
    case "offline":
      return resolve(msg("Offline · showing saved values"));
    case "denied":
      return resolve(msg("View only"));
  }
}

/** A labelled value on two lines with an optional note under it; tappable when `onPress` is set. */
export function BotValueRow(props: {
  readonly title: string;
  readonly value: string;
  readonly note?: string | null;
  readonly noteColor?: ColorValue;
  readonly marked?: boolean;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly chevron?: boolean;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 56,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      {props.leading}
      <View layout={{ flex: 1, gap: 3 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            fontSize={17}
            color={disabled ? theme.tertiary : theme.foreground}
            numberOfLines={0}
            layout={{ flexShrink: 1 }}
          >
            {props.title}
          </Text>
          {props.marked === true ? (
            <View
              layout={{ width: 7, height: 7 }}
              style={{ background: theme.primaryText, cornerRadius: 3.5 }}
            />
          ) : null}
        </View>
        <Text fontSize={15} color={disabled ? theme.tertiary : theme.secondary} numberOfLines={3}>
          {props.value}
        </Text>
        {props.note == null ? null : (
          <Text fontSize={13} color={props.noteColor ?? theme.muted} numberOfLines={0}>
            {props.note}
          </Text>
        )}
      </View>
      {props.trailing}
      {props.chevron === true && !disabled ? (
        <Icon name="chevron.right" size={14} color={theme.chevron} />
      ) : null}
    </View>
  );
  return props.onPress === undefined || disabled ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  );
}

/** A row whose value opens a native menu of choices. */
export function BotMenuRow(props: {
  readonly title: string;
  readonly value: string;
  readonly items: readonly MenuItem[];
  readonly disabled?: boolean;
  readonly onSelect: (id: string) => void;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 18,
        paddingRight: 18,
      }}
    >
      <Text
        fontSize={17}
        color={disabled ? theme.tertiary : theme.foreground}
        numberOfLines={0}
        layout={{ flex: 1 }}
      >
        {props.title}
      </Text>
      <Text fontSize={16} color={theme.secondary} numberOfLines={2} layout={{ flexShrink: 1 }}>
        {props.value}
      </Text>
      <Icon name="chevron.up.chevron.down" size={13} color={theme.chevron} />
      {disabled ? null : (
        <MenuOverlay
          items={props.items}
          onSelect={props.onSelect}
          accessibilityTitle={props.title}
        />
      )}
    </View>
  );
}
