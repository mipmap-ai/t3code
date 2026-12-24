import { memo, useId } from "react";
import { Platform, View } from "react-native";
import Svg, { Defs, LinearGradient, Path, Stop } from "react-native-svg";

import { usePaneRole } from "../../components/ui/Pane";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/adaptive-workspace-context";
import { cn } from "../../lib/cn";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { SUPERNOVA_RIBBON_HEIGHT, supernovaRibbonSlice } from "./supernovaFlat.logic";
import { useSupernovaFlat } from "./useSupernovaFlat";

const COLORS = {
  dark: {
    cyan: "#74e4ff",
    accent: "#a9baff",
    violet: "#c4a7ff",
    flare: "#ec92bf",
    amber: "#ffae89",
  },
  light: {
    cyan: "#006687",
    accent: "#5440bd",
    violet: "#6844b6",
    flare: "#ad73df",
    amber: "#9a461f",
  },
} as const;

const STRANDS = [
  {
    colors: ["cyan", "accent", "violet"],
    line: "M0 9C60 3 120 2 190 7S330 15 400 9",
    underside: "L400 11C330 18 260 13 190 9.5S60 6 0 9Z",
  },
  {
    colors: ["accent", "violet", "flare"],
    line: "M0 10C80 16 150 15 220 9S340 3 400 8",
    underside: "L400 10C340 6 285 7 220 12S80 19 0 10Z",
  },
  {
    colors: ["violet", "flare", "amber"],
    line: "M0 9.5C90 8 130 12 205 11.5S320 6 400 9",
    underside: "L400 9.6C320 9 270 14 205 14S90 11 0 9.5Z",
  },
] as const;

/** The flat strands under a Supernova header; draws nothing in other themes. */
export const SupernovaRibbon = memo(function SupernovaRibbon() {
  const { themeId, themeAppearance } = useAppearancePreferences();
  const role = usePaneRole();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const idPrefix = useId().replaceAll(":", "");
  if (themeId !== "supernova") return null;

  const colors = COLORS[themeAppearance];
  // UIKit sizes the iOS columns itself, and a medium window floats its list over the page.
  const docked =
    Platform.OS === "android" && layout.variant === "expanded" && panes.primarySidebarVisible;
  const slice = supernovaRibbonSlice({
    role,
    listWidth: docked ? (layout.listPaneWidth ?? 0) : 0,
    gap: layout.listPaneGap ?? 0,
    contentWidth: panes.contentPaneWidth,
  });
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      pointerEvents="none"
      className="border-b border-border"
      style={{ height: SUPERNOVA_RIBBON_HEIGHT, overflow: "hidden" }}
    >
      <Svg
        width="100%"
        height={SUPERNOVA_RIBBON_HEIGHT}
        viewBox={`${slice.x} 0 ${slice.width} ${SUPERNOVA_RIBBON_HEIGHT}`}
        preserveAspectRatio="none"
      >
        <Defs>
          {STRANDS.map((strand, index) => (
            <LinearGradient
              key={strand.line}
              id={`${idPrefix}-ribbon-${index}`}
              gradientUnits="userSpaceOnUse"
              x1="0"
              y1="0"
              x2="400"
              y2="0"
            >
              <Stop offset="0" stopColor={colors[strand.colors[0]]} />
              <Stop offset="0.5" stopColor={colors[strand.colors[1]]} />
              <Stop offset="1" stopColor={colors[strand.colors[2]]} />
            </LinearGradient>
          ))}
        </Defs>
        {STRANDS.map((strand, index) => (
          <Path
            key={strand.underside}
            d={strand.line + strand.underside}
            fill={`url(#${idPrefix}-ribbon-${index})`}
            fillOpacity={0.5}
          />
        ))}
        {STRANDS.map((strand, index) => (
          <Path
            key={strand.line}
            d={strand.line}
            fill="none"
            stroke={`url(#${idPrefix}-ribbon-${index})`}
            strokeWidth={1.25}
          />
        ))}
      </Svg>
    </View>
  );
});

/**
 * The ribbon where a screen's body runs under the iOS bar: it closes off the bar's area so content
 * scrolls away beneath the strands instead of showing again above them.
 */
export function SupernovaBarRibbon(props: {
  readonly barHeight: number;
  readonly surface?: "screen" | "drawer";
}) {
  if (!useSupernovaFlat()) return null;
  return (
    <View
      pointerEvents="none"
      className={cn(
        "absolute inset-x-0 top-0 justify-end",
        props.surface === "drawer" ? "bg-drawer" : "bg-screen",
      )}
      style={{ height: props.barHeight + SUPERNOVA_RIBBON_HEIGHT }}
    >
      <SupernovaRibbon />
    </View>
  );
}
