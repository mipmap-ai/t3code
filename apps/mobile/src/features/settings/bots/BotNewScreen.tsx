import { scheduledTaskDefaultModel } from "@t3tools/client-runtime/scheduled-task-model";
import { useAtomValue } from "@effect/atom-react";
import {
  planBotMutation,
  startBotMutationProgress,
  type BotMutationPlanIssue,
} from "@t3tools/client-runtime/bot-mutations";
import { resolveBotTriggerTitle } from "@t3tools/client-runtime/bot-trigger-draft";
import { computeBotTriggerDraftPreview } from "@t3tools/client-runtime/bot-trigger-preview";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { ScheduledTaskId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BOT_MUTATION_VERSION } from "@t3tools/contracts/botFleet";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useIsFocused, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import * as Dialog from "../../../components/ui/Dialog";
import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../../components/ui/SegmentedControl";
import { useNowMinuteMs } from "../../../lib/clock";
import { buildModelOptions } from "../../../lib/modelOptions";
import { withImplicitFastModeSelection } from "../../../lib/providerOptions";
import { uuidv4 } from "../../../lib/uuid";
import { useProjects, useServerConfigs } from "../../../state/entities";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { useBotTriggerPreviewText } from "./BotMutationParts";
import {
  newBotSessionAtom,
  readNewBotSession,
  setNewBotSession,
  startBotMutation,
  updateNewBotDraft,
} from "./botMutationRuns";
import { useBotMutationDestinations } from "./botMutationSession";
import {
  NEW_BOT_RUNTIME_MODE,
  newBotHasChanges,
  newBotIssues,
  newBotRequest,
  newBotStepOrigins,
  newBotTriggerEditable,
  newBotTriggerForHost,
  newBotTriggerNeedsSecret,
  putNewBotTrigger,
  removeNewBotTrigger,
  splitUnsavedNewBotTrigger,
  startNewBotDraft,
  toggleNewBotHost,
  updateNewBotHost,
  type NewBotCloudMode,
  type NewBotDraft,
  type NewBotHostContext,
  type NewBotIssue,
  type NewBotTrigger,
} from "./botNewBot";
import { newBotDestinations } from "./botNewDestinations";

export type NewBotRoutes = {
  SettingsBotNew: undefined;
  SettingsBotNewTrigger: { readonly key: string | null };
  SettingsBotMutation: { readonly planId: string };
};

/** Every in-scope host as New Bot sees it: whether it can take a reviewed create, and its rules. */
export function useNewBotHosts() {
  const m = useMessages();
  const { fleet, destinations } = useBotMutationDestinations();
  const configs = useServerConfigs();
  const projects = useProjects();
  const contexts = new Map<EnvironmentId, NewBotHostContext>();
  for (const destination of destinations) {
    const { environmentId } = destination;
    const config = configs.get(environmentId) ?? null;
    const catalog = fleet.catalogs.get(environmentId);
    contexts.set(environmentId, {
      environmentId,
      unavailable: !destination.connected
        ? "offline"
        : !destination.canMutate
          ? "denied"
          : (destination.mutationVersion ?? 0) < BOT_MUTATION_VERSION ||
              fleet.hostOutdated(environmentId)
            ? "unsupported"
            : null,
      cloud: catalog?.botFeatures?.cloud === true,
      fallbackModel: catalog?.botFeatures?.fallbackModel === true,
      offersOnce: config?.environment.capabilities.oneTimeSchedules === true,
      offersThreadModes: config?.environment.capabilities.scheduledTaskThreadModes === true,
      webhookDenial: managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m),
      timeZone: catalog?.timeZone,
      runtimeMode:
        clampManagedRuntimeMode(config?.managedPolicy, NEW_BOT_RUNTIME_MODE) ??
        NEW_BOT_RUNTIME_MODE,
      projectIds: new Set(
        projects
          .filter((project) => project.environmentId === environmentId && !project.archivedAt)
          .map((project) => project.id),
      ),
    });
  }
  return { fleet, destinations, contexts, configs, projects };
}

/** Opens New Bot, resuming an unsaved draft instead of replacing it. */
export function useOpenNewBot() {
  const navigation = useNavigation<NativeStackNavigationProp<NewBotRoutes>>();
  return () => {
    const session = readNewBotSession();
    if (session === null) setNewBotSession({ draft: startNewBotDraft(uuidv4()), planId: null });
    if (session?.planId) navigation.navigate("SettingsBotMutation", { planId: session.planId });
    else navigation.navigate("SettingsBotNew");
  };
}

/** The title each destination saves; cloud-any mirrors share one so the copies match. */
export function useNewBotTriggerTitle(contexts: ReadonlyMap<EnvironmentId, NewBotHostContext>) {
  const m = useMessages();
  const locale = useLocale();
  return (
    draft: NewBotDraft,
    trigger: NewBotTrigger,
    environmentId: EnvironmentId,
    nowMs: number,
  ) => {
    const zoneHost =
      draft.cloudMode === "any" ? (trigger.hosts[0] ?? environmentId) : environmentId;
    const siblings = draft.triggers
      .filter((entry) => draft.cloudMode === "any" || entry.hosts.includes(environmentId))
      .map((entry) => entry.draft);
    return resolveBotTriggerTitle(trigger.draft, siblings, {
      nowMs,
      timeZone: contexts.get(zoneHost)?.timeZone,
      locale,
      resolve: m,
    });
  };
}

export function useNewBotIssueText() {
  const gt = useGT();
  return (
    issue: NewBotIssue,
    hostLabel: (environmentId: EnvironmentId) => string,
    triggerName: (key: string) => string,
  ) => {
    switch (issue.type) {
      case "name":
        return gt`Add a name.`;
      case "instructions":
        return gt`Add instructions.`;
      case "hosts":
        return gt`Choose at least one environment.`;
      case "nothing":
        return gt`Everything here is already saved.`;
      case "host_unavailable":
        return gt`${{ host: hostLabel(issue.environmentId) }} cannot take this change right now.`;
      case "project":
        return gt`Choose a project on ${{ host: hostLabel(issue.environmentId) }}.`;
      case "model":
        return gt`Choose a model on ${{ host: hostLabel(issue.environmentId) }}.`;
      case "cloud":
        return gt`${{ host: hostLabel(issue.environmentId) }} is not set up for Cloud Bots. Choose Local or remove it.`;
      case "trigger_hosts":
        return gt`${{ trigger: triggerName(issue.key) }} needs at least one environment.`;
      case "trigger_invalid":
        return gt`${{ trigger: triggerName(issue.key) }} on ${{ host: hostLabel(issue.environmentId) }}: ${{ reason: issue.message }}`;
      case "secret":
        return gt`Enter the signing secret for ${{ trigger: triggerName(issue.key) }} on ${{ host: hostLabel(issue.environmentId) }}.`;
    }
  };
}

function planIssueText(
  issue: BotMutationPlanIssue,
  gt: ReturnType<typeof useGT>,
  hostLabel: (environmentId: EnvironmentId) => string,
) {
  switch (issue.type) {
    case "mirror_mismatch":
      return gt`Cloud-any triggers must be identical on ${{ hosts: issue.environmentIds.map(hostLabel).join(", ") }}, including the signing secret.`;
    case "mirror_unmatched":
      return gt`A cloud-any trigger on ${{ host: hostLabel(issue.environmentId) }} has no shared key.`;
    case "duplicate_host":
    case "duplicate_trigger":
      return gt`${{ host: hostLabel(issue.environmentId) }} appears twice in this change.`;
    case "invalid":
      return gt`A change for ${{ host: hostLabel(issue.environmentId) }} is not valid for that environment.`;
    case "empty":
      return gt`There is nothing to save.`;
  }
}

/** A row that opens its choices in place, so long lists stay folded until needed. */
function ChoiceGroup(props: {
  readonly label: string;
  readonly value: string;
  readonly disabled?: boolean;
  readonly empty?: string;
  readonly options: readonly {
    readonly key: string;
    readonly label: string;
    readonly description?: string;
    readonly selected: boolean;
    readonly onPress: () => void;
  }[];
  readonly separated?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View className={props.separated ? "border-t border-border-subtle" : undefined}>
      <ListRow
        label={props.label}
        detail={props.value}
        disabled={props.disabled}
        onPress={() => setOpen(!open)}
      />
      {open ? (
        props.options.length === 0 ? (
          <Text textRole="footnote" className="px-4 pb-3 text-foreground-muted">
            {props.empty}
          </Text>
        ) : (
          props.options.map((option) => (
            <ListChoiceRow
              key={option.key}
              separated
              label={option.label}
              description={option.description}
              selected={option.selected}
              onPress={() => {
                option.onPress();
                setOpen(false);
              }}
            />
          ))
        )
      ) : null}
    </View>
  );
}

/**
 * New Bot on several environments: explicit destinations, each with its own project, model and
 * triggers, a run preview in each host's zone, then a review before anything is sent.
 */
export function BotNewScreen() {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const focused = useIsFocused();
  const nowMs = useNowMinuteMs(focused);
  const navigation = useNavigation<NativeStackNavigationProp<NewBotRoutes>>();
  const session = useAtomValue(newBotSessionAtom);
  const { fleet, contexts, configs, projects } = useNewBotHosts();
  const previewText = useBotTriggerPreviewText();
  const triggerTitle = useNewBotTriggerTitle(contexts);
  const issueText = useNewBotIssueText();

  if (session === null)
    return (
      <SettingsScreen title={gt`New Bot`}>
        <View className="gap-3 px-5 pt-4">
          <Text className="text-base text-foreground-muted">{gt`No new Bot is open.`}</Text>
          <Button
            tone="primary"
            label={gt`Start a new Bot`}
            onPress={() => setNewBotSession({ draft: startNewBotDraft(uuidv4()), planId: null })}
          />
        </View>
      </SettingsScreen>
    );

  const { draft } = session;
  const locked = session.planId !== null;
  const update = (change: (current: NewBotDraft) => NewBotDraft) => updateNewBotDraft(change);
  const setFallback = (
    environmentId: EnvironmentId,
    fallbackModelSelection: ModelSelection | undefined,
  ) =>
    update((current) =>
      updateNewBotHost(current, environmentId, (value) => ({ ...value, fallbackModelSelection })),
    );
  const noFallback = gt({ context: "no fallback model" })`None`;
  const candidates = newBotDestinations(contexts, draft.hosts);
  const cloudCapable =
    draft.hosts.length > 0 && draft.hosts.every((host) => contexts.get(host.environmentId)?.cloud);
  const issues = newBotIssues(draft, contexts, nowMs, m);
  const firstTitle = (trigger: NewBotTrigger) =>
    triggerTitle(
      draft,
      trigger,
      trigger.hosts[0] ?? draft.hosts[0]?.environmentId ?? ("" as EnvironmentId),
      nowMs,
    );
  const triggerName = (key: string) => {
    const trigger = draft.triggers.find((entry) => entry.key === key);
    return trigger ? firstTitle(trigger) : gt`A trigger`;
  };

  const unavailableText = (reason: NewBotHostContext["unavailable"]) =>
    reason === "offline"
      ? gt`Offline`
      : reason === "denied"
        ? gt`No permission to change Bots`
        : reason === "unsupported"
          ? gt`Update this environment to create Bots here`
          : undefined;

  const review = () => {
    const current = readNewBotSession();
    if (current === null || current.planId !== null) return;
    if (newBotIssues(current.draft, contexts, nowMs, m).length > 0) return;
    const planId = uuidv4();
    const built = newBotRequest(current.draft, contexts, {
      planId,
      title: (trigger, environmentId) => triggerTitle(current.draft, trigger, environmentId, nowMs),
      newOperationId: uuidv4,
      newTriggerId: () => ScheduledTaskId.make(uuidv4()),
    });
    if (built === null) {
      Dialog.alert(gt`Cannot review yet`, gt`Some settings are not complete.`);
      return;
    }
    const planned = planBotMutation(built.request, built.ids);
    if (!planned.ok) {
      Dialog.alert(
        gt`Cannot review yet`,
        planned.issues.map((issue) => planIssueText(issue, gt, fleet.hostLabel)).join("\n"),
      );
      return;
    }
    const origins = newBotStepOrigins(planned.plan, built.origins);
    if (origins === null) {
      Dialog.alert(
        gt`Cannot review yet`,
        gt`A cloud-any trigger could not keep the identity it already has on another environment.`,
      );
      return;
    }
    startBotMutation(startBotMutationProgress(planned.plan), planned.credentials, origins);
    setNewBotSession({ ...current, planId });
    navigation.navigate("SettingsBotMutation", { planId });
  };

  const discard = () =>
    Dialog.alert(gt`Discard this new Bot?`, gt`Your unsaved settings and triggers will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard`,
        style: "destructive",
        onPress: () => {
          if (readNewBotSession()?.planId) return;
          setNewBotSession(null);
          navigation.goBack();
        },
      },
    ]);

  const anyCreated = draft.hosts.some((host) => host.created);

  return (
    <SettingsScreen title={gt`New Bot`}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {locked ? (
          <SettingsSection>
            <View className="gap-3 px-4 py-3">
              <Text textRole="footnote" className="text-foreground">
                {gt`This Bot is being saved. Open its progress to retry or finish.`}
              </Text>
              <Button
                tone="primary"
                size="compact"
                label={gt`Open progress`}
                onPress={() =>
                  session.planId &&
                  navigation.navigate("SettingsBotMutation", { planId: session.planId })
                }
              />
            </View>
          </SettingsSection>
        ) : anyCreated ? (
          <Text textRole="footnote" className="px-1 text-foreground-muted">
            {gt`Saved parts stay as they are. Fix what was refused, then review again; only what is missing is sent.`}
          </Text>
        ) : null}

        <SettingsSection title={gt`Bot`}>
          <View className="gap-1 px-4 py-3">
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`Name`}
            </Text>
            <TextInput
              accessibilityLabel={gt`Name`}
              placeholder={gt`Name`}
              value={draft.name}
              readOnly={locked || anyCreated}
              onChangeText={(name) => update((current) => ({ ...current, name }))}
            />
          </View>
          <View className="gap-1 border-t border-border-subtle px-4 py-3">
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`Instructions`}
            </Text>
            <TextInput
              accessibilityLabel={gt`Instructions`}
              placeholder={gt`What should this Bot do?`}
              value={draft.instructions}
              readOnly={locked || anyCreated}
              multiline
              textAlignVertical="top"
              className="min-h-24"
              onChangeText={(instructions) => update((current) => ({ ...current, instructions }))}
            />
          </View>
        </SettingsSection>

        <SettingsSection
          title={gt`Install on`}
          footer={gt`Each environment gets its own Bot with its own project, model and triggers. Nothing is copied between environments, including signing secrets.`}
        >
          {candidates.length === 0 ? (
            <Text className="px-4 py-4 text-base text-foreground-muted">
              {gt`Connect an environment to create Bots.`}
            </Text>
          ) : (
            candidates.map(({ environmentId, host, unavailable, disabled }, index) => {
              const reason =
                unavailable === undefined ? gt`Not in this view` : unavailableText(unavailable);
              return (
                <View
                  key={environmentId}
                  className={index > 0 ? "border-t border-border-subtle" : undefined}
                >
                  <ListToggleRow
                    label={fleet.hostLabel(environmentId)}
                    description={host?.created ? gt`Created` : reason}
                    disabled={locked || disabled}
                    value={host !== undefined}
                    onValueChange={() =>
                      update((current) => toggleNewBotHost(current, environmentId))
                    }
                  />
                </View>
              );
            })
          )}
        </SettingsSection>

        {cloudCapable || draft.cloudMode !== "local" ? (
          <SettingsSection
            title={gt`Runs from`}
            footer={
              draft.cloudMode === "any"
                ? gt`The cloud starts each run on one connected environment; which one is not known ahead. Triggers must match on every environment.`
                : draft.cloudMode === "pinned"
                  ? gt`The cloud times runs, and each environment runs its own copy.`
                  : gt`Each environment runs its own timers while its server is running.`
            }
          >
            <View className="px-4 py-3">
              <SegmentedControl<NewBotCloudMode>
                variant="card"
                size="compact"
                options={[
                  { value: "local", label: gt`Local` },
                  { value: "pinned", label: gt`Cloud · each` },
                  { value: "any", label: gt`Cloud · any` },
                ]}
                selected={draft.cloudMode}
                onSelect={(cloudMode) => {
                  if (locked || anyCreated) return;
                  update((current) => ({ ...current, cloudMode }));
                }}
              />
            </View>
          </SettingsSection>
        ) : null}

        {draft.hosts.map((host) => {
          const config = configs.get(host.environmentId) ?? null;
          const hostProjects = projects.filter(
            (project) =>
              project.environmentId === host.environmentId &&
              (!project.archivedAt || project.id === host.projectId),
          );
          const project = hostProjects.find((entry) => entry.id === host.projectId) ?? null;
          const models = buildModelOptions(config, null, undefined, host.projectId).filter(
            (option) => !option.isHidden && !option.isUnavailable,
          );
          const fixed = locked || host.created;
          return (
            <SettingsSection
              key={host.environmentId}
              title={fleet.hostLabel(host.environmentId)}
              footer={
                host.created
                  ? gt`Created. Change its settings from the Bot's page after this finishes.`
                  : undefined
              }
            >
              <ChoiceGroup
                label={gt`Project`}
                value={project?.title ?? gt`Choose project`}
                disabled={fixed}
                empty={gt`No projects on this environment.`}
                options={hostProjects.map((entry) => ({
                  key: entry.id,
                  label: entry.title,
                  selected: entry.id === host.projectId,
                  onPress: () =>
                    update((current) =>
                      updateNewBotHost(current, host.environmentId, (value) => ({
                        ...value,
                        projectId: entry.id,
                        modelSelection:
                          value.modelSelection ?? scheduledTaskDefaultModel(config, entry),
                      })),
                    ),
                }))}
              />
              <ChoiceGroup
                separated
                label={gt`Model`}
                value={
                  models.find(
                    (option) =>
                      option.selection.instanceId === host.modelSelection?.instanceId &&
                      option.selection.model === host.modelSelection?.model,
                  )?.label ??
                  host.modelSelection?.model ??
                  gt`Choose model`
                }
                disabled={fixed}
                empty={gt`This environment has not reported its models yet.`}
                options={models.map((option) => ({
                  key: option.key,
                  label: option.label,
                  description: option.providerLabel,
                  selected:
                    option.selection.instanceId === host.modelSelection?.instanceId &&
                    option.selection.model === host.modelSelection?.model,
                  onPress: () =>
                    update((current) =>
                      updateNewBotHost(current, host.environmentId, (value) => ({
                        ...value,
                        modelSelection: withImplicitFastModeSelection(
                          option.selection,
                          config?.providers ?? [],
                        ),
                      })),
                    ),
                }))}
              />
              {contexts.get(host.environmentId)?.fallbackModel ? (
                <ChoiceGroup
                  separated
                  label={gt`Fallback model`}
                  value={
                    models.find(
                      (option) =>
                        option.selection.instanceId === host.fallbackModelSelection?.instanceId &&
                        option.selection.model === host.fallbackModelSelection?.model,
                    )?.label ??
                    host.fallbackModelSelection?.model ??
                    noFallback
                  }
                  disabled={fixed}
                  options={[
                    {
                      key: "none",
                      label: noFallback,
                      selected: host.fallbackModelSelection === undefined,
                      onPress: () => setFallback(host.environmentId, undefined),
                    },
                    ...models.map((option) => ({
                      key: option.key,
                      label: option.label,
                      description: option.providerLabel,
                      selected:
                        option.selection.instanceId === host.fallbackModelSelection?.instanceId &&
                        option.selection.model === host.fallbackModelSelection?.model,
                      onPress: () =>
                        setFallback(
                          host.environmentId,
                          withImplicitFastModeSelection(option.selection, config?.providers ?? []),
                        ),
                    })),
                  ]}
                />
              ) : null}
              <View className="border-t border-border-subtle">
                <ListToggleRow
                  label={gt`Enabled`}
                  description={host.enabled ? undefined : gt`Starts paused on this environment`}
                  disabled={fixed}
                  value={host.enabled}
                  onValueChange={(enabled) =>
                    update((current) =>
                      updateNewBotHost(current, host.environmentId, (value) => ({
                        ...value,
                        enabled,
                      })),
                    )
                  }
                />
              </View>
            </SettingsSection>
          );
        })}

        {draft.hosts.length > 0 ? (
          <SettingsSection
            title={gt`Triggers`}
            footer={gt`Previews use each environment's own clock and time zone. Nothing runs until you save.`}
          >
            {draft.triggers.length === 0 ? (
              <Text className="px-4 py-3 text-base text-foreground-muted">
                {gt`No triggers. The Bot runs only when asked.`}
              </Text>
            ) : null}
            {draft.triggers.map((trigger, index) => {
              const editable = newBotTriggerEditable(trigger);
              const needsSecret = newBotTriggerNeedsSecret(trigger);
              return (
                <View
                  key={trigger.key}
                  className={
                    index > 0 ? "gap-2 border-t border-border-subtle px-4 py-3" : "gap-2 px-4 py-3"
                  }
                >
                  <Text textRole="body" className="font-t3-medium text-foreground">
                    {firstTitle(trigger)}
                  </Text>
                  {trigger.hosts.map((environmentId) => {
                    const context = contexts.get(environmentId);
                    const host = draft.hosts.find((entry) => entry.environmentId === environmentId);
                    const saved = trigger.saved[environmentId] !== undefined;
                    const preview = computeBotTriggerDraftPreview(
                      { ...newBotTriggerForHost(trigger, environmentId), hasStoredSecret: true },
                      {
                        nowMs,
                        bot: {
                          enabled: host?.enabled ?? true,
                          ...(draft.cloudMode === "local" ? {} : { cloudMode: draft.cloudMode }),
                        },
                        hostTimeZone: context?.timeZone,
                        webhookPolicyBlock: context?.webhookDenial,
                      },
                    );
                    return (
                      <View key={environmentId} className="gap-1">
                        <Text textRole="footnote" className="text-foreground">
                          {fleet.hostLabel(environmentId)}
                        </Text>
                        <Text
                          textRole="footnote"
                          className={saved ? "text-success-foreground" : "text-foreground-muted"}
                        >
                          {saved ? gt`Saved` : previewText(preview, nowMs)}
                        </Text>
                        {needsSecret && !saved && !locked ? (
                          <TextInput
                            accessibilityLabel={gt`Signing secret for ${{ host: fleet.hostLabel(environmentId) }}`}
                            placeholder={gt`Signing secret for ${{ host: fleet.hostLabel(environmentId) }}`}
                            secureTextEntry
                            autoCapitalize="none"
                            autoCorrect={false}
                            value={trigger.secrets[environmentId] ?? ""}
                            onChangeText={(secret) =>
                              update((current) => ({
                                ...current,
                                triggers: current.triggers.map((entry) =>
                                  entry.key === trigger.key
                                    ? {
                                        ...entry,
                                        secrets: { ...entry.secrets, [environmentId]: secret },
                                      }
                                    : entry,
                                ),
                              }))
                            }
                          />
                        ) : null}
                      </View>
                    );
                  })}
                  {trigger.draft.mode === "webhook" && editable && !locked ? (
                    <ListToggleRow
                      label={gt`Verify signatures`}
                      description={gt`Each environment needs its own signing secret, entered above.`}
                      value={trigger.draft.signatureEnabled}
                      onValueChange={(signatureEnabled) =>
                        update((current) =>
                          putNewBotTrigger(current, {
                            ...trigger,
                            draft: { ...trigger.draft, signatureEnabled, signatureTouched: true },
                          }),
                        )
                      }
                    />
                  ) : null}
                  {locked ? null : (
                    <View className="flex-row flex-wrap gap-2">
                      {editable ? (
                        <Button
                          tone="secondary"
                          size="compact"
                          label={gt`Edit`}
                          onPress={() =>
                            navigation.navigate("SettingsBotNewTrigger", { key: trigger.key })
                          }
                        />
                      ) : draft.cloudMode !== "any" &&
                        trigger.hosts.some(
                          (environmentId) => trigger.saved[environmentId] === undefined,
                        ) ? (
                        <Button
                          tone="secondary"
                          size="compact"
                          label={gt`Edit for the remaining environments`}
                          onPress={() => {
                            const current = readNewBotSession();
                            if (!current || current.planId) return;
                            const split = splitUnsavedNewBotTrigger(current.draft, trigger.key, {
                              newKey: uuidv4,
                            });
                            if (!split) return;
                            setNewBotSession({ ...current, draft: split.draft });
                            navigation.navigate("SettingsBotNewTrigger", { key: split.key });
                          }}
                        />
                      ) : null}
                      {editable ||
                      (draft.cloudMode !== "any" &&
                        trigger.hosts.some(
                          (environmentId) => trigger.saved[environmentId] === undefined,
                        )) ? (
                        <Button
                          tone="secondary"
                          size="compact"
                          label={editable ? gt`Remove` : gt`Skip the remaining environments`}
                          onPress={() =>
                            update((current) => removeNewBotTrigger(current, trigger.key))
                          }
                        />
                      ) : null}
                    </View>
                  )}
                </View>
              );
            })}
            {locked ? null : (
              <View className="border-t border-border-subtle px-4 py-3">
                <Button
                  tone="secondary"
                  size="compact"
                  icon="plus"
                  label={gt`Add trigger`}
                  onPress={() => navigation.navigate("SettingsBotNewTrigger", { key: null })}
                />
              </View>
            )}
          </SettingsSection>
        ) : null}

        {!locked && issues.length > 0 && newBotHasChanges(draft) ? (
          <SettingsSection title={gt`Before you can review`}>
            <View className="gap-2 px-4 py-3">
              {issues.map((issue) => (
                <Text key={JSON.stringify(issue)} textRole="footnote" className="text-foreground">
                  {issueText(issue, fleet.hostLabel, triggerName)}
                </Text>
              ))}
            </View>
          </SettingsSection>
        ) : null}

        {locked ? null : (
          <View className="flex-row flex-wrap gap-2">
            <Button
              tone="primary"
              label={gt`Review`}
              disabled={issues.length > 0}
              onPress={review}
            />
            <Button tone="secondary" label={gt`Discard`} onPress={discard} />
          </View>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
