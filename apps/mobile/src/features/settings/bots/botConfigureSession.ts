import { useAtomValue } from "@effect/atom-react";
import {
  botConfigurationHosts,
  botHostKey,
  type BotConfigurationHost,
} from "@t3tools/client-runtime/bot-configuration";
import {
  botConfigurationScopeIssues,
  botConfigurationScopeKey,
} from "@t3tools/client-runtime/bot-configuration-scope";
import { resolveManagedBot } from "@t3tools/client-runtime/bot-manage-groups";
import type { LogicalBotHealth } from "@t3tools/client-runtime/bot-fleet-health";
import type { BotFleetHost } from "@t3tools/client-runtime/bot-fleet";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useGT } from "gt-react-native";
import * as Atom from "effect/reactivity/Atom";

import * as Dialog from "../../../components/ui/Dialog";

import { uuidv4 } from "../../../lib/uuid";
import { appAtomRegistry } from "../../../state/atom-registry";
import { botConfigurationScopeAtoms } from "../../../state/bot-fleet";
import { useEnvironments } from "../../../state/environments";
import { environmentPresentations } from "../../../state/presentation";
import { startBotConfigurationDraft, type BotConfigureSession } from "./botConfigure";
import { useBotFleet } from "./useBotFleet";

export const botConfigurationIds = { newGroupId: uuidv4, newOperationId: uuidv4 };

export const botConfigureSessionAtom = Atom.make<BotConfigureSession | null>(null).pipe(
  Atom.keepAlive,
);

export const readBotConfigureSession = () => appAtomRegistry.get(botConfigureSessionAtom);

/** Unsaved work a new session or leaving Configure would drop. */
export function botConfigureHasChanges(session: BotConfigureSession | null) {
  if (session === null || session.progress?.complete) return false;
  return Object.keys(session.draft.edits).length > 0;
}

export function startBotConfigure(logicalBotId: string, hosts: readonly BotConfigurationHost[]) {
  appAtomRegistry.set(botConfigureSessionAtom, {
    logicalBotId,
    draft: startBotConfigurationDraft(hosts),
    review: null,
    progress: null,
    saving: false,
  });
}

export function updateBotConfigure(
  logicalBotId: string,
  update: (session: BotConfigureSession) => BotConfigureSession,
) {
  const session = readBotConfigureSession();
  if (session?.logicalBotId !== logicalBotId) return;
  appAtomRegistry.set(botConfigureSessionAtom, update(session));
}

export function endBotConfigure(logicalBotId: string) {
  if (readBotConfigureSession()?.logicalBotId === logicalBotId)
    appAtomRegistry.set(botConfigureSessionAtom, null);
}

/** The logical Bot, its live configuration hosts and this Bot's session, if one is open. */
export function useBotConfiguration(logicalBotId: string) {
  const fleet = useBotFleet();
  const providers = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const stored = useAtomValue(botConfigureSessionAtom);
  const { environments } = useEnvironments();
  // Every enabled host, not the Settings filter: a hidden one may share a link group.
  const catalogs = useAtomValue(
    botConfigurationScopeAtoms(
      botConfigurationScopeKey(
        environments.filter((entry) => entry.entry.enabled).map((entry) => entry.environmentId),
      ),
    ),
  );
  const bot = resolveManagedBot(fleet.view.bots, logicalBotId);
  const hosts = bot ? botConfigurationHosts(bot, fleet.view.hosts, providers) : [];
  const byKey = new Map<string, BotConfigurationHost>(
    hosts.map((host) => [botHostKey(host), host]),
  );
  // An installation that vanished keeps its key (`environmentId` NUL `botId`) in a frozen review.
  const hostLabel = (key: string) =>
    fleet.hostLabel(
      byKey.get(key)?.environmentId ??
        (key.split("\0")[0] as BotConfigurationHost["environmentId"]),
    );
  const session = stored?.logicalBotId === logicalBotId ? stored : null;
  return {
    fleet,
    bot,
    hosts,
    providers,
    hostLabel,
    catalogs,
    session,
    /** Edits the visible hosts cannot review safely; Review and Save stay blocked while any remain. */
    scopeIssues: session ? botConfigurationScopeIssues(session.draft, hosts, catalogs) : [],
  };
}

type ConfigureRoutes = { SettingsBotConfigure: { readonly logicalBotId: string } };

/**
 * Opens multi-host Configure for a Bot. Its own unsaved changes resume; otherwise it starts over
 * with every editable environment selected. Another Bot's unsaved draft, including one for a wider
 * or narrower group of the same name, is only dropped after the user agrees.
 */
export function useOpenBotConfigure() {
  const gt = useGT();
  const navigation = useNavigation<NativeStackNavigationProp<ConfigureRoutes>>();
  const providers = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  return (bot: LogicalBotHealth, fleetHosts: readonly BotFleetHost[]) => {
    const open = () => {
      const resumable = readBotConfigureSession();
      if (resumable?.logicalBotId !== bot.logicalBotId || !botConfigureHasChanges(resumable))
        startBotConfigure(bot.logicalBotId, botConfigurationHosts(bot, fleetHosts, providers));
      navigation.navigate("SettingsBotConfigure", { logicalBotId: bot.logicalBotId });
    };
    const current = readBotConfigureSession();
    if (current?.logicalBotId === bot.logicalBotId || !botConfigureHasChanges(current)) {
      open();
      return;
    }
    if (current?.saving) {
      Dialog.alert(gt`Saving another Bot`, gt`Wait for the other Bot to finish saving first.`);
      return;
    }
    Dialog.alert(
      gt`Discard unsaved Bot changes?`,
      gt`Another Bot has configuration changes that have not been saved.`,
      [
        { text: gt`Keep them`, style: "cancel" },
        { text: gt`Discard and continue`, style: "destructive", onPress: open },
      ],
    );
  };
}
