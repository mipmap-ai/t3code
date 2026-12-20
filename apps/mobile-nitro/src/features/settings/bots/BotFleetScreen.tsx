import { minuteTick } from "@t3tools/client-runtime/clock";
import { msg, part, plural } from "gt-i18n";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { GroupedRow, GroupedSection } from "../../../ui/Grouped.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { ActionRow, Note, SettingsPage } from "../controls.tsx";
import { useSettingsEnvironmentMenu } from "../EnvironmentPicker.tsx";
import { BotSettingsTargetCoordinator } from "../ScheduledTasksScreen.tsx";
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
  const attention = botsNeedingAttention(rows, filter);
  const bars = botChartBars(view.timeline, view.totals.runs.buckets);
  const runs = view.totals.runs;
  const anyLoading = loading.size > 0;
  const liveHosts = view.hosts.filter((host) => host.reach === "live").length;
  const hostGaps = view.hosts.flatMap((host) => {
    const text = botFleetHostGap(host, labelOf(host.environmentId), m);
    return text === null ? [] : [{ environmentId: host.environmentId, text }];
  });
  const running = rows.filter((row) => row.active > 0);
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
        </GroupedSection>
        <Note>
          {m(
            msg`${{ live: liveHosts }} of ${{ total: view.hosts.length }} environments live · each linked Bot counts once`,
          )}
        </Note>

        <GroupedSection
          title={filter === null ? m(msg("Needs attention")) : botRowStateLabel(filter, m)}
        >
          {attention.length === 0 ? (
            <CardBody>
              <Text fontSize={15} color={theme.secondary}>
                {filter !== null
                  ? m(msg("No Bots here."))
                  : anyLoading
                    ? m(msg("Loading Bots…"))
                    : m(msg("Nothing needs attention."))}
              </Text>
            </CardBody>
          ) : null}
          {attention.map((row) => (
            <BotRowLine
              key={row.logicalBotId}
              row={row}
              environments={environments}
              detail={
                row.issues[0] === undefined
                  ? null
                  : botIssueReason(row.issues[0], labelOf(row.issues[0].environmentId), m)
              }
              onPress={() => open(row.logicalBotId, row.name)}
            />
          ))}
          {filter === null ? null : (
            <ActionRow
              icon="xmark"
              title={m(msg("Clear filter"))}
              onPress={() => setFilter(null)}
            />
          )}
        </GroupedSection>

        {running.length > 0 ? (
          <GroupedSection title={m(msg("Running now"))}>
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
                ].join(" · ")}
                chevron
                onPress={() => open(row.logicalBotId, row.name)}
              />
            ))}
          </GroupedSection>
        ) : null}

        {hostGaps.map((gap) => (
          <Note key={gap.environmentId}>{gap.text}</Note>
        ))}
      </SettingsPage>
    </View>
  );
}
