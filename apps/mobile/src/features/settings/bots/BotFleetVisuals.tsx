import { botColor } from "@t3tools/client-runtime/bot-editor";
import type { BotFleetWindow } from "@t3tools/contracts/botFleet";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import Svg, { Circle, G, Line, Rect, Text as SvgText } from "react-native-svg";
import { useResolveClassNames } from "uniwind";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import {
  BOT_DISPLAY_STATUSES,
  botDisplayStatusLabels,
  botFleetChartLabelIndices,
  botFleetChartScale,
  formatBotFleetBucket,
  type BotDisplayStatus,
  type BotFleetChartBucket,
} from "./botFleetPresentation";

const colorOf = (
  style: ReturnType<typeof useResolveClassNames>,
  key: "color" | "backgroundColor",
) => String((StyleSheet.flatten(style) as Record<string, unknown>)[key] ?? "transparent");

export interface BotPalette {
  readonly status: Record<BotDisplayStatus, string>;
  readonly completed: string;
  readonly problem: string;
  readonly stopped: string;
  readonly grid: string;
  readonly axis: string;
  readonly track: string;
}

/** Colours for what is drawn rather than styled. Health hues have no theme token of their own. */
export function useBotPalette(): BotPalette {
  const { colorScheme } = useControlTheme();
  const dark = colorScheme === "dark";
  const warning = colorOf(useResolveClassNames("text-warning-foreground"), "color");
  const danger = colorOf(useResolveClassNames("text-danger-foreground"), "color");
  const muted = colorOf(useResolveClassNames("text-foreground-muted"), "color");
  const primary = colorOf(useResolveClassNames("text-primary"), "color");
  const grid = colorOf(useResolveClassNames("bg-border-subtle"), "backgroundColor");
  const track = colorOf(useResolveClassNames("bg-subtle-strong"), "backgroundColor");
  const healthy = dark ? "#80d8ae" : "#1f8a5b";
  return {
    status: {
      healthy,
      degraded: warning,
      blocked: danger,
      unknown: muted,
      paused: dark ? "#c4a7ff" : "#7552c9",
      loading: muted,
    },
    completed: primary,
    problem: danger,
    stopped: muted,
    grid,
    axis: muted,
    track,
  };
}

export function BotMark(props: { readonly botId: string; readonly size?: number }) {
  const size = props.size ?? 36;
  return (
    <View
      accessible={false}
      className="items-center justify-center"
      style={{
        width: size,
        height: size,
        borderRadius: Platform.OS === "android" ? size / 2 : size * 0.28,
        backgroundColor: botColor(props.botId),
      }}
    >
      <SymbolView name="robot" size={Math.round(size * 0.6)} tintColor="#ffffff" />
    </View>
  );
}

export function BotStatusLabel(props: {
  readonly status: BotDisplayStatus;
  readonly palette: BotPalette;
}) {
  const m = useMessages();
  return (
    <Text
      textRole="footnote"
      className="font-t3-medium"
      style={{ color: props.palette.status[props.status] }}
    >
      {m(botDisplayStatusLabels[props.status])}
    </Text>
  );
}

/** A host's machine icon before its name, the way every Bots page names an environment. */
export function BotHostName(props: {
  readonly kind: EnvironmentMachineKind;
  readonly label: string;
  readonly muted?: boolean;
}) {
  return (
    <View className="min-w-0 shrink flex-row items-center gap-1">
      <EnvironmentMachineSymbol
        kind={props.kind}
        size={13}
        tintColorClassName={
          Platform.OS === "android" ? "accent-primary" : "accent-foreground-muted"
        }
      />
      <Text
        textRole="footnote"
        className={
          props.muted === false ? "shrink text-foreground" : "shrink text-foreground-muted"
        }
        numberOfLines={1}
      >
        {props.label}
      </Text>
    </View>
  );
}

function ringArcs(counts: Record<BotDisplayStatus, number>, total: number, circumference: number) {
  const arcs: { status: BotDisplayStatus; length: number; offset: number }[] = [];
  let offset = 0;
  for (const status of BOT_DISPLAY_STATUSES) {
    if (counts[status] === 0 || total === 0) continue;
    const length = (counts[status] / total) * circumference;
    arcs.push({ status, length, offset });
    offset += length;
  }
  return arcs;
}

const RING = 96;
const RING_STROKE = 11;

/** Flat ring of Bot statuses with the Bot count inside; each logical Bot counts once. */
export function BotHealthRing(props: {
  readonly counts: Record<BotDisplayStatus, number>;
  readonly total: number;
  readonly palette: BotPalette;
}) {
  const gt = useGT();
  const radius = (RING - RING_STROKE) / 2;
  const circumference = 2 * Math.PI * radius;
  const arcs = ringArcs(props.counts, props.total, circumference);
  return (
    <View
      accessible
      accessibilityLabel={gt`${{ count: props.total }} Bots`}
      style={{ width: RING, height: RING }}
      className="items-center justify-center"
    >
      <Svg width={RING} height={RING} style={StyleSheet.absoluteFill}>
        <Circle
          cx={RING / 2}
          cy={RING / 2}
          r={radius}
          stroke={props.palette.track}
          strokeWidth={RING_STROKE}
          fill="none"
        />
        {arcs.map((arc) => (
          <Circle
            key={arc.status}
            cx={RING / 2}
            cy={RING / 2}
            r={radius}
            stroke={props.palette.status[arc.status]}
            strokeWidth={RING_STROKE}
            fill="none"
            strokeDasharray={`${arc.length} ${circumference - arc.length}`}
            strokeDashoffset={-arc.offset}
            transform={`rotate(-90 ${RING / 2} ${RING / 2})`}
          />
        ))}
      </Svg>
      <Text className="font-t3-medium text-2xl text-foreground" numberOfLines={1}>
        {props.total}
      </Text>
      <Text textRole="caption" className="-mt-1 text-foreground-muted">
        {gt({ context: "unit under a count of Bots" })`Bots`}
      </Text>
    </View>
  );
}

export const BOT_FLEET_CHART_HEIGHT = 132;
const AXIS_WIDTH = 26;
const LABEL_HEIGHT = 18;

/**
 * Flat stacked bars of runs per bucket on the Fleet timeline: completed, then stopped, then
 * problems on top. Tapping a bar selects it; the caption owns the readout.
 */
export function BotFleetChart(props: {
  readonly buckets: readonly BotFleetChartBucket[];
  readonly window: BotFleetWindow;
  readonly timeZone: string;
  readonly selected: number | null;
  readonly onSelect: (index: number | null) => void;
  readonly palette: BotPalette;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [width, setWidth] = useState(0);
  const max = botFleetChartScale(props.buckets);
  const plotHeight = BOT_FLEET_CHART_HEIGHT - LABEL_HEIGHT;
  const plotWidth = Math.max(0, width - AXIS_WIDTH);
  const count = props.buckets.length;
  const slot = count > 0 ? plotWidth / count : 0;
  const barWidth = Math.max(2, Math.min(slot * 0.62, 22));
  const y = (value: number) => plotHeight - (plotHeight - 4) * (value / max);
  const labels = botFleetChartLabelIndices(count);
  const label = (start: string) =>
    formatBotFleetBucket(start, props.window, props.timeZone, locale);
  return (
    <View
      style={{ height: BOT_FLEET_CHART_HEIGHT }}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {width > 0 ? (
        <Svg width={width} height={BOT_FLEET_CHART_HEIGHT} pointerEvents="none">
          {[0, 1, 2, 3, 4].map((step) => {
            const value = (max / 4) * step;
            return (
              <Line
                key={step}
                x1={AXIS_WIDTH}
                x2={width}
                y1={y(value)}
                y2={y(value)}
                stroke={props.palette.grid}
                strokeWidth={StyleSheet.hairlineWidth * (step === 0 ? 2 : 1)}
              />
            );
          })}
          {[0, 2, 4].map((step) => (
            <SvgText
              key={step}
              x={AXIS_WIDTH - 6}
              y={y((max / 4) * step) + 4}
              fontSize={10.5}
              fill={props.palette.axis}
              textAnchor="end"
            >
              {String((max / 4) * step)}
            </SvgText>
          ))}
          {props.buckets.map((bucket) => {
            const x = AXIS_WIDTH + bucket.index * slot + (slot - barWidth) / 2;
            const dim = props.selected !== null && props.selected !== bucket.index;
            let base = 0;
            const segments = (
              [
                ["completed", bucket.completed, props.palette.completed],
                ["stopped", bucket.stopped, props.palette.stopped],
                ["problems", bucket.problems, props.palette.problem],
              ] as const
            ).flatMap(([key, value, color]) => {
              if (value === 0) return [];
              const top = y(base + value);
              const height = Math.max(1, y(base) - top - (base > 0 ? 1 : 0));
              base += value;
              return [
                <Rect
                  key={key}
                  x={x}
                  y={top}
                  width={barWidth}
                  height={height}
                  rx={Math.min(2, barWidth / 4)}
                  fill={color}
                  opacity={dim ? 0.35 : 1}
                />,
              ];
            });
            return <G key={bucket.index}>{segments}</G>;
          })}
          {props.buckets.map((bucket) =>
            labels.has(bucket.index) ? (
              <SvgText
                key={`label-${bucket.index}`}
                x={AXIS_WIDTH + bucket.index * slot + slot / 2}
                y={BOT_FLEET_CHART_HEIGHT - 4}
                fontSize={10.5}
                fill={props.palette.axis}
                textAnchor={
                  bucket.index === 0 && count > 7
                    ? "start"
                    : bucket.index === count - 1 && count > 7
                      ? "end"
                      : "middle"
                }
              >
                {label(bucket.start)}
              </SvgText>
            ) : null,
          )}
        </Svg>
      ) : null}
      <View
        className="absolute bottom-0 top-0 flex-row"
        style={{ left: AXIS_WIDTH, right: 0, bottom: LABEL_HEIGHT }}
      >
        {props.buckets.map((bucket) => (
          <Pressable
            key={bucket.index}
            accessibilityRole="button"
            accessibilityState={{ selected: props.selected === bucket.index }}
            accessibilityLabel={gt`${{ time: label(bucket.start) }}: ${{ runs: bucket.total }} runs, ${{ problems: bucket.problems }} with problems`}
            onPress={() => props.onSelect(props.selected === bucket.index ? null : bucket.index)}
            className="h-full flex-1"
          />
        ))}
      </View>
    </View>
  );
}

/** Keeps the chart's space while its first read is in flight, so nothing jumps when it lands. */
export function BotFleetChartPlaceholder(props: { readonly palette: BotPalette }) {
  const gt = useGT();
  return (
    <View
      style={{
        height: BOT_FLEET_CHART_HEIGHT,
        paddingBottom: LABEL_HEIGHT,
        paddingLeft: AXIS_WIDTH,
      }}
      accessible
      accessibilityLabel={gt`Loading run activity`}
    >
      <View className="flex-1 justify-between">
        {[0, 1, 2, 3, 4].map((step) => (
          <View
            key={step}
            style={{ height: StyleSheet.hairlineWidth, backgroundColor: props.palette.grid }}
          />
        ))}
      </View>
      <View className="absolute inset-0 items-center justify-center">
        <Text textRole="footnote" className="text-foreground-muted">
          {gt`Loading run activity…`}
        </Text>
      </View>
    </View>
  );
}
