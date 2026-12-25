import { pressureLabel } from "./pressureLabel.ts";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { isNeverAuto } from "@t3tools/client-runtime/never-auto";
import {
  ULTRA_LIVE_MS,
  ultraFleetRow,
  type UltraFleetRow,
} from "@t3tools/client-runtime/state/ultra-server-dashboard";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { environmentPresentations } from "../../../state/environments.ts";
import { preferencesAtom } from "../../../state/preferences.ts";
import { useNowAfter } from "../../../state/threadList.ts";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { type Theme, useTheme } from "../../../ui/theme.ts";
import { Note, SettingsPage } from "../controls.tsx";
import { formatDuration } from "./serverDashboard.logic.ts";
import { useIsFocused, useServerDashboardData } from "./serverDashboardSource.ts";

const GOOD = "#10b981";
const WARN = "#f59e0b";

/** apps/mobile's SettingsFleetRouteScreen. Only connected hosts are read; none are dialed for it. */
export function FleetScreen() {
  const m = useMessages();
  const focused = useIsFocused();
  const presentations = [...useAtomValue(environmentPresentations.presentationsAtom).values()].sort(
    (left, right) => left.entry.target.label.localeCompare(right.entry.target.label),
  );
  return (
    <SettingsPage>
      {presentations.length === 0 ? (
        <Note>{m(msg("No environments saved yet."))}</Note>
      ) : (
        <GroupedSection
          footer={m(
            msg(
              "Automatic routing sends new threads to the least busy eligible host that has the project. Hosts that aren't connected are shown as offline.",
            ),
          )}
        >
          {presentations.map((presentation) => (
            <FleetRow
              key={presentation.entry.target.environmentId}
              presentation={presentation}
              focused={focused}
            />
          ))}
        </GroupedSection>
      )}
    </SettingsPage>
  );
}

function FleetRow(props: {
  readonly presentation: EnvironmentPresentation;
  readonly focused: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { entry, connection } = props.presentation;
  const environmentId = entry.target.environmentId;
  const connected = entry.enabled && connection.phase === "connected";
  const excludedHere = useAtomValue(preferencesAtom, (p) =>
    p.newThreadAutoExcludedEnvironments.includes(environmentId),
  );
  const data = useServerDashboardData(environmentId, props.focused && connected);
  const snapshot = data.snapshot.state === "ready" ? data.snapshot : null;
  const fallback = data.fallback.state === "ready" ? data.fallback : null;
  const receivedAt = snapshot?.receivedAt ?? fallback?.receivedAt ?? null;
  // Re-reads the clock when this row would turn stale, instead of ticking every row each second.
  const now = useNowAfter(receivedAt === null ? null : receivedAt + ULTRA_LIVE_MS);
  const row = ultraFleetRow({
    environmentId,
    label: entry.target.label,
    connected,
    excluded: isNeverAuto(props.presentation.serverConfig, excludedHere),
    snapshot: snapshot?.value ?? null,
    resources: fallback?.value ?? null,
    receivedAt,
    now,
  });
  const status = fleetStatus(m, theme, row);
  const cause =
    connected && row.freshness.state === "live" ? pressureLabel(m, snapshot?.value.pressure) : null;
  const details = [
    row.running === null || row.parked === null
      ? null
      : m(msg`${{ running: row.running }} active · ${{ parked: row.parked }} parked`),
    row.uptimeMs === null ? null : m(msg`Up ${{ duration: formatDuration(row.uptimeMs) }}`),
    row.version,
  ].filter((part) => part !== null);
  const routingWarns =
    row.autoEligible !== true &&
    row.autoIneligibleReason !== "offline" &&
    row.autoIneligibleReason !== "excluded";
  return (
    <Pressable onPress={() => navigation.push("Server", { environmentId })}>
      <View
        layout={{ gap: 4, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}
        style={{ opacity: row.freshness.state === "stale" ? 0.75 : 1 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            layout={{ width: 10, height: 10 }}
            style={{ background: status.dot, cornerRadius: 5 }}
          />
          <Text
            fontSize={17}
            fontWeight="semibold"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flex: 1 }}
          >
            {row.label}
          </Text>
          <Text fontSize={15} color={theme.secondary}>
            {status.label}
          </Text>
        </View>
        {cause && (
          <Text fontSize={14} color={theme.warningForeground}>
            {cause}
          </Text>
        )}
        {details.length > 0 ? (
          <Text fontSize={14} color={theme.secondary} numberOfLines={1}>
            {details.join(" · ")}
          </Text>
        ) : null}
        <Text
          fontSize={14}
          color={routingWarns ? theme.warningForeground : theme.secondary}
          numberOfLines={2}
        >
          {routingText(m, row)}
        </Text>
      </View>
    </Pressable>
  );
}

function fleetStatus(m: MessageResolver, theme: Theme, row: UltraFleetRow) {
  if (!row.connected) {
    return { label: m(msg({ context: "server health" })`Offline`), dot: theme.tertiary };
  }
  if (row.freshness.state === "stale") {
    return {
      label:
        row.freshness.ageMs === null
          ? m(msg("Out of date"))
          : m(msg`Updated ${{ age: formatDuration(row.freshness.ageMs) }} ago`),
      dot: WARN,
    };
  }
  switch (row.pressureLevel) {
    case "severe":
      return { label: m(msg("Under heavy load")), dot: theme.danger };
    case "elevated":
      return { label: m(msg("Busy")), dot: WARN };
    case "none":
      return { label: m(msg({ context: "server health" })`Healthy`), dot: GOOD };
    default:
      return row.freshness.state === "live"
        ? { label: m(msg({ context: "server health" })`Connected`), dot: GOOD }
        : { label: m(msg({ context: "server health" })`Unknown`), dot: theme.tertiary };
  }
}

function routingText(m: MessageResolver, row: UltraFleetRow): string {
  if (row.autoEligible === true) return m(msg("Eligible for automatic routing"));
  switch (row.autoIneligibleReason) {
    case "offline":
      return m(msg("Not routed while offline"));
    case "excluded":
      return m(msg("Never auto"));
    case "stale":
      return m(msg("Queues if all busy: reading delayed"));
    case "autopilot-off":
      return m(msg("Not routed: Autopilot is off"));
    case "disk-low":
      return m(msg("Picked last: disk almost full"));
    case "overloaded":
      return m(msg("Queues if all busy: under heavy load"));
    case "unsupported":
      return m(msg("Queues if all busy: load unavailable"));
    default:
      return m(msg("Routing eligibility unknown"));
  }
}
