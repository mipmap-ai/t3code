import { useAtomValue } from "@effect/atom-react";
import { createEmptyBotTriggerDraft } from "@t3tools/client-runtime/bot-trigger-draft";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { useNowMinuteMs } from "../../../lib/clock";
import { uuidv4 } from "../../../lib/uuid";
import { BotTriggerEditor } from "../components/BotTriggerEditor";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { newBotSessionAtom, readNewBotSession, updateNewBotDraft } from "./botMutationRuns";
import { newBotTriggerEditable, putNewBotTrigger, removeNewBotTrigger } from "./botNewBot";
import { useNewBotHosts } from "./BotNewScreen";

export type SettingsBotNewTriggerParams = { readonly key: string | null };

/**
 * One New Bot trigger in the regular trigger editor, plus which environments get it. Each one
 * gets its own copy; signing secrets are entered per environment on the New Bot page.
 */
export function BotNewTriggerScreen(props: StaticScreenProps<SettingsBotNewTriggerParams>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const nowMs = useNowMinuteMs(true);
  const session = useAtomValue(newBotSessionAtom);
  const { fleet, contexts } = useNewBotHosts();
  const existing = session?.draft.triggers.find((entry) => entry.key === props.route.params.key);
  const [initial] = useState(() => {
    if (existing) {
      const { draft } = existing;
      // The editor validates signed hooks against a secret it never shows; secrets are per host.
      return draft.signatureEnabled ? { ...draft, hasStoredSecret: true } : draft;
    }
    return createEmptyBotTriggerDraft(uuidv4, { nowMs });
  });
  const [hosts, setHosts] = useState<readonly EnvironmentId[]>(
    () => existing?.hosts ?? session?.draft.hosts.map((host) => host.environmentId) ?? [],
  );

  if (session === null || session.planId !== null || (existing && !newBotTriggerEditable(existing)))
    return (
      <SettingsScreen title={gt`Trigger`}>
        <Text className="px-5 pt-4 text-base text-foreground-muted">
          {gt`This trigger can no longer be edited here.`}
        </Text>
      </SettingsScreen>
    );

  const { draft } = session;
  const targets = hosts.filter((host) => draft.hosts.some((entry) => entry.environmentId === host));
  const targetContexts = targets.flatMap((host) => {
    const context = contexts.get(host);
    return context ? [context] : [];
  });
  const zones = new Set(targetContexts.map((context) => context.timeZone ?? ""));
  const key = existing?.key ?? initial.id;

  const apply = (updated: typeof initial) => {
    const current = readNewBotSession();
    if (current === null || current.planId !== null) return;
    updateNewBotDraft((value) =>
      putNewBotTrigger(value, {
        key,
        draft: { ...updated, hasStoredSecret: false },
        hosts: targets,
        secrets: existing?.secrets ?? {},
      }),
    );
    navigation.goBack();
  };

  return (
    <SettingsScreen title={existing ? gt`Edit trigger` : gt`Add trigger`}>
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
          title={gt`Environments`}
          footer={
            zones.size > 1
              ? gt`These environments use different time zones. Fixed times run at that time in each environment's own zone.`
              : draft.cloudMode === "any"
                ? gt`On a cloud-any Bot, one of these environments runs each time.`
                : gt`Each environment runs its own copy.`
          }
        >
          {draft.hosts.map((host, index) => (
            <View
              key={host.environmentId}
              className={index > 0 ? "border-t border-border-subtle" : undefined}
            >
              <ListToggleRow
                label={fleet.hostLabel(host.environmentId)}
                value={targets.includes(host.environmentId)}
                onValueChange={(on) =>
                  setHosts((current) =>
                    on
                      ? [
                          ...current.filter((entry) => entry !== host.environmentId),
                          host.environmentId,
                        ]
                      : current.filter((entry) => entry !== host.environmentId),
                  )
                }
              />
            </View>
          ))}
        </SettingsSection>
        <BotTriggerEditor
          key={key}
          botName={draft.name}
          environmentLabel={targets.map(fleet.hostLabel).join(", ") || gt`No environment`}
          botEnabled
          isCloudBot={draft.cloudMode !== "local"}
          isNew={existing === undefined}
          initialDraft={initial}
          liveTask={null}
          timeZone={targetContexts[0]?.timeZone}
          offersOnce={
            targetContexts.length > 0 && targetContexts.every((context) => context.offersOnce)
          }
          webhookDenial={targetContexts.find((context) => context.webhookDenial)?.webhookDenial}
          disabled={targets.length === 0}
          renderWebhookDetails={() => (
            <Text className="px-4 pb-3 text-sm text-foreground-muted">
              {gt`Each environment shows its own webhook address after saving. Signature checks and secrets are set on the New Bot page.`}
            </Text>
          )}
          onApply={apply}
          onCancel={() => navigation.goBack()}
          onRemove={
            existing
              ? () => {
                  updateNewBotDraft((value) => removeNewBotTrigger(value, existing.key));
                  navigation.goBack();
                }
              : undefined
          }
        />
      </ScrollView>
    </SettingsScreen>
  );
}
