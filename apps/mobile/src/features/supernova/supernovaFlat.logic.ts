import type { ViewStyle } from "react-native";

import {
  flattenThemeColor,
  themeColorWithAlpha,
  type MobileThemeVariables,
} from "../../lib/mobileTheme";
import type { PaneRole } from "../../components/ui/Pane";
import { SUPERNOVA_STATUS_BANDS, type SupernovaStatusBandKind } from "./supernovaWorkspace.logic";

type Appearance = "light" | "dark";

export const SUPERNOVA_GUTTER = 16;

function tint(color: string, amount: number, surface: string) {
  return flattenThemeColor(themeColorWithAlpha(color, amount), surface);
}

const BAND_SURFACE = { dark: "#0b1122", light: "#eef2fb" } as const;
const BAND_TINT = 0.21;

/** Which band a section takes. Favorites borrows Working's amber, the color of its star. */
export function supernovaSectionBand(
  section: SupernovaStatusBandKind | "favorites",
  appearance: Appearance,
) {
  const band = SUPERNOVA_STATUS_BANDS[appearance][section === "favorites" ? "working" : section];
  return {
    // Opaque: the headers are sticky, so rows scroll behind them.
    fill: tint(band.accent, BAND_TINT, BAND_SURFACE[appearance]),
    dot: band.accent,
    // Light accents fall below AA on their own tint.
    ink: appearance === "dark" ? band.accent : band.badgeText,
  };
}

const ACTION_SURFACE = {
  dark: { pane: "#0d1324", accent: "#a9baff", muted: "#a5b3cf" },
  light: { pane: "#fafbff", accent: "#5440bd", muted: "#4f5d78" },
} as const;

export function supernovaSendColors(appearance: Appearance, disabled: boolean) {
  const { pane, accent, muted } = ACTION_SURFACE[appearance];
  return disabled
    ? { fill: tint(muted, 0.12, pane), icon: muted }
    : { fill: tint(accent, 0.26, pane), icon: accent };
}

const ACTION_TARGET = 44;

/** The regular action circle; font scaling must not grow it past its touch target. */
export function supernovaActionSize(scale: number) {
  return Math.min(ACTION_TARGET, Math.round(36 * scale));
}

/** A full-bleed, square row with a hairline under it, in place of a theme's rounded card. */
export function flatThreadRowAppearance(
  theme: MobileThemeVariables,
  options: {
    readonly sidebarPane: boolean;
    readonly selected: boolean;
    readonly separator: boolean;
  },
) {
  const surface = theme[options.sidebarPane ? "--color-drawer" : "--color-screen"];
  const backgroundColor = options.selected ? theme["--color-thread-selected"] : surface;
  const style: ViewStyle = {
    backgroundColor,
    borderRadius: 0,
    borderBottomWidth: options.separator ? 1 : 0,
    borderBottomColor: theme["--color-border"],
  };
  return {
    className: undefined,
    style,
    // The sidebar card pads itself; on a screen the row's content does.
    cardStyle: options.sidebarPane
      ? { ...style, paddingHorizontal: SUPERNOVA_GUTTER, paddingVertical: 10 }
      : style,
    swipeContainerStyle: { borderRadius: 0, overflow: "hidden" } satisfies ViewStyle,
    swipeBackgroundColor: surface,
    providerIconSurfaceColor: backgroundColor,
  };
}

export const SUPERNOVA_RIBBON_HEIGHT = 18;
export const SUPERNOVA_RIBBON_WIDTH = 400;

/**
 * The part of the ribbon a pane shows, in ribbon units. Beside a docked list the two panes each
 * draw their share, so the strands run on across the divider or hinge.
 */
export function supernovaRibbonSlice(input: {
  readonly role: PaneRole | null;
  readonly listWidth: number;
  readonly gap: number;
  readonly contentWidth: number;
}): { readonly x: number; readonly width: number } {
  const { role, listWidth, gap, contentWidth } = input;
  const total = listWidth + gap + contentWidth;
  if (listWidth <= 0 || contentWidth <= 0 || role === null || role === "inspector") {
    return { x: 0, width: SUPERNOVA_RIBBON_WIDTH };
  }
  const unit = SUPERNOVA_RIBBON_WIDTH / total;
  return role === "sidebar"
    ? { x: 0, width: listWidth * unit }
    : { x: (listWidth + gap) * unit, width: contentWidth * unit };
}

/**
 * How far a dock reaches past its composer: over the safe area, and past the readable column a
 * wide pane centers the composer in.
 */
export function supernovaDockBleed(input: {
  readonly insets: { readonly left: number; readonly right: number; readonly bottom: number };
  /** The pane's measured width; null before its first layout. */
  readonly paneWidth: number | null;
  readonly contentMaxWidth: number | undefined;
}) {
  const { insets, paneWidth, contentMaxWidth } = input;
  const available = (paneWidth ?? 0) - insets.left - insets.right;
  const margin =
    contentMaxWidth === undefined ? 0 : Math.max(0, Math.ceil((available - contentMaxWidth) / 2));
  return { left: insets.left + margin, right: insets.right + margin, bottom: insets.bottom };
}
