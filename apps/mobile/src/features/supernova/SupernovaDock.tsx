import { View } from "react-native";

export interface SupernovaDockBleed {
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
}

/**
 * The flat surface behind a composer pinned to the bottom of its pane. The composer itself stays
 * inside the safe area; `bleed` is how far the surface reaches past it to the pane's edges.
 */
export function SupernovaDock(props: {
  readonly bleed: SupernovaDockBleed;
  readonly tone?: "warning" | undefined;
}) {
  return (
    <View
      pointerEvents="none"
      className="absolute border-t border-border bg-card"
      style={{
        top: 0,
        left: -props.bleed.left,
        right: -props.bleed.right,
        bottom: -props.bleed.bottom,
      }}
    >
      {props.tone === "warning" ? <View className="absolute inset-0 bg-warning" /> : null}
    </View>
  );
}
