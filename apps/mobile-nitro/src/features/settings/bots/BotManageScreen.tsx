import { groupManagedBots, hasUngroupedNameMatch } from "@t3tools/client-runtime/bot-manage-groups";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural } from "gt-i18n";
import { useMemo, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../../i18n/messages.ts";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { ActionRow, Note, SettingsPage } from "../controls.tsx";
import { BotRowLine, CardBody } from "./BotFleetParts.tsx";
import { BotManageGroup } from "./BotManageGroup.tsx";
import {
  BOT_ROW_STATES,
  botManageEmptyText,
  botRowSummary,
  botRowStateLabel,
  buildBotFleetRows,
  environmentLabelLookup,
  filterBotRows,
  loadingBotFleetHosts,
  type BotRowState,
} from "./botFleetPresentation.logic.ts";
import { useBotFleet } from "./botFleetState.ts";
import { openBotConfigure, openNewBotDraft, type BotsNavigation } from "./botNavigation.ts";

/**
 * Every Bot in scope, over a row per environment when it runs on several. Searchable and filterable
 * by health and host.
 */
export function BotsManageScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<BotsNavigation>();
  const locale = useLocale();
  const { environments, view, creatable, commandable } = useBotFleet();
  const rows = useMemo(
    () => buildBotFleetRows({ ...view, bots: groupManagedBots(view.bots) }, environments, locale),
    [view, environments, locale],
  );
  const loading = loadingBotFleetHosts(view);
  const [query, setQuery] = useState("");
  const [state, setState] = useState<BotRowState | null>(null);
  const [environmentId, setEnvironmentId] = useState<EnvironmentId | null>(null);
  const labelOf = environmentLabelLookup(environments);
  const scopedEnvironmentId =
    environmentId !== null && environments.some((entry) => entry.environmentId === environmentId)
      ? environmentId
      : null;
  const matches = filterBotRows(
    rows,
    { query, state, environmentId: scopedEnvironmentId },
    environments,
  );
  const filtered = state !== null || scopedEnvironmentId !== null;
  const statusGroup = m(msg({ context: "filter menu heading" })`Status`);
  const environmentGroup = m(msg({ context: "filter menu heading" })`Environment`);
  const clear = () => {
    setState(null);
    setEnvironmentId(null);
  };

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        search={{ placeholder: m(msg("Search Bots or environments")), onChange: setQuery }}
        filters={{
          items: [
            {
              id: "state:all",
              title: m(msg("All statuses")),
              group: statusGroup,
              on: state === null,
            },
            ...BOT_ROW_STATES.map((entry) => ({
              id: `state:${entry}`,
              title: botRowStateLabel(entry, m),
              group: statusGroup,
              on: state === entry,
            })),
            ...(environments.length > 1
              ? [
                  {
                    id: "env:all",
                    title: m(msg("All environments")),
                    group: environmentGroup,
                    on: scopedEnvironmentId === null,
                  },
                  ...environments.map((entry) => ({
                    id: `env:${entry.environmentId}`,
                    title: entry.label,
                    group: environmentGroup,
                    on: scopedEnvironmentId === entry.environmentId,
                  })),
                ]
              : []),
          ],
          onSelect: (id) => {
            if (id === "state:all") setState(null);
            else if (id.startsWith("state:")) {
              const next = id.slice(6) as BotRowState;
              setState(state === next ? null : next);
            } else if (id === "env:all") setEnvironmentId(null);
            else if (id.startsWith("env:")) {
              const next = id.slice(4) as EnvironmentId;
              setEnvironmentId(scopedEnvironmentId === next ? null : next);
            }
          },
        }}
        {...(creatable.length === 0
          ? {}
          : {
              actions: {
                items: [{ id: "new", title: m(msg("New Bot")), systemImage: "plus" }],
                onSelect: () => openNewBotDraft(navigation),
              },
            })}
      />
      <SettingsPage>
        {environments.length === 0 ? (
          <Note>{m(msg("Connect an environment to view and create Bots."))}</Note>
        ) : null}
        {matches.length > 0 ? (
          <GroupedSection
            footer={m(
              hasUngroupedNameMatch(matches.map((row) => row.health))
                ? msg`${plural(
                    { count: matches.length },
                    {
                      one: part`${{ count: matches.length }} Bot · each Bot counts once across environments. Bots with the same name stay separate when one environment has more than one.`,
                      other: part`${{ count: matches.length }} Bots · each Bot counts once across environments. Bots with the same name stay separate when one environment has more than one.`,
                    },
                  )}`
                : msg`${plural(
                    { count: matches.length },
                    {
                      one: part`${{ count: matches.length }} Bot · each Bot counts once across environments.`,
                      other: part`${{ count: matches.length }} Bots · each Bot counts once across environments.`,
                    },
                  )}`,
            )}
          >
            {matches.map((row) =>
              row.installationCount > 1 ? (
                <BotManageGroup
                  key={row.logicalBotId}
                  row={row}
                  view={view}
                  environments={environments}
                  commandable={commandable}
                />
              ) : (
                <BotRowLine
                  key={row.logicalBotId}
                  row={row}
                  environments={environments}
                  detail={botRowSummary(row, labelOf, m)}
                  onPress={() =>
                    navigation.push("BotOverview", {
                      logicalBotId: row.logicalBotId,
                      name: row.name,
                    })
                  }
                  menu={{
                    items: [
                      {
                        id: "configure",
                        title: m(
                          msg({ context: "configure a Bot across environments" })`Configure`,
                        ),
                        group: "actions",
                        on: false,
                        systemImage: "slider.horizontal.3",
                      },
                    ],
                    onSelect: () => openBotConfigure(navigation, row),
                  }}
                />
              ),
            )}
          </GroupedSection>
        ) : environments.length > 0 ? (
          <GroupedSection>
            <CardBody>
              <Text fontSize={15} color={theme.secondary} numberOfLines={0}>
                {botManageEmptyText(rows.length, loading, m)}
              </Text>
            </CardBody>
            {filtered && rows.length > 0 ? (
              <ActionRow icon="xmark" title={m(msg("Clear filters"))} onPress={clear} />
            ) : null}
            {rows.length === 0 && loading.size === 0 && creatable.length > 0 ? (
              <ActionRow
                icon="plus"
                title={m(msg("New Bot"))}
                onPress={() => openNewBotDraft(navigation)}
              />
            ) : null}
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </View>
  );
}
