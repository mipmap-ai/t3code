import { hasUngroupedNameMatch } from "@t3tools/client-runtime/bot-manage-groups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { plural, part, useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../../components/EnvironmentMachineSymbol";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import {
  BOT_DISPLAY_STATUSES,
  botCatalogsPending,
  botDisplayName,
  botDisplayStatus,
  botDisplayStatusLabels,
  botIssueSummary,
  botManageRows,
  loadingHosts,
  primaryIssue,
  type BotDisplayStatus,
} from "./botFleetPresentation";
import { BotHostName, useBotPalette } from "./BotFleetVisuals";
import { BotManageGroup } from "./BotManageGroup";
import { BotMutationsPendingSection } from "./BotMutationsPendingSection";
import { BotRow, NavRow, useCreateBotMenu, type BotsRoutes } from "./BotsFleetScreen";
import { useBotEditorLaunch } from "./useBotEditorLaunch";
import { useBotFleet } from "./useBotFleet";

/** Every Bot once, over a row per environment when it runs on several; no project grouping. */
export function BotsManageScreen() {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<NativeStackNavigationProp<BotsRoutes>>();
  const fleet = useBotFleet();
  const { view } = fleet;
  const palette = useBotPalette();
  const editor = useBotEditorLaunch();
  const createMenu = useCreateBotMenu(fleet, (host) => editor.createBot(host));
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<BotDisplayStatus | null>(null);
  const [selectedHost, setSelectedHost] = useState<EnvironmentId | null>(null);
  const environmentId = view.hosts.some((host) => host.environmentId === selectedHost)
    ? selectedHost
    : null;
  const loading = loadingHosts(view);
  const catalogsPending = botCatalogsPending(view);
  const rows = botManageRows(view, { query, status, environmentId }, fleet.hostLabel, locale);
  const filtered = query.trim().length > 0 || status !== null || environmentId !== null;
  const sameNameApart = hasUngroupedNameMatch(rows);

  const filterMenu: AppBarMenu = {
    title: gt`Filter Bots`,
    icon:
      status === null && environmentId === null
        ? "line.3.horizontal.decrease"
        : "line.3.horizontal.decrease.circle.fill",
    items: [
      {
        id: "status",
        title: status === null ? gt`All statuses` : m(botDisplayStatusLabels[status]),
        items: [
          {
            id: "status:all",
            title: gt`All statuses`,
            selected: status === null,
            onPress: () => setStatus(null),
          },
          ...BOT_DISPLAY_STATUSES.filter((value) => value !== "loading").map((value) => ({
            id: `status:${value}`,
            title: m(botDisplayStatusLabels[value]),
            selected: status === value,
            onPress: () => setStatus(value),
          })),
        ],
      },
      {
        id: "environment",
        title: environmentId === null ? gt`All environments` : fleet.hostLabel(environmentId),
        items: [
          {
            id: "environment:all",
            title: gt`All environments`,
            selected: environmentId === null,
            onPress: () => setSelectedHost(null),
          },
          ...view.hosts.map((host) => ({
            id: `environment:${host.environmentId}`,
            title: fleet.hostLabel(host.environmentId),
            icon: ENVIRONMENT_MACHINE_SYMBOLS[fleet.hostKind(host.environmentId)],
            selected: environmentId === host.environmentId,
            onPress: () => setSelectedHost(host.environmentId),
          })),
        ],
      },
    ],
  };

  const clearFilters = () => {
    setQuery("");
    setStatus(null);
    setSelectedHost(null);
  };

  return (
    <SettingsScreen
      title={gt`Manage Bots`}
      search={{
        value: query,
        onChangeText: setQuery,
        onClear: () => setQuery(""),
        placeholder: gt`Search Bots or environments`,
        mode: "collapsible",
      }}
      menus={[filterMenu, ...(createMenu ? [createMenu] : [])]}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          footer={
            rows.length === 0
              ? undefined
              : sameNameApart
                ? gt`${plural(
                    { count: rows.length },
                    {
                      one: part`${{ count: rows.length }} Bot · each Bot counts once across environments. Bots with the same name stay separate when one environment has more than one.`,
                      other: part`${{ count: rows.length }} Bots · each Bot counts once across environments. Bots with the same name stay separate when one environment has more than one.`,
                    },
                  )}`
                : gt`${plural(
                    { count: rows.length },
                    {
                      one: part`${{ count: rows.length }} Bot · each Bot counts once across environments.`,
                      other: part`${{ count: rows.length }} Bots · each Bot counts once across environments.`,
                    },
                  )}`
          }
        >
          {rows.length === 0 ? (
            <View className="gap-3 px-4 py-4">
              <Text className="text-base text-foreground-muted">
                {catalogsPending
                  ? gt`Loading Bots…`
                  : filtered
                    ? gt`No matching Bots.`
                    : view.hosts.length === 0
                      ? gt`Connect an environment to view and create Bots.`
                      : fleet.canCreateBot
                        ? gt`No Bots yet. Use New Bot to create one.`
                        : gt`No Bots yet.`}
              </Text>
              {filtered ? (
                <Button
                  tone="secondary"
                  size="compact"
                  label={gt`Clear filters`}
                  onPress={clearFilters}
                />
              ) : null}
            </View>
          ) : (
            rows.map((bot, index) => {
              const botStatus = botDisplayStatus(bot, loading);
              const issue = primaryIssue(bot, loading);
              const enabled = bot.installations.filter((entry) => !entry.paused).length;
              const running = bot.installations.some((entry) => entry.runs.active > 0);
              const detail = issue
                ? botIssueSummary(issue, fleet.hostLabel, m)
                : running
                  ? gt`Running now`
                  : bot.installations.length > 1
                    ? gt`${{ enabled }} of ${{ total: bot.installations.length }} enabled`
                    : null;
              const openOverview = (logicalBotId: string) =>
                navigation.navigate("SettingsBotOverview", { logicalBotId });
              if (bot.installations.length > 1)
                return (
                  <BotManageGroup
                    key={bot.logicalBotId}
                    first={index === 0}
                    bot={bot}
                    fleet={fleet}
                    palette={palette}
                    detail={detail}
                    onOpenOverview={openOverview}
                  />
                );
              return (
                <BotRow
                  key={bot.logicalBotId}
                  first={index === 0}
                  botId={bot.installations[0]?.botId ?? bot.logicalBotId}
                  name={botDisplayName(bot, view)}
                  status={botStatus}
                  detail={detail}
                  palette={palette}
                  meta={
                    <View className="flex-row flex-wrap items-center gap-x-3 gap-y-0.5">
                      {bot.installations.map((entry) => (
                        <BotHostName
                          key={entry.environmentId}
                          kind={fleet.hostKind(entry.environmentId)}
                          label={fleet.hostLabel(entry.environmentId)}
                        />
                      ))}
                    </View>
                  }
                  onPress={() => openOverview(bot.logicalBotId)}
                />
              );
            })
          )}
        </SettingsSection>
        <BotMutationsPendingSection />
        <SettingsSection>
          <NavRow
            first
            icon="server.rack"
            label={gt`Bots by environment`}
            onPress={() => navigation.navigate("SettingsBotsByHost")}
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}
