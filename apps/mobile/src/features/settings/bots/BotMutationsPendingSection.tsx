import { useAtomValue } from "@effect/atom-react";
import { botMutationView } from "@t3tools/client-runtime/bot-mutations";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useGT } from "gt-react-native";
import { useEffect } from "react";
import { View } from "react-native";

import { ListRow } from "../../../components/ui/ListRow";
import { SettingsSection } from "../components/SettingsSection";
import { botDisplayName } from "./botFleetPresentation";
import { botMutationKind, botMutationName } from "./BotMutationScreen";
import { botMutationsAtom, recoverBotMutations } from "./botMutationRuns";
import { useBotMutationDestinations } from "./botMutationSession";

/**
 * Saves this device started and did not finish, including ones read back after a restart. Only
 * plans that reach a host in the current scope are listed; nothing is sent until one is opened.
 */
export function BotMutationsPendingSection() {
  const gt = useGT();
  const navigation =
    useNavigation<NativeStackNavigationProp<{ SettingsBotMutation: { planId: string } }>>();
  const entries = useAtomValue(botMutationsAtom);
  const { fleet, destinations } = useBotMutationDestinations();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads plans stored on this device once per launch
  useEffect(() => {
    void recoverBotMutations();
  }, []);
  const inScope = new Set(fleet.view.hosts.map((host) => host.environmentId));
  const rows = [...entries.values()].filter(
    (entry) =>
      entry.stored &&
      entry.progress.plan.hosts.some((host) => inScope.has(host.environmentId)) &&
      !botMutationView(entry.progress, destinations, entry.credentials).complete,
  );
  if (rows.length === 0) return null;
  return (
    <SettingsSection
      title={gt`Unfinished Bot changes`}
      footer={gt`Nothing is sent until you open one and retry.`}
    >
      {rows.map((entry, index) => {
        const { plan } = entry.progress;
        const bot = fleet.view.bots.find(
          (candidate) => candidate.logicalBotId === plan.logicalBotId,
        );
        const name =
          botMutationName(entry.progress) ?? (bot ? botDisplayName(bot, fleet.view) : gt`Bot`);
        const kind = botMutationKind(entry.progress);
        const hosts = plan.hosts.map((host) => fleet.hostLabel(host.environmentId)).join(", ");
        return (
          <View
            key={plan.planId}
            className={index > 0 ? "border-t border-border-subtle" : undefined}
          >
            <ListRow
              label={name}
              description={
                kind === "create"
                  ? gt`Create on ${{ hosts }}`
                  : kind === "remove"
                    ? gt`Remove from ${{ hosts }}`
                    : gt`Trigger changes on ${{ hosts }}`
              }
              onPress={() => navigation.navigate("SettingsBotMutation", { planId: plan.planId })}
            />
          </View>
        );
      })}
    </SettingsSection>
  );
}
