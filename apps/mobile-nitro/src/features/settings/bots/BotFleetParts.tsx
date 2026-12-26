import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { BotFleetWindow } from "@t3tools/contracts/botFleet";
import { msg } from "gt-i18n";
import type { ReactNode } from "react";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import { Icon } from "../../../ui/Icon.tsx";
import { MenuOverlay, type MenuItem } from "../../../ui/MenuButton.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { SegmentedControl } from "../../../ui/SegmentedControl.tsx";
import { type Theme, useTheme } from "../../../ui/theme.ts";
import {
  BOT_FLEET_WINDOWS,
  botFleetWindowLabel,
  botRowStateLabel,
  type BotChartBar,
  type BotFleetRow,
  type BotRowState,
} from "./botFleetPresentation.logic.ts";
import { setBotFleetWindow, type BotFleetEnvironmentInfo } from "./botFleetState.ts";

export function botStateColor(theme: Theme, state: BotRowState): ColorValue {
  switch (state) {
    case "healthy":
      return theme.done;
    case "degraded":
      return theme.warning;
    case "blocked":
      return theme.danger;
    case "paused":
      return theme.merged;
    case "unknown":
    case "loading":
      return theme.tertiary;
  }
}

export function environmentSymbol(environment: BotFleetEnvironmentInfo | undefined): string {
  return MACHINE_SYMBOLS[
    resolveEnvironmentMachineKind(environment?.presentation.serverConfig ?? null)
  ];
}

/** Environment icons before a Bot's name: one per host, then a count past three. */
export function EnvironmentIcons(props: {
  readonly environments: readonly (BotFleetEnvironmentInfo | undefined)[];
}) {
  const theme = useTheme();
  const shown = props.environments.slice(0, 3);
  const extra = props.environments.length - shown.length;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
      {shown.map((environment, index) => (
        <Icon
          key={environment?.environmentId ?? index}
          name={environmentSymbol(environment)}
          size={16}
          color={environment?.connected === false ? theme.tertiary : theme.secondary}
        />
      ))}
      {extra > 0 ? (
        <Text fontSize={13} color={theme.secondary}>
          {`+${extra}`}
        </Text>
      ) : null}
    </View>
  );
}

export function FleetWindowPicker(props: { readonly window: BotFleetWindow }) {
  const m = useMessages();
  return (
    <SegmentedControl
      compact
      options={BOT_FLEET_WINDOWS.map((value) => ({
        value,
        label: botFleetWindowLabel(value, m),
      }))}
      selected={props.window}
      onSelect={setBotFleetWindow}
    />
  );
}

/** A padded block inside a grouped card. */
export function CardBody(props: { readonly children: ReactNode; readonly gap?: number }) {
  return (
    <View
      layout={{
        gap: props.gap ?? 10,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 16,
        paddingBottom: 16,
      }}
    >
      {props.children}
    </View>
  );
}

export function Dot(props: { readonly color: ColorValue; readonly size?: number }) {
  const size = props.size ?? 8;
  return (
    <View
      layout={{ width: size, height: size }}
      style={{ background: props.color, cornerRadius: size / 2 }}
    />
  );
}

/**
 * Flat stacked bars from real Fleet buckets. Space stays reserved while reads are pending so the
 * card does not jump when they land.
 */
export function RunActivityBars(props: {
  readonly bars: readonly BotChartBar[];
  readonly axisLabels: readonly { readonly index: number; readonly label: string }[];
  readonly height?: number;
  readonly placeholderCount?: number;
}) {
  const theme = useTheme();
  const height = props.height ?? 96;
  const peak = Math.max(1, ...props.bars.map((bar) => bar.total));
  const columns =
    props.bars.length > 0
      ? props.bars
      : Array.from({ length: props.placeholderCount ?? 7 }, (_, index) => ({
          index,
          start: "",
          completed: 0,
          problems: 0,
          stopped: 0,
          total: 0,
        }));
  const gap = columns.length > 14 ? 2 : 4;
  return (
    <View layout={{ gap: 6 }}>
      <View layout={{ height, flexDirection: "row", alignItems: "flex-end", gap }}>
        {columns.map((bar) => {
          const scale = (value: number) => (value / peak) * (height - 2);
          return (
            <View key={bar.index} layout={{ flex: 1, height, justifyContent: "flex-end" }}>
              {bar.problems > 0 ? (
                <View
                  layout={{ height: Math.max(2, scale(bar.problems)) }}
                  style={{ background: theme.danger, cornerRadius: 2 }}
                />
              ) : null}
              {bar.stopped > 0 ? (
                <View
                  layout={{ height: Math.max(2, scale(bar.stopped)) }}
                  style={{ background: theme.tertiary, cornerRadius: 2 }}
                />
              ) : null}
              {bar.completed > 0 ? (
                <View
                  layout={{ height: Math.max(2, scale(bar.completed)) }}
                  style={{ background: theme.done, cornerRadius: 2 }}
                />
              ) : null}
              <View layout={{ height: 2 }} style={{ background: theme.separator }} />
            </View>
          );
        })}
      </View>
      {props.axisLabels.length > 0 ? (
        <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
          {props.axisLabels.map((axis) => (
            <Text key={axis.index} fontSize={12} color={theme.muted}>
              {axis.label}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function RunActivityLegend(props: { readonly problems: number; readonly stopped: number }) {
  const theme = useTheme();
  const m = useMessages();
  const item = (color: ColorValue, label: string) => (
    <View key={label} layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <Dot color={color} />
      <Text fontSize={13} color={theme.secondary}>
        {label}
      </Text>
    </View>
  );
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 14 }}>
      {item(theme.done, m(msg({ context: "Bot run chart legend" })`Completed`))}
      {props.problems > 0
        ? item(theme.danger, m(msg({ context: "Bot run chart legend" })`Problems`))
        : null}
      {props.stopped > 0
        ? item(theme.tertiary, m(msg({ context: "Bot run chart legend" })`Stopped`))
        : null}
    </View>
  );
}

/** One flat bar split by health state, the compact form of the Fleet health ring. */
export function HealthBar(props: {
  readonly segments: readonly { readonly state: BotRowState; readonly count: number }[];
}) {
  const theme = useTheme();
  const shown = props.segments.filter((segment) => segment.count > 0);
  return (
    <View
      layout={{
        height: 10,
        flexDirection: "row",
        gap: shown.length > 1 ? 2 : 0,
        overflow: "hidden",
      }}
      style={{ background: theme.subtle, cornerRadius: 5 }}
    >
      {shown.map((segment) => (
        <View
          key={segment.state}
          layout={{ flex: segment.count }}
          style={{ background: botStateColor(theme, segment.state) }}
        />
      ))}
    </View>
  );
}

/** One logical Bot: environment icons before its name, its health, and why. */
export function BotRowLine(props: {
  readonly row: BotFleetRow;
  readonly environments: readonly BotFleetEnvironmentInfo[];
  readonly detail: string | null;
  /** A quieter third line, such as when the Bot last succeeded. */
  readonly meta?: string | null;
  /** The row's one contextual action, beside the row so a tap on it never opens the Bot. */
  readonly action?: { readonly label: string; readonly onPress: () => void } | null;
  /** The detail already names the state (a waiting run), so it takes this color instead. */
  readonly detailColor?: string;
  /** A star beside the row that pins the Bot to the Fleet's Pinned group and the composer. */
  readonly pin?: { readonly pinned: boolean; readonly onToggle: () => void };
  /** Absent when the row has nothing to open; its `action` still works. */
  readonly onPress: (() => void) | undefined;
  /** A long-press menu; a tap still calls `onPress`. */
  readonly menu?: {
    readonly items: readonly MenuItem[];
    readonly onSelect: (id: string) => void;
  };
}) {
  const theme = useTheme();
  const m = useMessages();
  const byId = new Map(props.environments.map((entry) => [entry.environmentId, entry]));
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 60,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 11,
        paddingBottom: 11,
      }}
    >
      <View layout={{ flex: 1, gap: 3 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <EnvironmentIcons environments={props.row.environmentIds.map((id) => byId.get(id))} />
          <Text
            fontSize={17}
            fontWeight="medium"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1 }}
          >
            {props.row.name}
          </Text>
        </View>
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
          {props.detailColor !== undefined && props.detail !== null ? (
            <Text fontSize={14} color={props.detailColor} numberOfLines={2} layout={{ flex: 1 }}>
              {props.detail}
            </Text>
          ) : (
            <>
              <Text fontSize={14} color={botStateColor(theme, props.row.state)}>
                {botRowStateLabel(props.row.state, m)}
              </Text>
              {props.detail === null ? null : (
                <Text fontSize={14} color={theme.secondary} numberOfLines={2} layout={{ flex: 1 }}>
                  {`· ${props.detail}`}
                </Text>
              )}
            </>
          )}
        </View>
        {props.meta === undefined || props.meta === null ? null : (
          <Text fontSize={13} color={theme.muted} numberOfLines={1}>
            {props.meta}
          </Text>
        )}
      </View>
      {props.onPress !== undefined && (props.action === undefined || props.action === null) ? (
        <Icon name="chevron.right" size={14} color={theme.chevron} />
      ) : null}
      {props.menu === undefined ? null : (
        <MenuOverlay
          items={props.menu.items}
          onSelect={props.menu.onSelect}
          {...(props.onPress === undefined ? {} : { onPress: props.onPress })}
          accessibilityTitle={props.row.name}
        />
      )}
    </View>
  );
  const line = botRowLineBody(props, content, theme);
  const pin = props.pin;
  if (pin === undefined) return line;
  return (
    <View layout={{ flexDirection: "row", alignItems: "center" }}>
      <View layout={{ flex: 1 }}>{line}</View>
      <Pressable
        onPress={pin.onToggle}
        layout={{ minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" }}
      >
        <Icon
          name={pin.pinned ? "star.fill" : "star"}
          size={14}
          color={pin.pinned ? theme.primaryText : theme.secondary}
        />
      </Pressable>
    </View>
  );
}

function botRowLineBody(
  props: Pick<Parameters<typeof BotRowLine>[0], "action" | "menu" | "onPress">,
  content: ReactNode,
  theme: Theme,
) {
  const action = props.action ?? null;
  if (action !== null && props.menu === undefined)
    return (
      <View layout={{ flexDirection: "row", alignItems: "center" }}>
        {props.onPress === undefined ? (
          <View layout={{ flex: 1 }}>{content}</View>
        ) : (
          <Pressable onPress={props.onPress} layout={{ flex: 1 }}>
            {content}
          </Pressable>
        )}
        <Pressable
          onPress={action.onPress}
          layout={{ minHeight: 44, justifyContent: "center", paddingLeft: 4, paddingRight: 18 }}
        >
          <Text fontSize={15} fontWeight="medium" color={theme.primaryText}>
            {action.label}
          </Text>
        </Pressable>
      </View>
    );
  // The menu's overlay takes the tap itself, so the row must not also be pressable.
  return props.menu === undefined && props.onPress !== undefined ? (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  ) : (
    content
  );
}
