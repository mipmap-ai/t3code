import { isSameNameBotGroup, owningLogicalBotId } from "@t3tools/client-runtime/bot-manage-groups";
import { needsBotHostUpdate } from "@t3tools/client-runtime/bot-editor";
import type { BotFleetView } from "@t3tools/client-runtime/bot-fleet";
import type { BotInstallationHealth } from "@t3tools/client-runtime/bot-fleet-health";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import { Icon } from "../../../ui/Icon.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { BotRowLine, botStateColor, environmentSymbol } from "./BotFleetParts.tsx";
import {
  botInstallationSummary,
  botRowStateLabel,
  botRowSummary,
  environmentLabelLookup,
  installationRowState,
  loadingBotFleetHosts,
  type BotFleetRow,
} from "./botFleetPresentation.logic.ts";
import { useUnfinishedBotConfigure } from "./botConfigureSession.ts";
import type { BotFleetEnvironmentInfo } from "./botFleetState.ts";
import { openBotConfigure, type BotsNavigation } from "./botNavigation.ts";

/**
 * A Bot on several environments: the parent edits all of them at once, and each row under it opens
 * that environment's own editor.
 */
export function BotManageGroup(props: {
  readonly row: BotFleetRow;
  readonly view: BotFleetView;
  readonly environments: readonly BotFleetEnvironmentInfo[];
  readonly commandable: ReadonlySet<EnvironmentId>;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<BotsNavigation>();
  const { row, view, environments } = props;
  const labelOf = environmentLabelLookup(environments);
  const byId = new Map(environments.map((entry) => [entry.environmentId, entry]));
  const overview = m(msg({ context: "Bot page" })`Overview`);
  // Bots grouped by name keep an Overview each: runs, history and triggers are never combined.
  const separate = isSameNameBotGroup(row.logicalBotId);
  const installations = row.environmentIds.flatMap((environmentId) =>
    row.health.installations.filter((entry) => entry.environmentId === environmentId),
  );
  const lines = installations.map((installation) => {
    const environment = byId.get(installation.environmentId);
    return {
      installation,
      environment,
      ...botInstallationSummary(
        installation,
        {
          name: row.name,
          label: labelOf(installation.environmentId),
          connected: environment?.connected === true,
          outdated: needsBotHostUpdate(environment?.presentation.serverConfig?.environment),
          canCommand: props.commandable.has(installation.environmentId),
        },
        m,
      ),
    };
  });
  // Unfinished work reopens even when no environment can be edited now, so it can be discarded.
  const unfinished = useUnfinishedBotConfigure(row.logicalBotId);
  const configurable = unfinished || lines.some((line) => line.editable);
  return (
    <View>
      <BotRowLine
        row={row}
        environments={environments}
        detail={botRowSummary(row, labelOf, m)}
        action={
          separate
            ? null
            : {
                label: overview,
                onPress: () =>
                  navigation.push("BotOverview", {
                    logicalBotId: row.logicalBotId,
                    name: row.name,
                  }),
              }
        }
        onPress={configurable ? () => openBotConfigure(navigation, row) : undefined}
      />
      {lines.map(({ installation, environment, editable, detail }) => (
        <View key={`${installation.environmentId}:${installation.botId}`}>
          <View layout={{ height: 1, marginLeft: 42 }} style={{ background: theme.separator }} />
          <InstallationLine
            installation={installation}
            view={view}
            label={labelOf(installation.environmentId)}
            environment={environment}
            editable={editable}
            detail={detail}
            onEdit={() =>
              navigation.push("ScheduledTask", {
                environmentId: installation.environmentId,
                taskId: null,
                botAction: "edit",
                botId: installation.botId,
              })
            }
            overview={
              separate
                ? {
                    label: overview,
                    onPress: () => {
                      const logicalBotId = owningLogicalBotId(view.bots, installation);
                      if (logicalBotId !== undefined)
                        navigation.push("BotOverview", {
                          logicalBotId,
                          name: installation.bot.name,
                        });
                    },
                  }
                : null
            }
          />
        </View>
      ))}
    </View>
  );
}

function InstallationLine(props: {
  readonly installation: BotInstallationHealth;
  readonly view: BotFleetView;
  readonly label: string;
  readonly environment: BotFleetEnvironmentInfo | undefined;
  readonly editable: boolean;
  readonly detail: string;
  readonly onEdit: () => void;
  readonly overview: { readonly label: string; readonly onPress: () => void } | null;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { installation, overview, editable, detail } = props;
  const state = installationRowState(installation, loadingBotFleetHosts(props.view));
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 42,
        paddingRight: overview === null ? 18 : 8,
        paddingTop: 9,
        paddingBottom: 9,
      }}
    >
      <Icon name={environmentSymbol(props.environment)} size={18} color={theme.secondary} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={editable ? theme.foreground : theme.secondary} numberOfLines={1}>
          {props.label}
        </Text>
        <View layout={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
          <Text fontSize={14} color={botStateColor(theme, state)}>
            {botRowStateLabel(state, m)}
          </Text>
          <Text fontSize={14} color={theme.secondary} numberOfLines={2} layout={{ flex: 1 }}>
            {`· ${detail}`}
          </Text>
        </View>
      </View>
      {editable ? <Icon name="chevron.right" size={14} color={theme.chevron} /> : null}
    </View>
  );
  const line = editable ? (
    <Pressable onPress={props.onEdit} layout={{ flex: 1 }}>
      {content}
    </Pressable>
  ) : (
    <View layout={{ flex: 1 }}>{content}</View>
  );
  return (
    <View layout={{ flexDirection: "row", alignItems: "center" }}>
      {line}
      {overview === null ? null : (
        <Pressable
          onPress={overview.onPress}
          layout={{ minHeight: 44, justifyContent: "center", paddingLeft: 4, paddingRight: 18 }}
        >
          <Text fontSize={15} fontWeight="medium" color={theme.primaryText}>
            {overview.label}
          </Text>
        </Pressable>
      )}
    </View>
  );
}
