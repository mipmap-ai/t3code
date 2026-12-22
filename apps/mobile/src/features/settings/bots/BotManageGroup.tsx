import { useAtomValue } from "@effect/atom-react";
import { isSameNameBotGroup, owningLogicalBotId } from "@t3tools/client-runtime/bot-manage-groups";
import type {
  BotInstallationHealth,
  LogicalBotHealth,
} from "@t3tools/client-runtime/bot-fleet-health";
import { useGT, useMessages } from "gt-react-native";
import { Fragment } from "react";
import { Platform, Pressable, View } from "react-native";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { RowPressable } from "../../../components/ui/RowPressable";
import {
  botConfigureHasChanges,
  botConfigureSessionAtom,
  useOpenBotConfigure,
} from "./botConfigureSession";
import {
  botDisplayName,
  botDisplayStatus,
  botGroupEditable,
  botInstallationActions,
  botIssueSummary,
  loadingHosts,
  primaryIssue,
} from "./botFleetPresentation";
import { BotStatusLabel, type useBotPalette } from "./BotFleetVisuals";
import { BotRow } from "./BotsFleetScreen";
import { useBotEditorLaunch } from "./useBotEditorLaunch";
import type { useBotFleet } from "./useBotFleet";

type Fleet = ReturnType<typeof useBotFleet>;
type Palette = ReturnType<typeof useBotPalette>;

function OverviewButton(props: { readonly label: string; readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.label}
      hitSlop={6}
      className="size-9 items-center justify-center android:mr-[-8px] android:min-h-[48px] android:min-w-[48px]"
      onPress={props.onPress}
    >
      <SymbolView
        name="info.circle"
        size={19}
        tintColorClassName="accent-icon-muted"
        type="monochrome"
      />
    </Pressable>
  );
}

/**
 * A Bot on several environments: the parent edits all of them at once, and each row under it opens
 * that environment's own editor.
 */
export function BotManageGroup(props: {
  readonly first: boolean;
  readonly bot: LogicalBotHealth;
  readonly fleet: Fleet;
  readonly palette: Palette;
  readonly detail: string | null;
  readonly onOpenOverview: (logicalBotId: string) => void;
}) {
  const gt = useGT();
  const { bot, fleet } = props;
  const openConfigure = useOpenBotConfigure();
  const session = useAtomValue(botConfigureSessionAtom);
  // Unfinished work reopens even when no environment can be edited now, so it can be discarded.
  const configurable =
    (session?.logicalBotId === bot.logicalBotId && botConfigureHasChanges(session)) ||
    botGroupEditable(bot.installations, {
      connected: fleet.hostConnected,
      outdated: fleet.hostOutdated,
      canCommand: fleet.canCommandBots,
    });
  const name = botDisplayName(bot, fleet.view);
  // Bots grouped by name keep an Overview each: runs, history and triggers are never combined.
  const separate = isSameNameBotGroup(bot.logicalBotId);
  return (
    <Fragment>
      <BotRow
        first={props.first}
        botId={bot.installations[0]?.botId ?? bot.logicalBotId}
        name={name}
        status={botDisplayStatus(bot, loadingHosts(fleet.view))}
        detail={props.detail}
        palette={props.palette}
        disabled={!configurable}
        accessibilityHint={
          configurable
            ? gt`Edit ${{ name }} on all ${{ count: bot.installations.length }} environments`
            : undefined
        }
        accessory={
          separate ? null : (
            <OverviewButton
              label={gt`Open ${{ name }} overview`}
              onPress={() => props.onOpenOverview(bot.logicalBotId)}
            />
          )
        }
        onPress={() => openConfigure(bot, fleet.view.hosts)}
      />
      {bot.installations.map((installation) => (
        <InstallationRow
          key={`${installation.environmentId}:${installation.botId}`}
          name={name}
          installation={installation}
          fleet={fleet}
          palette={props.palette}
          onOpenOverview={
            separate
              ? () => {
                  const owner = owningLogicalBotId(fleet.view.bots, installation);
                  if (owner !== undefined) props.onOpenOverview(owner);
                }
              : null
          }
        />
      ))}
    </Fragment>
  );
}

function InstallationRow(props: {
  readonly name: string;
  readonly installation: BotInstallationHealth;
  readonly fleet: Fleet;
  readonly palette: Palette;
  readonly onOpenOverview: (() => void) | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const editor = useBotEditorLaunch();
  const { fleet, installation } = props;
  const { environmentId, botId } = installation;
  const label = fleet.hostLabel(environmentId);
  const catalog = fleet.catalogs.get(environmentId);
  const loading = loadingHosts(fleet.view);
  const actions = botInstallationActions({
    connected: fleet.hostConnected(environmentId),
    outdated: fleet.hostOutdated(environmentId),
    canCommand: fleet.canCommandBots(environmentId),
    canEditTriggers: false,
  });
  // The editor needs this host's triggers, so it waits for the catalog instead of showing none.
  const editable = actions.changeBot && catalog !== undefined;
  const issue = primaryIssue(installation, loading);
  const reason =
    actions.notice === "offline"
      ? gt`Not connected`
      : actions.notice === "outdated"
        ? gt`Update this environment to edit its Bots.`
        : actions.notice === "denied"
          ? gt`View only`
          : null;
  const detail = [
    installation.bot.name === props.name ? null : installation.bot.name,
    reason ??
      (issue ? botIssueSummary(issue, fleet.hostLabel, m) : installation.bot.modelSelection.model),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <View className="flex-row items-center border-t border-border-subtle bg-grouped-card pl-10">
      <RowPressable
        accessibilityRole="button"
        accessibilityLabel={gt`Edit ${{ name: installation.bot.name }} on ${{ host: label }}`}
        accessibilityHint={detail}
        accessibilityState={{ disabled: !editable }}
        disabled={!editable}
        className="min-w-0 flex-1"
        onPress={() =>
          editor.editBot(
            { environmentId, label },
            catalog?.bots?.find((entry) => entry.id === botId) ?? installation.bot,
            (catalog?.tasks ?? []).filter((task) => task.botId === botId),
          )
        }
      >
        <View className="min-h-14 flex-row items-center gap-3 py-2.5 pr-4">
          <EnvironmentMachineSymbol
            kind={fleet.hostKind(environmentId)}
            size={18}
            tintColorClassName={
              Platform.OS === "android" ? "accent-primary" : "accent-foreground-muted"
            }
          />
          <View className="min-w-0 flex-1 gap-0.5">
            <Text textRole="body" className="text-foreground" numberOfLines={1}>
              {label}
            </Text>
            <View className="flex-row flex-wrap items-center gap-x-1.5">
              <BotStatusLabel
                status={botDisplayStatus(installation, loading)}
                palette={props.palette}
              />
              <Text
                textRole="footnote"
                className="shrink text-foreground-muted"
                numberOfLines={2}
              >{`· ${detail}`}</Text>
            </View>
          </View>
          {editable ? (
            <SymbolView
              name="chevron.right"
              size={15}
              tintColorClassName="accent-chevron"
              type="monochrome"
              weight="semibold"
            />
          ) : null}
        </View>
      </RowPressable>
      {props.onOpenOverview ? (
        <View className="pr-3">
          <OverviewButton
            label={gt`Open ${{ name: installation.bot.name }} overview on ${{ host: label }}`}
            onPress={props.onOpenOverview}
          />
        </View>
      ) : null}
    </View>
  );
}
