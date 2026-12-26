import { useState } from "react";
import { View } from "react-native";
import Svg, { Line, Polyline, Circle, Polygon } from "react-native-svg";
import { useGT } from "gt-react-native";
import type { HostPressure } from "@t3tools/contracts/resourceTelemetry";
import { formatBytes } from "@t3tools/shared/formatBytes";
import {
  activeCauses,
  type historyTrace,
} from "@t3tools/client-runtime/state/ultra-server-dashboard";
import { AppText as Text } from "../../../components/ui/AppText";

export function usePressureLabel(pressure: HostPressure | null, detail = false) {
  const gt = useGT();
  if (!pressure) return null;
  const labels = {
    disk: gt`Low disk space`,
    memory: gt`High memory pressure`,
    cpu: gt`CPU saturated`,
    io: gt`High disk I/O`,
  };
  const parts = activeCauses(pressure).map((kind) => labels[kind]);
  if (pressure.disk !== "none" && pressure.diskFreeBytes !== null) {
    parts.push(gt`${{ value: formatBytes(pressure.diskFreeBytes) }} free`);
    if (detail && pressure.diskRecoveryBytes != null)
      parts.push(
        gt`Free another ${{ value: formatBytes(pressure.diskRecoveryBytes) }} to clear this warning`,
      );
  }
  return parts.join(" · ") || null;
}

export function ServerHistoryChart(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string | null;
  readonly trace: ReturnType<typeof historyTrace> | null;
  readonly color: string;
  readonly cursor: number;
  readonly fraction: number | null;
  readonly onPick: (fraction: number) => void;
  readonly accessibilityLabel: string;
}) {
  const [width, setWidth] = useState(0);
  const gt = useGT();
  const trace = props.trace;
  const x = props.cursor * 300;
  return (
    <View accessible accessibilityLabel={props.accessibilityLabel} className="gap-1 py-2">
      <View className="flex-row items-center gap-3">
        <View className="w-[30%]">
          <Text className="text-xs text-foreground-muted">{props.label}</Text>
          <Text
            adjustsFontSizeToFit
            numberOfLines={1}
            className="font-t3-medium text-lg text-foreground"
          >
            {props.value}
          </Text>
        </View>
        {trace?.summary && (
          <View
            className="h-16 flex-1"
            onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
            onStartShouldSetResponder={() => true}
            onResponderGrant={(e) => {
              if (width) props.onPick(e.nativeEvent.locationX / width);
            }}
            onResponderMove={(e) => {
              if (width) props.onPick(e.nativeEvent.locationX / width);
            }}
          >
            <Svg
              pointerEvents="none"
              width="100%"
              height="100%"
              viewBox="0 0 300 68"
              preserveAspectRatio="none"
            >
              {[0, 34, 68].map((y) => (
                <Line key={y} x2={300} y1={y} y2={y} stroke="#888888" opacity={0.3} />
              ))}
              {trace.segments.map((points) => (
                <Polygon
                  key={points}
                  points={
                    points.split(",")[0] +
                    ",68 " +
                    points +
                    " " +
                    points.slice(points.lastIndexOf(" ") + 1).split(",")[0] +
                    ",68"
                  }
                  fill={props.color}
                  opacity={0.1}
                />
              ))}
              {trace.segments.map((points) => (
                <Polyline
                  key={points}
                  points={points.includes(" ") ? points : points + " " + points}
                  fill="none"
                  stroke={props.color}
                  strokeWidth={2}
                  strokeLinecap="round"
                />
              ))}
              {trace.warning !== null && (
                <Line
                  x2={300}
                  y1={68 * (1 - trace.warning / trace.max)}
                  y2={68 * (1 - trace.warning / trace.max)}
                  stroke={props.color}
                  strokeDasharray="5 4"
                />
              )}
              <Line x1={x} x2={x} y2={68} stroke="#888888" />
              {props.fraction !== null && (
                <Circle cx={x} cy={68 * (1 - props.fraction)} r={4} fill={props.color} />
              )}
            </Svg>
          </View>
        )}
      </View>
      {props.detail && <Text className="text-xs text-foreground-muted">{props.detail}</Text>}
      {trace?.warning != null && (
        <Text className="text-xs text-foreground-muted">
          {gt`Low disk space`} · {formatBytes(trace.warning)}
        </Text>
      )}
    </View>
  );
}
