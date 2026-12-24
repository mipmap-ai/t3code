import type { ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { SUPERNOVA_GUTTER, supernovaSectionBand } from "./supernovaFlat.logic";
import type { SupernovaStatusBandKind } from "./supernovaWorkspace.logic";

const LAYOUT = {
  // The band is its own touch target: Android drops hitSlop outside the list cell.
  minHeight: 44,
  flexDirection: "row",
  alignItems: "center",
  gap: 8,
  paddingHorizontal: SUPERNOVA_GUTTER,
} as const;

function BandContent(props: {
  readonly ink: string;
  readonly label: ReactNode;
  readonly count: number;
}) {
  return (
    <>
      <Text
        className="shrink text-sm font-t3-semibold"
        numberOfLines={1}
        style={{ color: props.ink }}
      >
        {props.label}
      </Text>
      <Text
        className="flex-1 text-sm font-t3-semibold tabular-nums"
        numberOfLines={1}
        style={{ color: props.ink }}
      >
        {props.count}
      </Text>
    </>
  );
}

/** A section header as a flat tinted wall, edge to edge. */
export function SupernovaSectionBand(props: {
  readonly kind: SupernovaStatusBandKind;
  readonly label: string;
  readonly count: number;
  readonly accessibilityLabel: string;
  readonly accessibilityHint: string;
  readonly disabled?: boolean | undefined;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}) {
  const band = supernovaSectionBand(props.kind, useAppearancePreferences().themeAppearance);
  return (
    <Pressable
      accessibilityHint={props.accessibilityHint}
      accessibilityLabel={props.accessibilityLabel}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled, expanded: props.expanded }}
      disabled={props.disabled}
      onPress={props.onToggle}
      style={{ ...LAYOUT, backgroundColor: band.fill }}
    >
      {({ pressed }) => (
        // Fading the contents alone keeps rows behind a sticky band from showing through.
        <View
          className="flex-1 flex-row items-center"
          style={{ gap: LAYOUT.gap, opacity: pressed ? 0.6 : 1 }}
        >
          <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: band.dot }} />
          <BandContent ink={band.ink} label={props.label} count={props.count} />
          <SymbolView
            name="chevron.down"
            size={14}
            tintColor={band.ink}
            type="monochrome"
            style={{ transform: [{ rotate: props.expanded ? "0deg" : "-90deg" }] }}
          />
        </View>
      )}
    </Pressable>
  );
}

export function SupernovaFavoritesBand(props: {
  readonly label: ReactNode;
  readonly count: number;
}) {
  const band = supernovaSectionBand("favorites", useAppearancePreferences().themeAppearance);
  return (
    <View style={{ ...LAYOUT, backgroundColor: band.fill }}>
      <SymbolView name="star.fill" size={14} tintColor={band.dot} />
      <BandContent ink={band.ink} label={props.label} count={props.count} />
    </View>
  );
}
