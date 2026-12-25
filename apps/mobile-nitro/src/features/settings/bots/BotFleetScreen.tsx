import { botFleetRowAction, botLastSuccessAt } from "@t3tools/client-runtime/bot-fleet-rows";
import { isBotPinned, pinnedFleetBots } from "@t3tools/client-runtime/bot-preferences";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { msg, part, plural } from "gt-i18n";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { useBotPreferences } from "../../../state/botPreferences.ts";
import { GroupedRow, GroupedSection } from "../../../ui/Grouped.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { ActionRow, Note, SettingsPage } from "../controls.tsx";
import { useSettingsEnvironmentMenu } from "../EnvironmentPicker.tsx";
import { reconnectEnvironment } from "../EnvironmentRows.tsx";
import {
  parseBotSettingsTarget,
  type BotSettingsTargetSettlement,
} from "../botSettingsNavigation.ts";
import {
  BotRowLine,
  CardBody,
  Dot,
  HealthBar,
  RunActivityBars,
  RunActivityLegend,
  FleetWindowPicker,
  botStateColor,
} from "./BotFleetParts.tsx";
import { BotSettingsTargetCoordinator } from "./BotSettingsTargetCoordinator.tsx";
import {
  BOT_ROW_STATES,
  botChartAxisLabels,
  botChartBars,
  botCoverageGapText,
  botFleetHostGap,
  botIssueReason,
  botRowStateLabel,
  botRunOutcomeLabel,
  botsNeedingAttention,
  countBotRowStates,
  environmentLabelLookup,
  formatBotEvidenceTime,
  loadingBotFleetHosts,
  type BotRowState,
} from "./botFleetPresentation.logic.ts";
import { BotChangesSection } from "./BotChangeScreen.tsx";
import { useBotFleet } from "./botFleetState.ts";
import { openNewBotDraft, type BotsNavigation } from "./botNavigation.ts";

/** Settings → Bots: the Fleet across every host in scope, with an in-app target opening on top. */
export function BotsScreen() {
  const route = useRoute();
  const target = parseBotSettingsTarget(route.params as SettingsRoutes["Bots"], route.key);
  const [settled, setSettled] = useState<BotSettingsTargetSettlement | null>(null);
  return (
    <BotFleet
      onUserOpenEditor={() => {
        if (target && settled?.requestKey !== target.requestKey)
          setSettled({ requestKey: target.requestKey, outcome: "dismissed" });
      }}
      banner={
        target ? (
          <BotSettingsTargetCoordinator target={target} settled={settled} onSettle={setSettled} />
        ) : null
      }
    />
  );
}

function BotFleet(props: { readonly banner: ReactNode; readonly onUserOpenEditor: () => void }) {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const navigation = useNavigation<BotsNavigation>();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { environments, window, view, rows, creatable } = useBotFleet();
  const [filter, setFilter] = useState<BotRowState | null>(null);
  const loading = loadingBotFleetHosts(view);
  const labelOf = environmentLabelLookup(environments);
  const counts = countBotRowStates(rows);
  const attention = botsNeedingAttention(rows, null);
  const botPreferences = useBotPreferences();
  // A pinned Bot already listed in Needs attention stays there, with its action, not twice.
  const pinned = pinnedFleetBots(
    rows,
    botPreferences.preferences,
    new Set(attention.map((row) => row.logicalBotId)),
  );
  const pinFor = (row: (typeof rows)[number]) => ({
    pinned: isBotPinned(botPreferences.preferences, row.logicalBotId),
    onToggle: () => botPreferences.togglePin(row.logicalBotId),
  });
  const filtered = filter === null ? [] : botsNeedingAttention(rows, filter);
  const bars = botChartBars(view.timeline, view.totals.runs.buckets);
  const runs = view.totals.runs;
  const anyLoading = loading.size > 0;
  const liveHosts = view.hosts.filter((host) => host.reach === "live").length;
  const hostGaps = view.hosts.flatMap((host) => {
    const text = botFleetHostGap(host, labelOf(host.environmentId), m);
    return text === null ? [] : [{ environmentId: host.environmentId, text }];
  });
  // A run waiting on the user leads Needs attention, so Active lists only runs making progress.
  const running = rows.filter((row) => row.active > 0 && row.health.runs.awaitingInput === 0);
  const recent = rows
    .filter((row) => row.latest !== null)
    .toSorted(
      (left, right) => Date.parse(right.latest!.occurredAt) - Date.parse(left.latest!.occurredAt),
    )
    .slice(0, 4);
  // The tick is a UTC ISO minute without its zone designator.
  const now = Date.parse(`${useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot)}Z`);
  const open = (logicalBotId: string, name: string) =>
    navigation.push("BotOverview", { logicalBotId, name });
  const lastSuccess = (row: (typeof rows)[number]) => {
    const at = botLastSuccessAt(row.health);
    return at === null
      ? m(msg("No successful run yet"))
      : m(msg`Last success ${{ when: formatBotEvidenceTime(at, now, locale) }}`);
  };
  // Nitro has no run-thread opener or Run once yet, so a waiting or failed Bot opens its Overview
  // from the row; only reconnect and settings act in place.
  const rowAction = (row: (typeof rows)[number]) => {
    const action = botFleetRowAction(row.health, row.issues[0] ?? null);
    switch (action?.kind) {
      case "reconnect":
        return {
          label: m(msg({ context: "verb, reconnect an environment" })`Reconnect`),
          onPress: () => reconnectEnvironment(action.environmentId),
        };
      case "open_settings":
        return {
          label: m(msg({ context: "verb, open a Bot's settings" })`Settings`),
          onPress: () =>
            navigation.push("BotConfigure", { logicalBotId: row.logicalBotId, name: row.name }),
        };
      default:
        return null;
    }
  };
  const rowDetail = (row: (typeof rows)[number]) => {
    const waiting = row.health.installations.find((entry) => entry.runs.awaitingInput > 0);
    if (waiting !== undefined)
      return m(msg`Waiting for approval on ${{ host: labelOf(waiting.environmentId) }}`);
    return row.issues[0] === undefined
      ? null
      : botIssueReason(row.issues[0], labelOf(row.issues[0].environmentId), m);
  };

  const statusRow = (row: (typeof rows)[number]) => (
    <BotRowLine
      key={row.logicalBotId}
      row={row}
      environments={environments}
      detail={rowDetail(row)}
      {...(row.health.runs.awaitingInput > 0 ? { detailColor: theme.warning } : {})}
      meta={lastSuccess(row)}
      action={rowAction(row)}
      pin={pinFor(row)}
      onPress={() => open(row.logicalBotId, row.name)}
    />
  );

  const navBar = (
    <NavigationBar
      itemStyle="standard"
      actions={{
        items: [
          {
            id: "manage",
            title: m(msg({ context: "open the Bot directory" })`Manage`),
            systemImage: "list.bullet",
          },
        ],
        onSelect: () => navigation.push("BotsManage", undefined),
      }}
      {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
    />
  );

  if (environments.length === 0) {
    return (
      <View layout={{ flex: 1 }}>
        {navBar}
        <SettingsPage>
          {props.banner}
          <BotChangesSection />
          <Note>{m(msg("Connect an environment to view and create Bots."))}</Note>
        </SettingsPage>
      </View>
    );
  }

  if (rows.length === 0 && !anyLoading) {
    return (
      <View layout={{ flex: 1 }}>
        {navBar}
        <SettingsPage>
          {props.banner}
          <BotChangesSection />
          <GroupedSection>
            <CardBody gap={6}>
              <Text fontSize={20} fontWeight="semibold" color={theme.foreground}>
                {m(msg("No Bots yet"))}
              </Text>
              <Text fontSize={15} color={theme.secondary} numberOfLines={0}>
                {m(
                  msg(
                    "Create a Bot on one or more environments. Run activity appears after its first run.",
                  ),
                )}
              </Text>
            </CardBody>
            {creatable.length > 0 ? (
              <ActionRow
                icon="plus"
                title={m(msg("New Bot"))}
                onPress={() => {
                  props.onUserOpenEditor();
                  openNewBotDraft(navigation);
                }}
              />
            ) : null}
          </GroupedSection>
          {hostGaps.map((gap) => (
            <Note key={gap.environmentId}>{gap.text}</Note>
          ))}
        </SettingsPage>
      </View>
    );
  }

  const completion =
    runs.completionRate === null
      ? null
      : new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 }).format(
          runs.completionRate,
        );
  const problems = runs.failed + runs.timedOut + runs.neverStarted;
  const stopped = runs.interrupted + runs.cancelled;
  const coverage = anyLoading
    ? m(msg("Updating run activity…"))
    : runs.complete
      ? null
      : runs.gaps.map((gap) => botCoverageGapText(gap, m)).join(" ");

  return (
    <View layout={{ flex: 1 }}>
      {navBar}
      <SettingsPage>
        {props.banner}
        <BotChangesSection />
        <GroupedSection title={m(msg("Needs attention"))}>
          {attention.length === 0 ? (
            <CardBody>
              <Text fontSize={15} color={theme.secondary}>
                {anyLoading ? m(msg("Loading Bots…")) : m(msg("Nothing needs attention."))}
              </Text>
            </CardBody>
          ) : null}
          {attention.map(statusRow)}
        </GroupedSection>

        {pinned.length > 0 ? (
          <GroupedSection title={m(msg({ context: "Bots the user pinned" })`Pinned`)}>
            {pinned.map(statusRow)}
          </GroupedSection>
        ) : null}

        {running.length > 0 ? (
          <GroupedSection title={m(msg({ context: "Bots with a run in progress" })`Active`)}>
            {running.map((row) => (
              <GroupedRow
                key={row.logicalBotId}
                title={row.name}
                subtitle={m(
                  msg`${plural(
                    { count: row.active },
                    {
                      one: part`${{ count: row.active }} run in progress`,
                      other: part`${{ count: row.active }} runs in progress`,
                    },
                  )}`,
                )}
                chevron
                onPress={() => open(row.logicalBotId, row.name)}
              />
            ))}
          </GroupedSection>
        ) : null}

        {recent.length > 0 ? (
          <GroupedSection title={m(msg("Recent results"))}>
            {recent.map((row) => (
              <GroupedRow
                key={row.logicalBotId}
                title={row.name}
                subtitle={[
                  botRunOutcomeLabel(row.latest!.outcome, m),
                  formatBotEvidenceTime(row.latest!.occurredAt, now, locale),
                  labelOf(row.latest!.environmentId),
                  // The latest run is the last success when it completed; say it only when not.
                  ...(row.latest!.outcome === "completed" ? [] : [lastSuccess(row)]),
                ].join(" · ")}
                chevron
                onPress={() => open(row.logicalBotId, row.name)}
              />
            ))}
          </GroupedSection>
        ) : null}

        <FleetWindowPicker window={window} />

        <GroupedSection title={m(msg("Run activity"))}>
          <CardBody>
            <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 14 }}>
              <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 6 }}>
                <Text fontSize={30} fontWeight="semibold" color={theme.foreground}>
                  {view.timeline === null && anyLoading ? "–" : String(runs.total)}
                </Text>
                <Text fontSize={15} color={theme.secondary} layout={{ paddingBottom: 5 }}>
                  {m(msg`${plural({ count: runs.total }, { one: part`run`, other: part`runs` })}`)}
                </Text>
              </View>
              {completion !== null ? (
                <Text fontSize={15} color={theme.done} layout={{ paddingBottom: 5 }}>
                  {m(msg`${{ rate: completion }} completed`)}
                </Text>
              ) : !runs.complete && !anyLoading ? (
                <Text fontSize={15} color={theme.warning} layout={{ paddingBottom: 5 }}>
                  {m(msg({ context: "incomplete run counts" })`Partial`)}
                </Text>
              ) : null}
            </View>
            <RunActivityBars
              bars={bars}
              axisLabels={botChartAxisLabels(view.timeline, locale)}
              placeholderCount={window === "24h" ? 24 : window === "7d" ? 7 : 30}
            />
            <RunActivityLegend problems={problems} stopped={stopped} />
            {problems > 0 ? (
              <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
                {[
                  runs.failed > 0 ? m(msg`${{ count: runs.failed }} failed`) : null,
                  runs.timedOut > 0 ? m(msg`${{ count: runs.timedOut }} timed out`) : null,
                  runs.neverStarted > 0
                    ? m(msg`${{ count: runs.neverStarted }} never started`)
                    : null,
                ]
                  .filter((entry) => entry !== null)
                  .join(" · ")}
              </Text>
            ) : null}
            {coverage === null ? null : (
              <Text fontSize={13} color={theme.muted} numberOfLines={0}>
                {coverage}
              </Text>
            )}
          </CardBody>
        </GroupedSection>

        <GroupedSection title={m(msg("Bot health"))}>
          <CardBody gap={12}>
            <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 6 }}>
              <Text fontSize={30} fontWeight="semibold" color={theme.foreground}>
                {String(rows.length)}
              </Text>
              <Text fontSize={15} color={theme.secondary} layout={{ paddingBottom: 5 }}>
                {m(msg`${plural({ count: rows.length }, { one: part`Bot`, other: part`Bots` })}`)}
              </Text>
            </View>
            <HealthBar
              segments={[...BOT_ROW_STATES, "loading" as const].map((state) => ({
                state,
                count: counts[state],
              }))}
            />
          </CardBody>
          {[...BOT_ROW_STATES, "loading" as const]
            .filter((state) => counts[state] > 0 || state === "healthy")
            .map((state) => (
              <Pressable
                key={state}
                onPress={() => setFilter(filter === state ? null : state)}
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  minHeight: 44,
                  paddingLeft: 18,
                  paddingRight: 18,
                }}
                style={filter === state ? { background: theme.splitSelection } : undefined}
              >
                <Dot color={botStateColor(theme, state)} size={10} />
                <Text fontSize={16} color={theme.foreground} layout={{ flex: 1 }}>
                  {botRowStateLabel(state, m)}
                </Text>
                <Text fontSize={16} color={theme.secondary}>
                  {String(counts[state])}
                </Text>
              </Pressable>
            ))}
          {/* A filter lists its Bots here, beside the control, since Needs attention is far above. */}
          {filter === null ? null : (
            <>
              {filtered.length === 0 ? (
                <CardBody>
                  <Text fontSize={15} color={theme.secondary}>
                    {m(msg("No Bots here."))}
                  </Text>
                </CardBody>
              ) : null}
              {filtered.map((row) => (
                <BotRowLine
                  key={row.logicalBotId}
                  row={row}
                  environments={environments}
                  detail={rowDetail(row)}
                  pin={pinFor(row)}
                  onPress={() => open(row.logicalBotId, row.name)}
                />
              ))}
              <ActionRow
                icon="xmark"
                title={m(msg("Clear filter"))}
                onPress={() => setFilter(null)}
              />
            </>
          )}
        </GroupedSection>
        <Note>
          {m(
            msg`${{ live: liveHosts }} of ${{ total: view.hosts.length }} environments live · each linked Bot counts once`,
          )}
        </Note>

        {hostGaps.map((gap) => (
          <Note key={gap.environmentId}>{gap.text}</Note>
        ))}
      </SettingsPage>
    </View>
  );
}
