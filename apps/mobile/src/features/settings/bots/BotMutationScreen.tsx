import { useAtomValue } from "@effect/atom-react";
import {
  botMutationView,
  type BotMutationProgress,
  type BotMutationView,
} from "@t3tools/client-runtime/bot-mutations";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  StackActions,
  useNavigation,
  usePreventRemove,
  type StaticScreenProps,
} from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useGT } from "gt-react-native";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../../components/ui/Dialog";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { botDisplayName } from "./botFleetPresentation";
import { botStepStateText, botStepToneClass, useBotStepDescription } from "./BotMutationParts";
import {
  botMutationsAtom,
  correctNewBotMutation,
  discardBotMutation,
  newBotSessionAtom,
  readBotMutation,
  readNewBotSession,
  runBotMutation,
  setBotMutationCredential,
  setNewBotSession,
} from "./botMutationRuns";
import { useBotMutationDestinations, useBotMutationSend } from "./botMutationSession";
import { newBotDraftFromProgress } from "./botNewBot";

export type SettingsBotMutationParams = { readonly planId: string };

/** What the plan does, by its own steps. */
export function botMutationKind(progress: BotMutationProgress) {
  const steps = progress.plan.hosts.flatMap((host) => host.steps.map(({ step }) => step.type));
  if (steps.includes("createBot")) return "create" as const;
  if (steps.length > 0 && steps.every((type) => type === "deleteBot")) return "remove" as const;
  return "triggers" as const;
}

export function botMutationName(progress: BotMutationProgress) {
  for (const host of progress.plan.hosts)
    for (const { step } of host.steps) if (step.type === "createBot") return step.bot.name;
  return null;
}

/** A step was sent without an answer, so replanning it could apply it twice. */
export const botMutationHasUncertain = (view: BotMutationView) =>
  view.hosts.some((host) => host.steps.some((step) => step.state.kind === "uncertain"));

/**
 * The frozen change per environment and per step, then each step's outcome. Saving and every
 * retry run only on a press, after fresh connection, permission and scope checks; applied steps
 * are never sent again.
 */
export function BotMutationScreen(props: StaticScreenProps<SettingsBotMutationParams>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<NativeStackNavigationProp<{ SettingsBotNew: undefined }>>();
  const { planId } = props.route.params;
  const entry = useAtomValue(botMutationsAtom).get(planId);
  const newBot = useAtomValue(newBotSessionAtom);
  const { fleet, destinations } = useBotMutationDestinations();
  const send = useBotMutationSend();
  const describe = useBotStepDescription();
  const running = entry?.running ?? false;
  const unsentReview =
    entry !== undefined &&
    !entry.stored &&
    entry.progress.records.size === 0 &&
    newBot?.planId === planId;
  usePreventRemove(running || unsentReview, ({ data }) => {
    if (readBotMutation(planId)?.running) {
      Dialog.alert(gt`Saving changes`, gt`Wait for the save to finish before leaving.`);
      return;
    }
    // Nothing was sent, so leaving the review returns the draft to editing.
    void discardBotMutation(planId).then(() => navigation.dispatch(data.action));
  });

  if (entry === undefined)
    return (
      <SettingsScreen title={gt`Bot changes`}>
        <Text className="px-5 pt-4 text-base text-foreground-muted">
          {gt`This change is no longer open.`}
        </Text>
      </SettingsScreen>
    );

  const { progress, credentials } = entry;
  const view = botMutationView(progress, destinations, credentials);
  const kind = botMutationKind(progress);
  const started = entry.stored || progress.records.size > 0;
  const linkedDraft = newBot?.planId === planId;
  // A draft in New Bot is correcting this plan; nothing more is sent from here meanwhile.
  const superseded = newBot?.supersedes === planId;
  const fleetBot = fleet.view.bots.find((bot) => bot.logicalBotId === progress.plan.logicalBotId);
  const catalogBot = progress.plan.hosts
    .map((host) =>
      fleet.catalogs.get(host.environmentId)?.bots?.find((bot) => bot.id === host.botId),
    )
    .find((bot) => bot !== undefined);
  const correctionFallback = {
    name: botMutationName(progress) ?? (fleetBot ? botDisplayName(fleetBot, fleet.view) : ""),
    cloudMode: catalogBot?.cloudMode ?? ("local" as const),
  };
  const canCorrect =
    view.needsReview &&
    !running &&
    !superseded &&
    !botMutationHasUncertain(view) &&
    ((linkedDraft && entry.origins !== undefined) ||
      newBotDraftFromProgress(progress, correctionFallback) !== null);
  const remaining = view.hosts.reduce(
    (count, host) =>
      count +
      host.steps.filter(
        (step) =>
          (step.state.kind === "pending" || step.state.kind === "uncertain") &&
          step.state.hold === null,
      ).length,
    0,
  );

  const openedFromNewBot = () => {
    const state = navigation.getState();
    return state?.routes[state.index - 1]?.name === "SettingsBotNew";
  };
  /** Leaves this screen, and New Bot behind it when its draft is finished too. */
  const leave = (draftDone: boolean) =>
    navigation.dispatch(StackActions.pop(draftDone && openedFromNewBot() ? 2 : 1));

  const save = async () => {
    // Read gates as they are now, not as they were when this screen rendered.
    const outcome = await runBotMutation(planId, destinations, send);
    if (outcome === "storage_failed")
      Dialog.alert(
        gt`Could not save progress on this device`,
        gt`Nothing more was sent. Free some space or try again; what was already saved stays saved.`,
      );
  };

  const finish = () => {
    if (readBotMutation(planId)?.running) return;
    const draftDone = readNewBotSession()?.planId === planId;
    void discardBotMutation(planId);
    if (draftDone) setNewBotSession(null);
    leave(draftDone);
  };

  const openNewBot = () => {
    if (openedFromNewBot()) navigation.goBack();
    else navigation.navigate("SettingsBotNew");
  };

  // Only what was refused or never sent is owed; applied steps stay recorded as saved.
  const correct = (replace = false) => {
    const outcome = correctNewBotMutation(planId, correctionFallback, { replace });
    if (outcome === "opened") openNewBot();
    else if (outcome === "draft_open")
      Dialog.alert(
        gt`Another new Bot is open`,
        gt`Fixing this change replaces the unsaved new Bot you started.`,
        [
          { text: gt`Keep it`, style: "cancel" },
          { text: gt`Replace`, style: "destructive", onPress: () => correct(true) },
        ],
      );
    else if (outcome === "draft_saving")
      Dialog.alert(
        gt`Another new Bot is being saved`,
        gt`Finish or stop that save first, then fix this one.`,
      );
    else
      Dialog.alert(
        gt`Cannot fix this change here`,
        gt`Stop this change, then finish the Bot from its page on each environment.`,
      );
  };

  const backToEdit = () => {
    if (started) return;
    void discardBotMutation(planId).then((done) => {
      if (done) navigation.goBack();
    });
  };

  const discard = () =>
    Dialog.alert(
      gt`Stop this change?`,
      gt`What environments already saved stays saved, and requests without an answer may already have applied. Nothing else is sent.`,
      [
        { text: gt`Keep it`, style: "cancel" },
        {
          text: gt`Stop`,
          style: "destructive",
          onPress: () => {
            if (readBotMutation(planId)?.running) return;
            const draftDone = readNewBotSession()?.planId === planId;
            void discardBotMutation(planId).then((done) => {
              if (!done) return;
              if (draftDone) setNewBotSession(null);
              leave(draftDone);
            });
          },
        },
      ],
    );

  const title =
    kind === "create" ? gt`New Bot` : kind === "remove" ? gt`Remove Bot` : gt`Trigger changes`;
  const name = botMutationName(progress);
  const summary = view.complete
    ? gt`All changes saved.`
    : !started
      ? gt`Check each environment's changes. Nothing is sent until you save.`
      : view.needsReview
        ? gt`Some steps were refused. Saved steps stay saved and are not sent again.`
        : view.waiting || view.retryable
          ? gt`Some steps are not saved yet. Your progress is kept on this device, even after a restart.`
          : gt`Saving…`;

  return (
    <SettingsScreen title={title} guardBack={running}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <Text textRole="footnote" className="px-1 text-foreground-muted">
          {name ? `${name} · ${summary}` : summary}
        </Text>
        {entry.recovered && !view.complete ? (
          <Text textRole="footnote" className="px-1 text-foreground-muted">
            {gt`Recovered after a restart. Nothing was sent since; signing secrets are not kept and must be entered again.`}
          </Text>
        ) : null}
        {superseded ? (
          <Text textRole="footnote" className="px-1 text-foreground">
            {gt`Being fixed in New Bot. Nothing more is sent from here; this record is kept until the corrected change is saved.`}
          </Text>
        ) : null}
        {entry.storageFailed ? (
          <Text textRole="footnote" className="px-1 text-danger-foreground">
            {gt`The last run stopped because progress could not be saved on this device.`}
          </Text>
        ) : null}
        {view.hosts.map((host) => {
          const planned = progress.plan.hosts.find(
            (entry) => entry.environmentId === host.environmentId,
          );
          return (
            <SettingsSection
              key={host.environmentId}
              title={fleet.hostLabel(host.environmentId as EnvironmentId)}
            >
              {host.steps.map((step, index) => {
                const plannedStep = planned?.steps.find(
                  (candidate) => candidate.operationId === step.operationId,
                );
                if (plannedStep === undefined) return null;
                const described = describe(plannedStep);
                const state = botStepStateText(step.state, gt);
                const needsSecret =
                  (step.state.kind === "pending" || step.state.kind === "uncertain") &&
                  plannedStep.credential;
                return (
                  <View
                    key={step.operationId}
                    className={
                      index > 0
                        ? "gap-1 border-t border-border-subtle px-4 py-3"
                        : "gap-1 px-4 py-3"
                    }
                  >
                    <Text textRole="body" className="text-foreground">
                      {described.title}
                    </Text>
                    {described.detail ? (
                      <Text textRole="footnote" className="text-foreground-muted">
                        {described.detail}
                      </Text>
                    ) : null}
                    {started ? (
                      <Text textRole="footnote" className={botStepToneClass[state.tone]}>
                        {state.text}
                      </Text>
                    ) : null}
                    {needsSecret && !running && !superseded ? (
                      <TextInput
                        accessibilityLabel={gt`Signing secret for ${{ host: fleet.hostLabel(host.environmentId as EnvironmentId) }}`}
                        placeholder={
                          credentials.has(step.operationId)
                            ? gt`Signing secret entered`
                            : gt`Signing secret for ${{ host: fleet.hostLabel(host.environmentId as EnvironmentId) }}`
                        }
                        secureTextEntry
                        autoCapitalize="none"
                        autoCorrect={false}
                        onChangeText={(secret) =>
                          setBotMutationCredential(
                            planId,
                            step.operationId,
                            secret.trim() ? { secret } : null,
                          )
                        }
                      />
                    ) : null}
                  </View>
                );
              })}
            </SettingsSection>
          );
        })}
        {view.needsReview && !canCorrect && !running && !superseded ? (
          <Text textRole="footnote" className="px-1 text-foreground-muted">
            {botMutationHasUncertain(view)
              ? view.retryable
                ? gt`Retry the steps without an answer first, so nothing is applied twice.`
                : gt`Wait until the environments with unanswered requests are available, then retry before fixing refused steps.`
              : kind === "create"
                ? gt`Stop this change, then finish the Bot from its page on each environment.`
                : gt`Stop this change, then review again from current values.`}
          </Text>
        ) : null}
        <View className="flex-row flex-wrap gap-2">
          {superseded ? (
            <Button tone="primary" label={gt`Open New Bot`} onPress={openNewBot} />
          ) : view.complete ? (
            <Button tone="primary" label={gt`Done`} onPress={finish} />
          ) : !started ? (
            <Button
              tone="primary"
              label={kind === "remove" ? gt`Remove` : gt`Save`}
              loading={running}
              disabled={running || !view.retryable}
              onPress={() => void save()}
            />
          ) : view.retryable || running ? (
            <Button
              tone="primary"
              label={gt`Retry ${{ count: remaining }} remaining`}
              loading={running}
              disabled={running}
              onPress={() => void save()}
            />
          ) : null}
          {canCorrect ? (
            <Button tone="primary" label={gt`Fix refused steps`} onPress={() => correct()} />
          ) : null}
          {!started && linkedDraft && !running ? (
            <Button tone="secondary" label={gt`Keep editing`} onPress={backToEdit} />
          ) : null}
          {!view.complete && !running && !superseded && (started || !linkedDraft) ? (
            <Button tone="secondary" label={started ? gt`Stop` : gt`Cancel`} onPress={discard} />
          ) : null}
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}
