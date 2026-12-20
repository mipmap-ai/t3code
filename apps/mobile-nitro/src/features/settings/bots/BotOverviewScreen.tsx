import { needsBotHostUpdate, botHostWarning } from "@t3tools/client-runtime/bot-editor";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { GroupedRow, GroupedSection } from "../../../ui/Grouped.tsx";
import { Icon } from "../../../ui/Icon.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { ActionRow, Note, SettingsPage, TextBlock } from "../controls.tsx";
import { confirmBotRemoval } from "./BotChangeScreen.tsx";
import { botInstallationRevision, botInstallationRunning } from "./botChanges.logic.ts";
import { useBotChangeHosts } from "./botChanges.ts";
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
  botIssueReason,
  botReliabilityText,
  botRowStateLabel,
  botRunOutcomeLabel,
  environmentLabelLookup,
  formatBotEvidenceTime,
  installationRowState,
  loadingBotFleetHosts,
} from "./botFleetPresentation.logic.ts";
import { isBotConfigureSessionDirty, useBotConfigureSession } from "./botConfigureSession.ts";
import { useBotFleet } from "./botFleetState.ts";
import type { BotsNavigation } from "./botNavigation.ts";

/** One logical Bot: compact health, its run activity, then each host with the existing actions. */
export function BotOverviewScreen() {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const navigation = useNavigation<BotsNavigation>();
  const { logicalBotId } = useRoute().params as SettingsRoutes["BotOverview"];
  const configureDirty = isBotConfigureSessionDirty(useBotConfigureSession(logicalBotId));
  const { environments, window, view, rows } = useBotFleet();
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const loading = loadingBotFleetHosts(view);
  const labelOf = environmentLabelLookup(environments);
  const row = rows.find((entry) => entry.logicalBotId === logicalBotId);
  const changeHosts = useBotChangeHosts(
    (row?.health.installations ?? []).map((installation) => installation.environmentId),
  );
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
  const reliability = botReliabilityText(runs, loading, m);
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
  // Every scoped installation by its live revision, or null when any host cannot take it now.
  const refs = installations.map((installation) => {
    const host = changeHosts.find(
      (entry) => entry.destination.environmentId === installation.environmentId,
    );
    const revision =
      host?.destination.connected === true && host.destination.canMutate
        ? botInstallationRevision(host.catalog, installation.botId)
        : null;
    return revision === null
      ? null
      : { environmentId: installation.environmentId, botId: installation.botId, revision };
  });
  const runningOn = (installation: (typeof installations)[number]) =>
    botInstallationRunning(
      installation.runs,
      changeHosts
        .find((entry) => entry.destination.environmentId === installation.environmentId)
        ?.catalog?.tasks.filter((task) => task.botId === installation.botId) ?? [],
    );
  const anyRunning = installations.some(runningOn);
  const removable =
    !anyRunning && refs.every((ref) => ref !== null) ? refs.filter((ref) => ref !== null) : null;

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

      <GroupedSection>
        <GroupedRow
          icon="slider.horizontal.3"
          title={m(msg({ context: "configure a Bot across environments" })`Configure`)}
          subtitle={
            configureDirty
              ? m(msg("Unsaved changes"))
              : m(msg("Edit shared settings and links across environments"))
          }
          chevron
          onPress={() => navigation.push("BotConfigure", { logicalBotId, name: row.name })}
        />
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
              {reliability.summary}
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
          {reliability.coverage === null ? null : (
            <Text fontSize={13} color={theme.muted} numberOfLines={0}>
              {reliability.coverage}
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
        const state = installationRowState(installation, loading);
        const status = botRowStateLabel(state, m);
        const statusColor = botStateColor(theme, state);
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
                logicalBotId={logicalBotId}
                environmentLabel={label}
                running={runningOn(installation)}
                otherLabels={installations
                  .filter((other) => other.environmentId !== installation.environmentId)
                  .map((other) => labelOf(other.environmentId))}
              />
            )}
          </GroupedSection>
        );
      })}
      {installations.length > 1 ? (
        <GroupedSection
          footer={
            anyRunning
              ? m(msg("Wait for its runs to finish before removing it everywhere."))
              : removable === null
                ? m(
                    msg(
                      "To remove it everywhere, every environment here must be online, up to date and let you change Bots.",
                    ),
                  )
                : m(msg("Only the environments listed here are changed."))
          }
        >
          <ActionRow
            icon="trash"
            title={m(msg`Remove from all ${{ count: installations.length }} environments`)}
            disabled={removable === null}
            onPress={() => {
              if (removable === null) return;
              void confirmBotRemoval({
                navigation,
                resolve: m,
                logicalBotId,
                name: row.name,
                installations: removable,
                labels: removable.map((entry) => labelOf(entry.environmentId)),
                keeping: [],
              });
            }}
          />
        </GroupedSection>
      ) : null}
    </SettingsPage>
  );
}
