import { botHostKey, type SharedBotField } from "@t3tools/client-runtime/bot-configuration";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useGT, useMessages } from "gt-react-native";
import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../../components/ui/Dialog";
import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { NavigationRow } from "../../../components/ui/NavigationRow";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { botCatalogsPending, botDisplayName } from "./botFleetPresentation";
import {
  botConfigureLocked,
  botConfigureSections,
  botFieldLabels,
  botHostBlock,
  botHostBlockLabels,
  botMissingSelection,
  botReviewIssueText,
  botScopeIssueText,
  changeBotConfigureDraft,
  discardBotConfigurationEdits,
  formatBotFieldValue,
  freezeBotConfigureReview,
  previewBotConfiguration,
  summarizeBotField,
  toggleBotConfigurationHost,
} from "./botConfigure";
import {
  botConfigurationIds,
  botConfigureHasChanges,
  endBotConfigure,
  readBotConfigureSession,
  startBotConfigure,
  updateBotConfigure,
  useBotConfiguration,
} from "./botConfigureSession";

export type SettingsBotConfigureParams = { readonly logicalBotId: string };

type ConfigureRoutes = {
  SettingsBotConfigureField: { readonly logicalBotId: string; readonly field: SharedBotField };
  SettingsBotConfigureReview: { readonly logicalBotId: string };
};

/**
 * Edits the shared fields of one logical Bot across the installations the user picks. Local
 * choices (project, skills, MCP tools, provider instance) and triggers stay with each host's own
 * editor on the Bot page.
 */
export function BotConfigureScreen(props: StaticScreenProps<SettingsBotConfigureParams>) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<NativeStackNavigationProp<ConfigureRoutes>>();
  const { logicalBotId } = props.route.params;
  const { fleet, bot, hosts, hostLabel, session, scopeIssues } = useBotConfiguration(logicalBotId);
  const hasChanges = botConfigureHasChanges(session);

  usePreventRemove(hasChanges, ({ data }) => {
    const current = readBotConfigureSession();
    if (current?.logicalBotId !== logicalBotId || !botConfigureHasChanges(current)) {
      navigation.dispatch(data.action);
      return;
    }
    if (current.saving) {
      Dialog.alert(gt`Saving changes`, gt`Wait for the save to finish before leaving.`);
      return;
    }
    Dialog.alert(
      gt`Discard changes?`,
      current.progress
        ? gt`Environments that already saved keep their changes. The rest will not be sent.`
        : gt`Your unsaved changes will be lost.`,
      [
        { text: gt`Keep editing`, style: "cancel" },
        {
          text: gt`Discard changes`,
          style: "destructive",
          onPress: () => {
            endBotConfigure(logicalBotId);
            navigation.dispatch(data.action);
          },
        },
      ],
    );
  });

  const title = bot ? botDisplayName(bot, fleet.view) : gt`Configure`;
  const scroll = (children: ReactNode) => (
    <SettingsScreen title={title} guardBack={hasChanges}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {children}
      </ScrollView>
    </SettingsScreen>
  );

  if (bot === undefined || session === null) {
    return scroll(
      <SettingsSection>
        <View className="gap-3 px-4 py-4">
          <Text className="text-base text-foreground-muted">
            {bot === undefined
              ? botCatalogsPending(fleet.view)
                ? gt`Loading Bot…`
                : gt`This Bot is no longer available in the environments you can see.`
              : gt`No configuration is open for this Bot.`}
          </Text>
          {bot !== undefined ? (
            <Button
              tone="secondary"
              size="compact"
              label={gt`Start configuring`}
              onPress={() => startBotConfigure(logicalBotId, hosts)}
            />
          ) : null}
        </View>
      </SettingsSection>,
    );
  }

  const { draft, progress } = session;
  const edited = Object.keys(draft.edits).length > 0;
  const locked = botConfigureLocked(session);
  const affected = edited ? previewBotConfiguration(draft, hosts).hosts.length : 0;
  const missing = botMissingSelection(draft, hosts);

  const toggle = (key: string) =>
    updateBotConfigure(logicalBotId, (current) =>
      changeBotConfigureDraft(current, (entry) => toggleBotConfigurationHost(entry, hosts, key)),
    );

  const openReview = () => {
    updateBotConfigure(logicalBotId, (current) =>
      freezeBotConfigureReview(current, hosts, botConfigurationIds),
    );
    navigation.navigate("SettingsBotConfigureReview", { logicalBotId });
  };

  const discard = () =>
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () =>
          updateBotConfigure(logicalBotId, (current) =>
            changeBotConfigureDraft(current, (entry) => discardBotConfigurationEdits(entry, hosts)),
          ),
      },
    ]);

  return scroll(
    <>
      {progress?.complete ? (
        <SettingsSection>
          <View className="gap-3 px-4 py-4">
            <Text textRole="body" className="text-foreground">
              {gt`All changes saved.`}
            </Text>
            <Button
              tone="primary"
              size="compact"
              label={gt`Configure again`}
              onPress={() => startBotConfigure(logicalBotId, hosts)}
            />
          </View>
        </SettingsSection>
      ) : locked ? (
        <SettingsSection>
          <View className="gap-3 px-4 py-4">
            <Text textRole="body" className="text-foreground">
              {session.saving ? gt`Saving changes…` : gt`A save has not finished.`}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`Finish or review it before making more changes. Environments that saved keep their changes.`}
            </Text>
            <Button tone="primary" size="compact" label={gt`Open review`} onPress={openReview} />
          </View>
        </SettingsSection>
      ) : null}
      <SettingsSection
        title={gt`Editing ${{ count: draft.selected.length - missing.length }} of ${{ total: hosts.length }} environments`}
        footer={
          edited
            ? gt`Review or discard staged changes to change which environments you edit.`
            : gt`Only the environments you select change, unless you choose to include linked ones.`
        }
      >
        {missing.map((key) => (
          <Text
            key={key}
            textRole="footnote"
            className="border-b border-border-subtle bg-grouped-card px-4 py-3 text-warning-foreground"
          >
            {botReviewIssueText({ kind: "missing", key }, hostLabel, m)}
          </Text>
        ))}
        {hosts.map((host, index) => {
          const key = botHostKey(host);
          const checked = draft.selected.includes(key);
          const block = botHostBlock(host);
          const disabled =
            edited || locked || (checked ? draft.selected.length === 1 : block !== undefined);
          return (
            <Pressable
              key={key}
              accessibilityRole="checkbox"
              accessibilityLabel={fleet.hostLabel(host.environmentId)}
              accessibilityHint={block ? m(botHostBlockLabels[block]) : undefined}
              accessibilityState={{ checked, disabled }}
              disabled={disabled}
              onPress={() => toggle(key)}
              className={
                index > 0
                  ? "min-h-14 flex-row items-center gap-3 border-t border-border-subtle bg-grouped-card px-4 py-3"
                  : "min-h-14 flex-row items-center gap-3 bg-grouped-card px-4 py-3"
              }
            >
              <EnvironmentMachineSymbol
                kind={fleet.hostKind(host.environmentId)}
                size={18}
                tintColorClassName="accent-foreground-muted"
              />
              <View className="min-w-0 flex-1 gap-0.5">
                <Text textRole="body" className="text-foreground" numberOfLines={2}>
                  {fleet.hostLabel(host.environmentId)}
                </Text>
                {block ? (
                  <Text textRole="footnote" className="text-foreground-muted" numberOfLines={2}>
                    {m(botHostBlockLabels[block])}
                  </Text>
                ) : null}
              </View>
              <SymbolView
                name={checked ? "checkmark.circle.fill" : "circle"}
                size={22}
                tintColorClassName={checked ? "accent-primary" : "accent-foreground-muted"}
                type="monochrome"
              />
            </Pressable>
          );
        })}
      </SettingsSection>
      {botConfigureSections.map((section) => (
        <SettingsSection key={section.title} title={m(section.title)}>
          {section.fields.map((field, index) => {
            const summary = summarizeBotField(hosts, draft.selected, field);
            const edit = draft.edits[field];
            const current = summary.same
              ? formatBotFieldValue(field, summary.value, m)
              : summary.values
                  .map(
                    (entry) =>
                      `${hostLabel(entry.key)} · ${formatBotFieldValue(field, entry.value, m)}`,
                  )
                  .join("\n");
            const link =
              summary.link === "linked"
                ? gt`Linked across ${{ count: summary.linkedCount }} environments`
                : summary.link === "partial"
                  ? gt`Different links`
                  : gt`Independent`;
            const subtitle = edit
              ? gt`Staged · ${{ value: formatBotFieldValue(field, edit.value, m) }}`
              : summary.same
                ? `${current} · ${link}`
                : `${gt`Mixed values`} · ${link}\n${current}`;
            return (
              <NavigationRow
                key={field}
                title={edit ? `${m(botFieldLabels[field])} •` : m(botFieldLabels[field])}
                subtitle={subtitle}
                subtitleNumberOfLines={edit ? 2 : 4}
                accessibilityLabel={[m(botFieldLabels[field]), edit ? gt`Edited` : null, subtitle]
                  .filter(Boolean)
                  .join(", ")}
                disabled={locked}
                className={index > 0 ? "border-t border-border-subtle" : undefined}
                onPress={() =>
                  navigation.navigate("SettingsBotConfigureField", { logicalBotId, field })
                }
              />
            );
          })}
        </SettingsSection>
      ))}
      <SettingsSection
        footer={gt`Project, skills, MCP tools, avatar and triggers stay with each environment. Edit them from the Bot page.`}
      >
        <View className="gap-3 px-4 py-4">
          {scopeIssues.map((issue) => (
            <Text
              key={JSON.stringify(issue)}
              textRole="footnote"
              className="text-warning-foreground"
            >
              {botScopeIssueText(issue, fleet.hostLabel, m)}
            </Text>
          ))}
          <Text textRole="footnote" className="text-foreground-muted">
            {edited
              ? gt`${{ count: affected }} of ${{ total: hosts.length }} environments affected`
              : gt`No pending changes`}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            <Button
              tone="primary"
              size="compact"
              label={gt`Review changes`}
              disabled={!edited || locked || scopeIssues.length > 0}
              onPress={openReview}
            />
            {edited && !locked ? (
              <Button tone="secondary" size="compact" label={gt`Discard`} onPress={discard} />
            ) : null}
          </View>
        </View>
      </SettingsSection>
    </>,
  );
}
