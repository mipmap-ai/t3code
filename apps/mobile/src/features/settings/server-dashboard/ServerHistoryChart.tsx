import { View } from "react-native";

import { cn } from "../../../lib/cn";
import { AppText as Text } from "../../../components/ui/AppText";
import type { ChartSeries } from "./server-dashboard.logic";

/** A peak-per-slot bar strip. Bars are plain views: no SVG, no animation, cheap to redraw. */
export function ServerHistoryChart(props: {
  readonly label: string;
  readonly value: string;
  readonly detail: string | null;
  readonly series: ChartSeries | null;
  readonly barClassName: string;
  readonly accessibilityLabel: string;
}) {
  return (
    <View
      accessible
      accessibilityLabel={props.accessibilityLabel}
      className="min-w-0 flex-1 gap-1 rounded-2xl bg-grouped-card p-3"
    >
      <Text numberOfLines={1} className="text-xs text-foreground-muted">
        {props.label}
      </Text>
      <Text numberOfLines={1} className="font-t3-medium text-xl text-foreground">
        {props.value}
      </Text>
      <View
        className="h-12 flex-row items-end gap-px"
        importantForAccessibility="no-hide-descendants"
      >
        {(props.series?.bars ?? []).map((bar, index) => (
          <View
            // oxlint-disable-next-line react/no-array-index-key -- each bar is a fixed time slot
            key={index}
            className={cn(
              "flex-1 rounded-sm",
              bar === null ? "bg-transparent" : props.barClassName,
            )}
            style={{ height: bar === null ? 0 : `${Math.max(4, Math.round(bar * 100))}%` }}
          />
        ))}
      </View>
      {props.detail === null ? null : (
        <Text numberOfLines={1} className="text-xs text-foreground-muted">
          {props.detail}
        </Text>
      )}
    </View>
  );
}
