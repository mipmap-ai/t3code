import { needsBotHostUpdate, botHostWarning } from "@t3tools/client-runtime/bot-editor";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { Icon } from "../../../ui/Icon.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { Note, SettingsPage, TextBlock } from "../controls.tsx";
import { BotInstallationActions } from "../ScheduledTasksScreen.tsx";
import {
  CardBody,
  Dot,
  FleetWindowPicker,
  RunActivityBars,
  RunActivityLegend,
  botStateColor,
  environmentSymbol,
} from "./BotFleetParts.tsx";
import {
  botChartAxisLabels,
  botChartBars,
  botCoverageGapText,
  botIssueReason,
  botRowStateLabel,
  botRunOutcomeLabel,
  environmentLabelLookup,
  formatBotEvidenceTime,
  loadingBotFleetHosts,
} from "./botFleetPresentation.logic.ts";
import { useBotFleet } from "./botFleetState.ts";

/** One logical Bot: compact health, its run activity, then each host with the existing actions. */
export function BotOverviewScreen() {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const { logicalBotId } = useRoute().params as SettingsRoutes["BotOverview"];
  const { environments, window, view, rows } = useBotFleet();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const loading = loadingBotFleetHosts(view);
  const labelOf = environmentLabelLookup(environments);
  const row = rows.find((entry) => entry.logicalBotId === logicalBotId);
  if (row === undefined) {
    return (
      <SettingsPage>
        <Note {...(loading.size > 0 ? {} : { tone: "danger" as const })}>
          {loading.size > 0
            ? m(msg("Loading Bots…"))
            : m(msg("This Bot was deleted or is outside the selected environments."))}
        </Note>
      </SettingsPage>
    );
  }
  const { health } = row;
  const runs = health.runs;
  const bars = botChartBars(view.timeline, runs.buckets);
  const problems = runs.failed + runs.timedOut + runs.neverStarted;
  const decided = runs.completed + runs.failed + runs.timedOut;
  const activity =
    row.active > 0
      ? m(msg({ context: "Bot activity" })`Running`)
      : row.state === "paused"
        ? m(msg({ context: "Bot activity" })`Paused`)
        : m(msg({ context: "Bot activity" })`Idle`);
  const byId = new Map(environments.map((entry) => [entry.environmentId, entry]));
  const installations = health.installations.toSorted((left, right) =>
    labelOf(left.environmentId).localeCompare(labelOf(right.environmentId), locale),
  );

  return (
    <SettingsPage>
      <GroupedSection>
        <CardBody gap={8}>
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text
              fontSize={16}
              fontWeight="medium"
              color={row.active > 0 ? theme.working : theme.foreground}
            >
              {activity}
            </Text>
            {row.state === "paused" ? null : (
              <>
                <Text fontSize={16} color={theme.muted}>
                  ·
                </Text>
                <Text fontSize={16} color={botStateColor(theme, row.state)}>
                  {botRowStateLabel(row.state, m)}
                </Text>
              </>
            )}
          </View>
          {row.issues.slice(0, 3).map((issue, index) => (
            <View
              key={`${issue.environmentId}:${issue.cause}:${issue.taskId ?? index}`}
              layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
            >
              <Dot color={botStateColor(theme, issue.state)} />
              <Text fontSize={14} color={theme.secondary} numberOfLines={2} layout={{ flex: 1 }}>
                {botIssueReason(issue, labelOf(issue.environmentId), m)}
              </Text>
            </View>
          ))}
          {row.issues.length > 3 ? (
            <Text fontSize={14} color={theme.muted}>
              {m(msg`${{ count: row.issues.length - 3 }} more below`)}
            </Text>
          ) : null}
        </CardBody>
      </GroupedSection>

      <FleetWindowPicker window={window} />

      <GroupedSection title={m(msg("Run reliability"))}>
        <CardBody>
          <View layout={{ flexDirection: "row", alignItems: "flex-end", gap: 10 }}>
            <Text fontSize={30} fontWeight="semibold" color={theme.foreground}>
              {runs.completionRate === null
                ? "–"
                : new Intl.NumberFormat(locale, {
                    style: "percent",
                    maximumFractionDigits: 0,
                  }).format(runs.completionRate)}
            </Text>
            <Text fontSize={14} color={theme.secondary} layout={{ flex: 1, paddingBottom: 5 }}>
              {decided === 0
                ? m(msg("No finished runs in this window"))
                : m(msg`${{ completed: runs.completed }} of ${{ total: decided }} runs completed`)}
            </Text>
          </View>
          <RunActivityBars
            bars={bars}
            axisLabels={botChartAxisLabels(view.timeline, locale)}
            height={72}
            placeholderCount={window === "24h" ? 24 : window === "7d" ? 7 : 30}
          />
          <RunActivityLegend problems={problems} stopped={runs.interrupted + runs.cancelled} />
          {row.latest === null ? null : (
            <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
              {m(
                msg`Latest · ${{ outcome: botRunOutcomeLabel(row.latest.outcome, m) }} · ${{
                  time: formatBotEvidenceTime(row.latest.occurredAt, now, locale),
                }} · ${{ host: labelOf(row.latest.environmentId) }}`,
              )}
            </Text>
          )}
          {runs.complete || loading.size > 0 ? null : (
            <Text fontSize={13} color={theme.muted} numberOfLines={0}>
              {runs.gaps.map((gap) => botCoverageGapText(gap, m)).join(" ")}
            </Text>
          )}
        </CardBody>
      </GroupedSection>

      <Note>{m(msg("Each environment keeps its own settings, triggers and history."))}</Note>
      {installations.map((installation) => {
        const environment = byId.get(installation.environmentId);
        const label = labelOf(installation.environmentId);
        const serverConfig = environment?.presentation.serverConfig ?? null;
        const outdated = needsBotHostUpdate(serverConfig?.environment.databaseMigration);
        const status = installation.paused
          ? botRowStateLabel("paused", m)
          : loading.has(installation.environmentId)
            ? botRowStateLabel("loading", m)
            : botRowStateLabel(installation.state, m);
        const statusColor = installation.paused
          ? botStateColor(theme, "paused")
          : loading.has(installation.environmentId)
            ? botStateColor(theme, "loading")
            : botStateColor(theme, installation.state);
        return (
          <GroupedSection key={`${installation.environmentId}:${installation.botId}`}>
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
                minHeight: 48,
                paddingLeft: 18,
                paddingRight: 18,
              }}
            >
              <Icon name={environmentSymbol(environment)} size={18} color={theme.secondary} />
              <Text
                fontSize={16}
                fontWeight="semibold"
                color={theme.foreground}
                numberOfLines={1}
                layout={{ flex: 1 }}
              >
                {label}
              </Text>
              <Text fontSize={14} color={statusColor}>
                {status}
              </Text>
            </View>
            {environment?.connected !== true ? (
              <TextBlock lines={[m(msg`Reconnect ${{ label }} to manage this Bot there.`)]} />
            ) : outdated ? (
              <TextBlock tone="danger" lines={[m(botHostWarning)]} />
            ) : (
              <BotInstallationActions
                environmentId={installation.environmentId}
                botId={installation.botId}
                now={now}
              />
            )}
          </GroupedSection>
        );
      })}
    </SettingsPage>
  );
}
