import { environmentIconPaths } from "@t3tools/shared/environmentIconPaths";
import type { EnvironmentMachineKind } from "@t3tools/contracts";
import { msg, useMessages, type Msg } from "gt-react-native";

import type { ColorValue } from "react-native";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";
import { SymbolView, type AppSymbolName } from "./ui/AppSymbol";

const EnvironmentGlyph = withUniwind(function EnvironmentGlyph(props: {
  path: string;
  size: number;
  accessibilityLabel: string;
  tintColor?: ColorValue;
}) {
  return (
    <Svg
      width={props.size}
      height={props.size}
      accessibilityLabel={props.accessibilityLabel}
      viewBox="0 0 24 24"
      fill="none"
      stroke={props.tintColor}
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <Path d={props.path} />
    </Svg>
  );
});

// Native menu items accept system symbol names only.
export const ENVIRONMENT_MACHINE_SYMBOLS = {
  server: "server.rack",
  cloud: "cloud",
  linux: "terminal",
  desktop: "desktopcomputer",
  laptop: "laptopcomputer",
  "mac-mini": "macmini",
  "mac-studio": "macstudio",
  "empire-state": "building.2",
  whiskers: "cat",
} as const satisfies Record<EnvironmentMachineKind, AppSymbolName>;

const ENVIRONMENT_MACHINE_KIND_LABELS: Record<EnvironmentMachineKind, string | Msg> = {
  server: msg({ context: "machine type" })`Server`,
  cloud: msg("Cloud VM"),
  linux: msg("Linux/WSL"),
  desktop: msg({ context: "machine type" })`Desktop`,
  laptop: msg("Laptop"),
  "mac-mini": msg("Mini PC"),
  "mac-studio": msg("Workstation"),
  "empire-state": msg("Empire State Building"),
  whiskers: msg("Whiskers"),
};

export function EnvironmentMachineSymbol(props: {
  readonly kind: EnvironmentMachineKind;
  readonly size: number;
  readonly tintColorClassName: string;
}) {
  const m = useMessages();
  if (props.kind === "empire-state" || props.kind === "whiskers") {
    return (
      <EnvironmentGlyph
        accessibilityLabel={m(ENVIRONMENT_MACHINE_KIND_LABELS[props.kind])}
        size={props.size}
        tintColorClassName={props.tintColorClassName}
        path={environmentIconPaths[props.kind]}
      />
    );
  }
  return (
    <SymbolView
      accessibilityLabel={m(ENVIRONMENT_MACHINE_KIND_LABELS[props.kind])}
      name={ENVIRONMENT_MACHINE_SYMBOLS[props.kind]}
      size={props.size}
      tintColorClassName={props.tintColorClassName}
      type="monochrome"
    />
  );
}
