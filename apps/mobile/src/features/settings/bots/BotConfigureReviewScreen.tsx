import {
  reviewBotConfiguration,
  saveBotConfiguration,
  type BotConfigurationPatch,
  type BotHostReview,
} from "@t3tools/client-runtime/bot-configuration";
import { installationKey } from "@t3tools/client-runtime/bot-identity";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../../components/ui/Dialog";
import { AppText as Text } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import {
  botFieldLabels,
  botHostSaveState,
  botLinkPeersAfter,
  botNeedsReviewReason,
  botReviewIssueText,
  botScopeIssueText,
  canSendBotConfiguration,
  formatBotFieldValue,
  isBotDriftIssue,
  rebaseBotConfigurationDraft,
  type BotHostSaveState,
} from "./botConfigure";
import {
  botConfigurationIds,
  endBotConfigure,
  readBotConfigureSession,
  updateBotConfigure,
  useBotConfiguration,
} from "./botConfigureSession";

export type SettingsBotConfigureReviewParams = { readonly logicalBotId: string };

/**
 * The frozen plan for every installation it writes, including hosts outside the selection, then
 * each host's save outcome. Retry resends only what has no answer; anything that conflicted or
 * moved needs a fresh review from current values before more is sent.
 */
export function BotConfigureReviewScreen(
  props: StaticScreenProps<SettingsBotConfigureReviewParams>,
) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { logicalBotId } = props.route.params;
  const { fleet, hosts, hostLabel, session, scopeIssues } = useBotConfiguration(logicalBotId);
  const command = useAtomCommand(serverEnvironment.patchBotConfig, {
    label: "Bot configuration",
    reportFailure: false,
  });
  const review = session?.review ?? null;
  const progress = session?.progress ?? null;
  const saving = session?.saving ?? false;

  const send = async (patch: BotConfigurationPatch) => {
    const result = await command({ environmentId: patch.environmentId, input: patch.input });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  };

  const save = async () => {
    const current = readBotConfigureSession();
    if (current?.logicalBotId !== logicalBotId || current.review === null || current.saving) return;
    const frozen = current.review;
    updateBotConfigure(logicalBotId, (entry) => ({ ...entry, saving: true }));
    try {
      const next = await saveBotConfiguration(
        frozen,
        hosts,
        send,
        botConfigurationIds,
        current.progress ?? undefined,
      );
      updateBotConfigure(logicalBotId, (entry) =>
        entry.review === frozen ? { ...entry, saving: false, progress: next } : entry,
      );
    } catch (error) {
      updateBotConfigure(logicalBotId, (entry) => ({ ...entry, saving: false }));
      Dialog.alert(gt`Could not save changes`, String(error));
    }
  };

  /** Compares the same edits against what every host holds now, and plans them again. */
  const reviewAgain = () =>
    updateBotConfigure(logicalBotId, (current) => {
      if (current.saving) return current;
      const draft = rebaseBotConfigurationDraft(current.draft, hosts);
      return {
        ...current,
        draft,
        review: reviewBotConfiguration(draft, hosts, botConfigurationIds),
        progress: null,
      };
    });

  const finish = () => {
    endBotConfigure(logicalBotId);
    navigation.dispatch(StackActions.pop(2));
  };

  const discard = () =>
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep reviewing`, style: "cancel" },
      { text: gt`Discard changes`, style: "destructive", onPress: finish },
    ]);

  const stateLabel: Record<BotHostSaveState, string> = {
    saved: gt`Saved`,
    pending: gt`Not saved yet`,
    needsReview: gt`Needs review`,
    waiting: gt`Waiting to reconnect`,
    unsent: "",
  };

  const hostSection = (host: BotHostReview) => {
    const state = botHostSaveState(host.key, progress);
    const notes = [
      host.outsideSelection ? gt`Outside your selection` : null,
      host.linkOnly ? gt`Link only · value unchanged` : null,
    ].filter((note): note is string => note !== null);
    return (
      <SettingsSection
        key={host.key}
        title={hostLabel(host.key)}
        trailing={
          state === "unsent" ? undefined : (
            <Text
              textRole="footnote"
              className={
                state === "saved"
                  ? "text-success-foreground"
                  : state === "needsReview"
                    ? "text-danger-foreground"
                    : "text-warning-foreground"
              }
            >
              {stateLabel[state]}
            </Text>
          )
        }
      >
        {notes.length > 0 || state === "needsReview" ? (
          <View className="gap-1 px-4 py-3">
            {notes.map((note) => (
              <Text key={note} textRole="footnote" className="text-foreground-muted">
                {note}
              </Text>
            ))}
            {state === "needsReview" && progress ? (
              <Text textRole="footnote" className="text-danger-foreground">
                {botNeedsReviewReason(host.key, progress, m)}
              </Text>
            ) : null}
          </View>
        ) : null}
        {host.values.map((change, index) => (
          <View
            key={`value:${change.field}`}
            className={
              index > 0 || notes.length > 0 || state === "needsReview"
                ? "gap-1 border-t border-border-subtle px-4 py-3"
                : "gap-1 px-4 py-3"
            }
          >
            <Text textRole="body" className="font-t3-medium text-foreground">
              {m(botFieldLabels[change.field])}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted" numberOfLines={6}>
              {gt`Before · ${{ value: formatBotFieldValue(change.field, change.from, m) }}`}
            </Text>
            <Text textRole="footnote" className="text-foreground" numberOfLines={6}>
              {gt`After · ${{ value: formatBotFieldValue(change.field, change.to, m) }}`}
            </Text>
          </View>
        ))}
        {review
          ? host.links.map((change) => {
              const peers =
                change.to === null
                  ? []
                  : botLinkPeersAfter(review, change.field, change.to, host.key);
              return (
                <View
                  key={`link:${change.field}`}
                  className="gap-1 border-t border-border-subtle px-4 py-3"
                >
                  <Text textRole="body" className="text-foreground">
                    {m(botFieldLabels[change.field])}
                  </Text>
                  <Text textRole="footnote" className="text-foreground-muted">
                    {change.to === null
                      ? gt`Becomes independent`
                      : peers.length > 0
                        ? gt`Linked with ${{ hosts: peers.map(hostLabel).join(", ") }}`
                        : gt`Linked`}
                  </Text>
                </View>
              );
            })
          : null}
      </SettingsSection>
    );
  };

  const content = () => {
    if (session === null || review === null)
      return (
        <SettingsSection>
          <View className="gap-3 px-4 py-4">
            <Text className="text-base text-foreground-muted">
              {session === null
                ? gt`No configuration is open for this Bot.`
                : gt`Your changes were edited after this review. Review them again.`}
            </Text>
            {session !== null ? (
              <Button
                tone="primary"
                size="compact"
                label={gt`Review again`}
                onPress={reviewAgain}
              />
            ) : null}
          </View>
        </SettingsSection>
      );
    const ordered = [
      ...review.hosts.filter((host) => !host.outsideSelection),
      ...review.hosts.filter((host) => host.outsideSelection),
    ];
    const drift = review.issues.some(isBotDriftIssue);
    const needsReview = (progress?.needsReview.length ?? 0) > 0;
    const done =
      progress?.complete === true ||
      (review.ready && review.hosts.length === 0 && review.deferred.length === 0);
    const remaining = progress ? progress.retry.length + progress.deferred.length : 0;
    return (
      <>
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          {progress?.complete
            ? gt`All changes saved.`
            : progress
              ? gt`Some changes are not saved yet. Your draft is kept, and saved environments are not sent again.`
              : gt`Check the values and links for each environment before saving.`}
        </Text>
        {review.issues.length + scopeIssues.length > 0 ? (
          <SettingsSection title={gt`Before you can save`}>
            <View className="gap-2 px-4 py-3">
              {scopeIssues.map((issue) => (
                <Text
                  key={JSON.stringify(issue)}
                  textRole="footnote"
                  className="text-warning-foreground"
                >
                  {botScopeIssueText(issue, fleet.hostLabel, m)}
                </Text>
              ))}
              {review.issues.map((issue) => (
                <Text key={JSON.stringify(issue)} textRole="footnote" className="text-foreground">
                  {botReviewIssueText(issue, hostLabel, m)}
                </Text>
              ))}
              {drift ? (
                <Button
                  tone="secondary"
                  size="compact"
                  label={gt`Compare with newest values`}
                  onPress={reviewAgain}
                />
              ) : null}
            </View>
          </SettingsSection>
        ) : null}
        {ordered.length === 0 ? (
          <SettingsSection>
            <Text className="px-4 py-4 text-base text-foreground-muted">
              {gt`Nothing to change. The environments already have these settings.`}
            </Text>
          </SettingsSection>
        ) : (
          ordered.map(hostSection)
        )}
        {review.deferred.length > 0 ? (
          <SettingsSection
            title={gt`Waiting for offline environments`}
            footer={gt`The edit finishes once these links are removed.`}
          >
            {review.deferred.map((repair, index) => {
              const key = installationKey(repair.environmentId, repair.botId);
              return (
                <Text
                  key={key}
                  textRole="footnote"
                  className={
                    index > 0
                      ? "border-t border-border-subtle px-4 py-3 text-foreground"
                      : "px-4 py-3 text-foreground"
                  }
                >
                  {gt`${{ host: hostLabel(key) }} keeps its value. Its link ends when it reconnects.`}
                </Text>
              );
            })}
          </SettingsSection>
        ) : null}
        <View className="flex-row flex-wrap gap-2">
          {done ? (
            <Button tone="primary" label={gt`Done`} onPress={finish} />
          ) : needsReview ? (
            <Button
              tone="primary"
              label={gt`Review again`}
              disabled={saving}
              onPress={reviewAgain}
            />
          ) : (
            <Button
              tone="primary"
              label={progress ? gt`Retry ${{ count: remaining }} remaining` : gt`Save changes`}
              loading={saving}
              disabled={
                saving || scopeIssues.length > 0 || !canSendBotConfiguration(review, progress)
              }
              onPress={() => void save()}
            />
          )}
          {progress === null && !done ? (
            <>
              <Button
                tone="secondary"
                label={gt`Keep editing`}
                onPress={() => navigation.goBack()}
              />
              <Button tone="secondary" label={gt`Discard`} onPress={discard} />
            </>
          ) : null}
        </View>
      </>
    );
  };

  return (
    <SettingsScreen title={gt`Review changes`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {content()}
      </ScrollView>
    </SettingsScreen>
  );
}
