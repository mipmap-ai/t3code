import {
  missingBotReviewHosts,
  saveBotConfiguration,
  type BotConfigurationPatch,
  type BotHostReview,
} from "@t3tools/client-runtime/bot-configuration";
import { botConfigurationScopeIssues } from "@t3tools/client-runtime/bot-configuration-scope";
import { installationKey } from "@t3tools/client-runtime/bot-identity";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  StackActions,
  useNavigation,
  usePreventRemove,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useEffectEvent } from "react";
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
  beginBotConfigureSave,
  botConfigureReviewExit,
  botConfigureReviewOutdated,
  botFieldLabels,
  botHostSaveState,
  botLinkPeersAfter,
  botMissingSelection,
  botNeedsReviewReason,
  botPendingRepairs,
  botRemainingHosts,
  botRepairReach,
  botReviewIssueText,
  botScopeIssueText,
  botStrandedHosts,
  canSendBotConfiguration,
  canStopBotConfigureRetry,
  formatBotFieldValue,
  isBotDriftIssue,
  reviewBotConfigureAgain,
  settleBotConfigureSave,
  type BotConfigureSession,
  type BotHostSaveState,
} from "./botConfigure";
import {
  botConfigurationIds,
  endBotConfigure,
  readBotConfigureSession,
  startBotConfigure,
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
  const { fleet, hosts, hostLabel, catalogs, session, scopeIssues } =
    useBotConfiguration(logicalBotId);
  const command = useAtomCommand(serverEnvironment.patchBotConfig, {
    label: "Bot configuration",
    reportFailure: false,
  });
  const review = session?.review ?? null;
  const progress = session?.progress ?? null;
  const saving = session?.saving ?? false;
  // Reviewed installations still owed a step that the live hosts no longer show; nothing is sent
  // until each exact one is back, so its operation id and the progress so far are kept.
  const missing = review ? missingBotReviewHosts(review, progress, hosts) : [];
  // After partial progress, a missing installation may never return; this is the way out.
  const stranded = session ? botStrandedHosts(session, hosts) : [];

  const send = async (patch: BotConfigurationPatch) => {
    const result = await command({ environmentId: patch.environmentId, input: patch.input });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return result.value;
  };

  const save = async () => {
    const current = readBotConfigureSession();
    if (current?.logicalBotId !== logicalBotId || current.review === null) return;
    // Refused when the hosts moved since this review was shown: nothing is sent until it is redone.
    const started = beginBotConfigureSave(
      current,
      hosts,
      botConfigurationScopeIssues(current.draft, hosts, catalogs).length,
    );
    if (started === null) return;
    const frozen = current.review;
    updateBotConfigure(logicalBotId, (entry) => (entry === current ? started : entry));
    if (readBotConfigureSession() !== started) return;
    const previousProgress = current.progress ?? undefined;
    try {
      const next = await saveBotConfiguration(
        frozen,
        hosts,
        send,
        botConfigurationIds,
        previousProgress,
      );
      updateBotConfigure(logicalBotId, (entry) => settleBotConfigureSave(entry, frozen, next));
    } catch (error) {
      updateBotConfigure(logicalBotId, (entry) => settleBotConfigureSave(entry, frozen));
      Dialog.alert(gt`Could not save changes`, String(error));
    }
  };

  /** Compares the same edits against what every host holds now, and plans them again. */
  const reviewAgain = () =>
    updateBotConfigure(logicalBotId, (current) =>
      reviewBotConfigureAgain(current, hosts, botConfigurationIds),
    );

  const finish = () => {
    if (readBotConfigureSession()?.saving) return;
    endBotConfigure(logicalBotId);
    navigation.dispatch(StackActions.pop(2));
  };

  const guarded = saving || progress?.complete === true;
  usePreventRemove(guarded, ({ data }) => {
    const current = readBotConfigureSession();
    switch (botConfigureReviewExit(current?.logicalBotId === logicalBotId ? current : null)) {
      case "wait":
        Dialog.alert(gt`Saving changes`, gt`Wait for the save to finish before leaving.`);
        return;
      case "restart":
        // The saved edits are finished; Configure continues from current values.
        startBotConfigure(logicalBotId, hosts);
        break;
      case "leave":
        break;
    }
    navigation.dispatch(data.action);
  });

  const discard = () =>
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep reviewing`, style: "cancel" },
      { text: gt`Discard changes`, style: "destructive", onPress: finish },
    ]);

  // Reads the live hosts when confirmed, not the ones on screen when the dialog opened.
  const confirmStopRetrying = useEffectEvent((opened: BotConfigureSession) => {
    if (
      navigation.isFocused() &&
      canStopBotConfigureRetry(opened, readBotConfigureSession(), hosts)
    )
      finish();
  });

  const stopRetrying = () => {
    const opened = readBotConfigureSession();
    if (opened?.logicalBotId !== logicalBotId || botStrandedHosts(opened, hosts).length === 0)
      return;
    Dialog.alert(
      gt`Stop retrying?`,
      gt`Changes that were saved stay saved, and requests that got no answer may already have applied. Nothing else will be sent, and the remaining changes are discarded.`,
      [
        { text: gt`Keep waiting`, style: "cancel" },
        {
          text: gt`Stop retrying`,
          style: "destructive",
          onPress: () => confirmStopRetrying(opened),
        },
      ],
    );
  };

  const stateLabel: Record<BotHostSaveState, string> = {
    saved: gt`Saved`,
    pending: gt`Not saved yet`,
    needsReview: gt`Needs review`,
    waiting: gt`Link not removed yet`,
    missing: gt`Not in view`,
    unsent: "",
  };

  const hostSection = (host: BotHostReview) => {
    const state = botHostSaveState(host.key, progress, missing);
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
    const outdated = !saving && botConfigureReviewOutdated(session, hosts);
    const drift = !outdated && review.issues.some(isBotDriftIssue);
    const missingSelection = botMissingSelection(session.draft, hosts);
    const needsReview = (progress?.needsReview.length ?? 0) > 0;
    // Before the first send a vanished host already reads as outdated; after it, Retry waits.
    // A vanished link repair is explained with the other repairs below.
    const repairs = botPendingRepairs(review, progress);
    const waitingFor =
      progress === null || outdated || needsReview
        ? []
        : missing.filter(
            (key) =>
              !repairs.some(
                (repair) => installationKey(repair.environmentId, repair.botId) === key,
              ),
          );
    // A saved installation in a touched link group must be shown again so its links can be checked.
    const hiddenSaved = waitingFor.filter((key) => progress?.applied.includes(key));
    const hiddenOwed = waitingFor.filter((key) => !hiddenSaved.includes(key));
    const done =
      progress?.complete === true ||
      (review.ready && review.hosts.length === 0 && review.deferred.length === 0);
    const remaining = progress ? botRemainingHosts(progress) : 0;
    const retryHint = (host: string) =>
      progress
        ? gt`${{ host }} is connected again. Retry to end its link.`
        : gt`${{ host }} is connected again. Its link ends when you save.`;
    return (
      <>
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          {progress?.complete
            ? gt`All changes saved.`
            : progress
              ? gt`Some changes are not saved yet. Your draft is kept, and saved environments are not sent again.`
              : gt`Check the values and links for each environment before saving.`}
        </Text>
        {outdated ? (
          <SettingsSection title={gt`Settings changed since this review`}>
            <View className="gap-3 px-4 py-3">
              <Text textRole="footnote" className="text-foreground">
                {gt`An environment changed its settings, links, permission or connection after this review was prepared. Nothing has been sent. Review again to compare your edits with the newest settings; your edits are kept.`}
              </Text>
              <Button
                tone="primary"
                size="compact"
                label={gt`Review again`}
                onPress={reviewAgain}
              />
            </View>
          </SettingsSection>
        ) : null}
        {waitingFor.length > 0 ? (
          <SettingsSection title={gt`Waiting for environments`}>
            <View className="gap-2 px-4 py-3">
              {hiddenOwed.map((key) => (
                <Text key={key} textRole="footnote" className="text-foreground">
                  {gt`${{ host: hostLabel(key) }} no longer shows this Bot here, or the environment filter hides it.`}
                </Text>
              ))}
              {hiddenSaved.map((key) => (
                <Text key={key} textRole="footnote" className="text-foreground">
                  {gt`${{ host: hostLabel(key) }} stays saved, but it must be back in this view so its links can be checked before anything else is sent.`}
                </Text>
              ))}
              <Text textRole="footnote" className="text-foreground-muted">
                {gt`Nothing more is sent until it is back. Your saved progress is kept, and Retry continues the same changes then.`}
              </Text>
            </View>
          </SettingsSection>
        ) : null}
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
              {missingSelection.length > 0 ? (
                <Text textRole="footnote" className="text-foreground-muted">
                  {gt`To choose other environments, keep editing and discard the staged changes.`}
                </Text>
              ) : null}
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
        {repairs.length > 0 ? (
          <SettingsSection
            title={gt`Links still to remove`}
            footer={gt`These environments keep their values. The edit finishes once their links are removed; nothing retries on its own.`}
          >
            {repairs.map((repair, index) => {
              const key = installationKey(repair.environmentId, repair.botId);
              const host = hostLabel(key);
              const reach = botRepairReach(repair, hosts);
              const text = {
                ready: retryHint(host),
                offline: gt`${{ host }} is offline. Retry after it reconnects to end its link.`,
                denied: gt`You do not have permission to change Bots on ${{ host }}. Retry after your access is restored to end its link.`,
                stale: gt`${{ host }} has not reported its current settings. Retry once it has to end its link.`,
                unsupported: gt`${{ host }} must be updated before its link can be removed.`,
                missing: gt`${{ host }} no longer shows this Bot. Retry after it is back to end its link.`,
              }[reach];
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
                  {text}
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
                saving ||
                outdated ||
                missing.length > 0 ||
                scopeIssues.length > 0 ||
                !canSendBotConfiguration(review, progress)
              }
              onPress={() => void save()}
            />
          )}
          {stranded.length > 0 ? (
            <Button tone="secondary" label={gt`Stop retrying`} onPress={stopRetrying} />
          ) : null}
          {progress === null && !done && !saving ? (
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
    <SettingsScreen title={gt`Review changes`} guardBack={guarded}>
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
