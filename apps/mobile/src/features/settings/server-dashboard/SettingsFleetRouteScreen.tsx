import { usePressureLabel } from "./ServerHistoryChart";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import { isNeverAuto } from "@t3tools/client-runtime/never-auto";
import {
  ULTRA_LIVE_MS,
  ultraFleetRow,
  type UltraFleetRow,
} from "@t3tools/client-runtime/state/ultra-server-dashboard";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { RowPressable } from "../../../components/ui/RowPressable";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { useNowAfter } from "../../../lib/clock";
import { cn } from "../../../lib/cn";
import { mobilePreferencesAtom } from "../../../state/preferences";
import { environmentPresentations } from "../../../state/presentation";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { useServerDashboardData } from "./server-dashboard-source";
import { formatDuration } from "./server-dashboard.logic";

/** Every saved host at a glance. Only hosts already connected are read; none are dialed for it. */
export function SettingsFleetRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const presentations = [...useAtomValue(environmentPresentations.presentationsAtom).values()].sort(
    (left, right) => left.entry.target.label.localeCompare(right.entry.target.label),
  );
  return (
    <SettingsScreen title={gt`Fleet overview`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          footer={gt`Automatic routing sends new threads to the least busy eligible host that has the project. Hosts that aren't connected are shown as offline.`}
        >
          {presentations.length === 0 ? (
            <View className="bg-grouped-card p-4">
              <Text className="text-sm text-foreground-muted">{gt`No environments saved yet.`}</Text>
            </View>
          ) : (
            presentations.map((presentation) => (
              <FleetRow
                key={presentation.entry.target.environmentId}
                presentation={presentation}
                focused={focused}
              />
            ))
          )}
        </SettingsSection>
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function FleetRow(props: {
  readonly presentation: EnvironmentPresentation;
  readonly focused: boolean;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const { entry, connection } = props.presentation;
  const environmentId = entry.target.environmentId;
  const connected = entry.enabled && connection.phase === "connected";
  const data = useServerDashboardData(environmentId, props.focused && connected);
  const snapshot = data.snapshot.state === "ready" ? data.snapshot : null;
  const fallback = data.fallback.state === "ready" ? data.fallback : null;
  const receivedAt = snapshot?.receivedAt ?? fallback?.receivedAt ?? null;
  const preferences = useAtomValue(mobilePreferencesAtom);
  // Re-reads the clock when this row would turn stale, instead of ticking every row each second.
  const now = useNowAfter(receivedAt === null ? null : receivedAt + ULTRA_LIVE_MS);
  const row = ultraFleetRow({
    environmentId,
    label: entry.target.label,
    connected,
    excluded: isNeverAuto(
      props.presentation.serverConfig,
      AsyncResult.isSuccess(preferences) &&
        preferences.value.newThreadAutoExcludedEnvironments?.includes(environmentId) === true,
    ),
    snapshot: snapshot?.value ?? null,
    resources: fallback?.value ?? null,
    receivedAt,
    now,
  });
  const status = fleetStatus(gt, row);
  const cause = usePressureLabel(
    connected && row.freshness.state === "live" ? (snapshot?.value.pressure ?? null) : null,
  );
  if (cause) status.label = cause;
  const details = [
    row.running === null || row.parked === null
      ? null
      : gt`${{ running: row.running }} active · ${{ parked: row.parked }} parked`,
    row.uptimeMs === null ? null : gt`Up ${{ duration: formatDuration(row.uptimeMs) }}`,
    row.version,
  ].filter((part) => part !== null);
  const routing = routingText(gt, row);
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={gt`${{ host: row.label }}: ${{ status: status.label }}. ${{ routing }}`}
      onPress={() => navigation.navigate("SettingsEnvironmentServer", { environmentId })}
      className="bg-grouped-card"
    >
      <View className={cn("gap-1 px-4 py-3", row.freshness.state === "stale" && "opacity-75")}>
        <View className="flex-row items-center gap-2">
          <View className={cn("size-2.5 rounded-full", status.dot)} />
          <Text
            numberOfLines={1}
            className="min-w-0 flex-1 font-t3-medium text-base text-foreground"
          >
            {row.label}
          </Text>
          <Text className="max-w-[55%] text-sm text-foreground-muted">{status.label}</Text>
        </View>
        {details.length > 0 ? (
          <Text numberOfLines={1} className="text-sm text-foreground-muted">
            {details.join(" · ")}
          </Text>
        ) : null}
        <Text
          numberOfLines={2}
          className={cn(
            "text-sm",
            row.autoEligible === true ? "text-foreground-muted" : "text-warning-foreground",
            (row.autoIneligibleReason === "offline" || row.autoIneligibleReason === "excluded") &&
              "text-foreground-muted",
          )}
        >
          {routing}
        </Text>
      </View>
    </RowPressable>
  );
}

function fleetStatus(gt: ReturnType<typeof useGT>, row: UltraFleetRow) {
  if (!row.connected) {
    return { label: gt({ context: "server health" })`Offline`, dot: "bg-icon-subtle" };
  }
  if (row.freshness.state === "stale") {
    return {
      label:
        row.freshness.ageMs === null
          ? gt`Out of date`
          : gt`Updated ${{ age: formatDuration(row.freshness.ageMs) }} ago`,
      dot: "bg-adaptive-amber-700-400",
    };
  }
  switch (row.pressureLevel) {
    case "severe":
      return { label: gt`Under heavy load`, dot: "bg-danger-foreground" };
    case "elevated":
      return { label: gt`Busy`, dot: "bg-adaptive-amber-700-400" };
    case "none":
      return {
        label: gt({ context: "server health" })`Healthy`,
        dot: "bg-adaptive-emerald-600-400",
      };
    default:
      return row.freshness.state === "live"
        ? { label: gt({ context: "server health" })`Connected`, dot: "bg-adaptive-emerald-600-400" }
        : { label: gt({ context: "server health" })`Unknown`, dot: "bg-icon-subtle" };
  }
}

function routingText(gt: ReturnType<typeof useGT>, row: UltraFleetRow): string {
  if (row.autoEligible === true) return gt`Eligible for automatic routing`;
  switch (row.autoIneligibleReason) {
    case "offline":
      return gt`Not routed while offline`;
    case "stale":
      return gt`Queues if all busy: reading delayed`;
    case "excluded":
      return gt`Never auto`;
    case "autopilot-off":
      return gt`Not routed: Autopilot is off`;
    case "disk-low":
      return gt`Picked last: disk almost full`;
    case "overloaded":
      return gt`Queues if all busy: under heavy load`;
    case "unsupported":
      return gt`Queues if all busy: load unavailable`;
    default:
      return gt`Routing eligibility unknown`;
  }
}
