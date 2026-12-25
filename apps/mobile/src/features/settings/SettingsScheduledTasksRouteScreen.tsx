import { RUNTIME_MODE_CHOICES } from "../threads/thread-settings-options";
import { projectEnvironment } from "../../state/projects";
import { requestThreadMessageJump } from "../threads/threadMessageJump";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  botCloudModeLabels,
  botRunLabels,
  botHostWarning,
  needsBotHostUpdate,
  incompleteBot,
  incompleteTrigger,
  botColor,
  groupBotTasks,
  normalizeBotSkills,
  readBotCloudMode,
  readBotFeatures,
  readBotSkills,
  type BotAction,
  type BotCloudMode,
  avatarDesignRequest,
  botMessage,
  botMessageFailure,
  botPreset,
  saveBot,
  schedulingLabels,
} from "@t3tools/client-runtime/bot-editor";
import {
  botTriggerNeedsSecondPrecision,
  buildBotTriggerUpsertInput,
  computeBotTriggerForecast,
  createEmptyBotTriggerDraft,
  executeBotSave,
  raisesBotToFullAccess,
  formatBotEventDelay,
  formatBotIntervalSummary,
  resolveBotTriggerTitle,
  resolveBotTriggerWebhookSignatureConflict,
  taskToBotTriggerDraft,
  validateBotTriggerDraft,
  type BotTriggerDraft,
  type BotTriggerMode,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { minuteTick, secondTick } from "@t3tools/client-runtime/clock";
import type {
  UltraBot,
  BotCommand,
  BotMutationStep,
  BotRun,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { uuidv4 as randomUUID } from "../../lib/uuid";
import {
  getMessages,
  msg,
  part,
  plural,
  T,
  useGT,
  useLocale,
  useMessages,
  Var,
} from "gt-react-native";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { weekdayShortLabel } from "@t3tools/client-runtime/weekday-label";
import * as Dialog from "../../components/ui/Dialog";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  clampManagedRuntimeMode,
  managedRuntimeModeDenial,
  normalizeBotMcpToolName,
  resolveProjectProviderInstanceEnabled,
  resolveReportedProviderEnabled,
} from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import type {
  EnvironmentId,
  ProjectId,
  ScheduledTask,
  ScheduledTaskThreadMode,
  ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import {
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  MAX_WEBHOOK_FILTERS,
  resolveEnvironmentMachineKind,
  scheduledTaskThreadMode,
  trimAsciiWhitespace,
} from "@t3tools/contracts";
import { useSuppressAndroidHomeFab } from "../home/FabScrollContext";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import type { MenuAction } from "@react-native-menu/menu";
import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import {
  isAtomCommandInterrupted,
  atomCommandFailureMessage,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { resolvePastedPath } from "@t3tools/shared/path";
import {
  DEFAULT_WEBHOOK_PROMPT,
  emptyWebhookFilterDraft,
  parseMaxDeliveryAge,
  parseWebhookFilterDrafts,
  removeWebhookFilterDraft,
  WEBHOOK_FILTER_OPS,
  type WebhookFilterDraft,
  cannotInheritWebhookSettings,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import {
  nextLocalHour,
  scheduleTimeZoneLabel,
} from "@t3tools/client-runtime/scheduled-task-time-zone";
import type { MessageResolver } from "../../i18n/messages";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  useFocusEffect,
  useIsFocused,
  useNavigation,
  usePreventRemove,
} from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { AppState, Platform, Pressable, TextInput as RNTextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
// Expose one accessible press target per action, including inside Android settings rows.
import { Button as BotActionButton } from "../../components/ui/Button.tsx";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  EnvironmentMachineSymbol,
  ENVIRONMENT_MACHINE_SYMBOLS,
} from "../../components/EnvironmentMachineSymbol";
import { Menu } from "../../components/ui/Menu";
import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { webhookAddress } from "@t3tools/client-runtime/webhook-address";
import {
  SCHEDULED_TASK_SEND_MODE_COPY,
  SCHEDULED_TASK_SEND_MODES,
} from "@t3tools/client-runtime/scheduled-task-send-mode";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { usePreparedConnection } from "../../state/session";
import { buildModelOptions } from "../../lib/modelOptions";
import { withImplicitFastModeSelection } from "../../lib/providerOptions";
import { useProjects, useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { usePaginatedBranches } from "../../state/queries";
import { providerWorkspaceSnapshotRefresh } from "../../state/provider-workspace-snapshot-refresh";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { resolveNewTaskBranchLabel } from "../threads/new-task-context-presentation";
import { useVoiceInputController } from "../voice-input/useVoiceInputController";
import {
  addBotSkill,
  applyBotSaveResult,
  availableBotSkills,
  botRecapText,
  botTriggerDraftSignature,
  commitBotTriggerEdit,
  countInvalidBotTriggers,
  formatBotPartialSaveError,
  formatBotTriggerDetail,
  isBotFieldsDirty,
  normalizeFriendlyBotTrigger,
  removeBotTriggerEdit,
  toggleBotSkill,
  type BotTriggerListEdit,
  type SavedBotTriggerMeta,
} from "./botFormHelpers";
import { buildBotEditEditorState } from "./botSettingsNavigation";
import {
  botTriggerRowWrite,
  botTriggerWriteBlockedText,
  botTriggerWritePath,
  firstStaleTrigger,
  guardedTriggerDelete,
  guardedTriggerOutcome,
  guardedTriggerUpsert,
  mergeTriggerRevisions,
  staleBotTriggerText,
  withoutNulls,
} from "./bots/botGuardedTriggers";
import { runExactHostTrigger } from "./bots/botMutationRuns";
import { useBotMutationSend } from "./bots/botMutationSession";
import { BotTriggerEditor } from "./components/BotTriggerEditor";
import { ScheduledTaskPromptField } from "./components/ScheduledTaskPromptField";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import {
  changeDraftProject,
  editDraft,
  parseIntervalMinutes,
  scheduledTaskDefaultModel,
  scheduleFromDraft,
  unbindDraftFromThread,
  type ScheduledTaskDraft as Draft,
} from "./scheduledTaskDraft";
import { settingsTargetsForProject } from "./settings-environment-filter.logic";
import {
  useScheduledTaskDestinationLabel,
  useScheduledTaskEditor,
  useScheduledTaskThread,
} from "./scheduled-task-editor";
import {
  discardScheduledTaskEditor,
  markScheduledTaskEditorSaved,
} from "./scheduled-task-editor-state";
import {
  formatNextScheduledTaskRun,
  formatScheduledTaskInterval,
} from "./scheduledTaskPresentation";

type ScheduledTaskRoutes = {
  SettingsScheduledTaskNew: undefined;
  SettingsScheduledTaskEdit: undefined;
  SettingsScheduledTaskModel: undefined;
  SettingsScheduledTaskBranch: undefined;
  SettingsScheduledTaskThread: undefined;
};

const DAYS = [1, 2, 3, 4, 5, 6, 0].map((index) => ({ index }));

const THREAD_MODE_LABELS: Record<ScheduledTaskThreadMode, string> = {
  new_thread: msg("New thread each run"),
  continue: msg("One thread, same conversation"),
  fresh_session: msg("One thread, fresh session"),
};

function describeSchedule(
  task: ScheduledTask,
  timeZone: string | undefined,
  resolve: MessageResolver,
  locale: string,
): string {
  if (task.schedule.type === "webhook") return resolve(msg("On webhook"));
  if (task.schedule.type === "event") {
    const delaySeconds = task.schedule.delaySeconds ?? 0;
    if (delaySeconds > 0) {
      return resolve(
        msg`On event (${{ event: task.schedule.event }} · +${{ delay: formatBotEventDelay(delaySeconds, resolve) }})`,
      );
    }
    return resolve(msg`On event (${{ event: task.schedule.event }})`);
  }
  if (task.schedule.type === "once") {
    const runAt = new Date(task.schedule.runAt);
    return resolve(
      msg`Once, ${{ date: formatRunAtDate(runAt) }} at ${{ time: formatRunAtTime(runAt) }}`,
    );
  }
  if (task.schedule.type === "interval")
    return task.botId
      ? formatBotIntervalSummary(task.schedule.everyMs, resolve)
      : formatScheduledTaskInterval(task.schedule.everyMs, resolve);
  const days = task.schedule.weekdays?.length
    ? repeatLabel(task.schedule.weekdays, resolve, locale)
    : resolve(msg("Every day"));
  const zone = scheduleTimeZoneLabel(timeZone, task.nextRunAt);
  const time = formatTime(task.schedule.timeOfDay);
  return zone === undefined
    ? resolve(msg`${{ days }} at ${{ time }}`)
    : resolve(msg`${{ days }} at ${{ time }} ${{ zone }}`);
}

// A stored wall time names no date or zone, so format it in UTC where nothing can shift it.
function formatTime(value: string): string {
  const [hours, minutes] = value.split(":").map(Number);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return value;
  return new Date(Date.UTC(2000, 0, 1, hours ?? 9, minutes ?? 0)).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });
}

function formatRunAtDate(value: Date): string {
  return value.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function formatRunAtTime(value: Date): string {
  return value.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function timePickerValue(value: string): Date {
  const [hours, minutes] = value.split(":").map(Number);
  // Native pickers read local hours, and 2000-01-01 has no DST change in any zone, unlike today.
  const time = new Date(2000, 0, 1);
  time.setHours(
    Number.isInteger(hours) ? (hours ?? 9) : 9,
    Number.isInteger(minutes) ? (minutes ?? 0) : 0,
    0,
    0,
  );
  return time;
}

function isWeekdays(weekdays: ReadonlyArray<number>): boolean {
  const days = new Set(weekdays);
  return days.size === 5 && [1, 2, 3, 4, 5].every((day) => days.has(day));
}

function repeatLabel(
  weekdays: ReadonlyArray<number>,
  resolve: MessageResolver,
  locale: string,
): string {
  const days = new Set(weekdays);
  if (days.size === 7) return resolve(msg("Every day"));
  if (isWeekdays(weekdays)) return resolve(msg("Weekdays"));
  return (
    DAYS.filter((day) => days.has(day.index))
      .map((day) => weekdayShortLabel(day.index, locale))
      .join(", ") || resolve(msg("Choose days"))
  );
}

function FormField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly keyboardType?: "decimal-pad" | "number-pad";
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly borderTop?: boolean;
  readonly inputClassName?: string;
}) {
  return (
    <View
      className={
        props.borderTop ? "gap-2 border-t border-border-subtle px-4 py-3" : "gap-2 px-4 py-3"
      }
    >
      <Text className="text-sm text-foreground-muted">{props.label}</Text>
      <RNTextInput
        accessibilityLabel={props.label}
        value={props.value}
        readOnly={props.disabled}
        onChangeText={props.onChange}
        textAlignVertical="center"
        keyboardType={props.keyboardType}
        placeholder={props.placeholder}
        placeholderTextColorClassName="accent-foreground-muted"
        className={props.inputClassName ?? "min-h-8 font-sans text-base text-foreground"}
      />
    </View>
  );
}

function SelectRow(props: {
  readonly label: string;
  readonly value: string;
  readonly valueIcon?: ReactNode;
  readonly actions: MenuAction[];
  readonly onSelect: (id: string) => void;
  readonly borderTop?: boolean;
}) {
  const gt = useGT();
  const value = (
    <View className="min-w-0 flex-1 flex-row items-center justify-end gap-2">
      {props.valueIcon}
      <Text
        textRole="footnote"
        className="shrink text-right text-foreground-muted"
        numberOfLines={1}
      >
        {props.value}
      </Text>
    </View>
  );
  if (props.actions.length === 0) {
    return (
      <View
        className={
          props.borderTop
            ? "min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3"
            : "min-h-14 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <Text textRole="body" className="text-foreground">
          {props.label}
        </Text>
        {value}
      </View>
    );
  }
  const accessibilityLabel = gt`${{ label: props.label }}, ${{ value: props.value }}`;
  return (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      actions={props.actions}
      onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
    >
      <View
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        className={
          props.borderTop
            ? "min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3"
            : "min-h-14 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <Text textRole="body" className="text-foreground">
          {props.label}
        </Text>
        {value}
        <SymbolView
          name="chevron.down"
          size={14}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      </View>
    </Menu>
  );
}

function WebhookFilterRows(props: {
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  readonly disabled: boolean;
  readonly onChange: (
    update: (filters: ReadonlyArray<WebhookFilterDraft>) => ReadonlyArray<WebhookFilterDraft>,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const update = (id: WebhookFilterDraft["id"], patch: Partial<WebhookFilterDraft>) =>
    props.onChange((filters) =>
      filters.map((filter) => (filter.id === id ? { ...filter, ...patch } : filter)),
    );
  return (
    <>
      {props.filters.map((filter, index) => (
        <View key={filter.id}>
          <View className="flex-row items-center gap-3 border-t border-border-subtle px-4 pt-3">
            <Text className="min-w-0 flex-1 text-sm text-foreground-muted">
              <T>
                Filter <Var>{index + 1}</Var>
              </T>
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Remove filter ${{ number: index + 1 }}`}
              disabled={props.disabled}
              hitSlop={8}
              onPress={() =>
                props.onChange((filters) => removeWebhookFilterDraft(filters, filter.id))
              }
              className="active:opacity-70"
            >
              <SymbolView name="trash" size={16} tintColorClassName="accent-danger-foreground" />
            </Pressable>
          </View>
          <FormField
            label={gt({ context: "webhook payload field path" })`Path`}
            value={filter.path}
            placeholder="body.action"
            disabled={props.disabled}
            onChange={(path) => update(filter.id, { path })}
          />
          <SelectRow
            label={gt({ context: "noun, the comparison a webhook filter applies" })`Test`}
            value={m(WEBHOOK_FILTER_OPS.find((option) => option.op === filter.op)?.label ?? "")}
            actions={WEBHOOK_FILTER_OPS.map((option) => ({
              id: option.op,
              title: m(option.label),
              state: option.op === filter.op ? ("on" as const) : undefined,
            }))}
            onSelect={(id) => {
              const known = WEBHOOK_FILTER_OPS.find((option) => option.op === id);
              if (known) update(filter.id, { op: known.op });
            }}
          />
          {filter.op === "exists" ? null : (
            <FormField
              label={filter.op === "in" ? gt`Values, comma-separated` : gt`Value`}
              value={filter.value}
              // oxlint-disable-next-line t3code/no-untranslated-copy -- webhook action values
              placeholder={filter.op === "in" ? "opened, reopened" : "opened"}
              disabled={props.disabled}
              onChange={(value) => update(filter.id, { value })}
            />
          )}
        </View>
      ))}
      {props.filters.length < MAX_WEBHOOK_FILTERS ? (
        <Pressable
          accessibilityRole="button"
          disabled={props.disabled}
          onPress={() =>
            props.onChange((filters) =>
              filters.length < MAX_WEBHOOK_FILTERS
                ? [...filters, emptyWebhookFilterDraft()]
                : filters,
            )
          }
          className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
        >
          <Text textRole="body" className="min-w-0 flex-1 text-foreground">
            <T>Add filter</T>
          </Text>
          <SymbolView name="plus" size={16} tintColorClassName="accent-icon" />
        </Pressable>
      ) : null}
      {props.filters.length > 0 ? (
        <Text className="px-4 pb-3 text-sm text-foreground-muted">
          <T>
            Runs only when every filter matches. Other requests are logged as filtered. Separate “is
            one of” values with commas; a value can't contain a comma.
          </T>
        </Text>
      ) : null}
    </>
  );
}

function PickerRow(props: {
  readonly label: string;
  readonly value: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly borderTop?: boolean;
}) {
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={gt`${{ label: props.label }}, ${{ value: props.value }}`}
      accessibilityState={{ disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      className={
        props.borderTop
          ? "min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70 disabled:opacity-50"
          : "min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70 disabled:opacity-50"
      }
    >
      <Text textRole="body" className="text-foreground">
        {props.label}
      </Text>
      <Text
        textRole="footnote"
        className="min-w-0 flex-1 text-right text-foreground-muted"
        numberOfLines={1}
      >
        {props.value}
      </Text>
      <SymbolView
        name="chevron.right"
        size={14}
        tintColorClassName="accent-chevron"
        type="monochrome"
      />
    </Pressable>
  );
}

type AutomationListMode = "bots" | "scheduledTasks";

export function SettingsBotsRouteScreen(props?: {
  readonly targetBanner?: ReactNode;
  readonly onUserOpenEditor?: () => void;
}) {
  return (
    <SettingsAutomationListRouteScreen
      mode="bots"
      targetBanner={props?.targetBanner}
      onUserOpenEditor={props?.onUserOpenEditor}
    />
  );
}

export function SettingsScheduledTasksRouteScreen() {
  return <SettingsAutomationListRouteScreen mode="scheduledTasks" />;
}

function SettingsAutomationListRouteScreen({
  mode,
  targetBanner,
  onUserOpenEditor,
}: {
  readonly mode: AutomationListMode;
  readonly targetBanner?: ReactNode;
  readonly onUserOpenEditor?: () => void;
}) {
  const gt = useGT();
  const [now, setNow] = useState(Date.now);
  useFocusEffect(() => {
    const updateNow = () => setNow(Date.now());
    updateNow();
    const timer = setInterval(updateNow, 60_000);
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") updateNow();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  });
  const { availableTargets, selectedTargets, selectedProjectKey, projectGroups } =
    useSettingsEnvironmentFilter();
  const selectedGroup = projectGroups.find((group) => group.key === selectedProjectKey);
  const visibleEnvironments = settingsTargetsForProject(
    selectedTargets,
    selectedProjectKey === null ? null : selectedGroup,
  );
  const { startEditor, draftForEnvironment } = useScheduledTaskEditor();
  const navigation = useNavigation<NativeStackNavigationProp<ScheduledTaskRoutes>>();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const title = mode === "bots" ? gt`Bots` : gt`Scheduled tasks`;
  return (
    <SettingsScreen title={title} menus={[environmentMenu]}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {targetBanner}
        {visibleEnvironments.length > 0 ? (
          visibleEnvironments.map((environment) => (
            <EnvironmentTasks
              key={environment.environmentId}
              mode={mode}
              environment={environment}
              now={now}
              projectIds={
                selectedProjectKey === null
                  ? null
                  : (selectedGroup?.members
                      .filter(
                        (member) => member.project.environmentId === environment.environmentId,
                      )
                      .map((member) => member.project.id) ?? [])
              }
              onCreate={(action, existingTriggers) => {
                onUserOpenEditor?.();
                const baseDraft = draftForEnvironment(environment.environmentId);
                if (action?.kind === "edit") {
                  startEditor(
                    buildBotEditEditorState({
                      environmentId: environment.environmentId,
                      environmentLabel: environment.label,
                      baseDraft,
                      bot: action.bot,
                      triggers: existingTriggers ?? [],
                    }),
                  );
                  navigation.navigate("SettingsScheduledTaskEdit");
                  return;
                }
                const preset = action ? botPreset(action) : {};
                const botExtras =
                  action?.kind === "new"
                    ? {
                        botDraftId: randomUUID(),
                        botBaseline: null,
                        botTriggers: [] as readonly BotTriggerDraft[],
                        removedBotTriggerIds: [],
                        botSaveFailure: null,
                        botTriggerErrors: undefined,
                      }
                    : {};
                startEditor({
                  environmentId: environment.environmentId,
                  environmentLabel: environment.label,
                  draft: {
                    ...baseDraft,
                    ...preset,
                    ...botExtras,
                  },
                });
                navigation.navigate("SettingsScheduledTaskNew");
              }}
              onEdit={(task) => {
                onUserOpenEditor?.();
                startEditor({
                  environmentId: environment.environmentId,
                  environmentLabel: environment.label,
                  draft: editDraft(task),
                });
                navigation.navigate("SettingsScheduledTaskEdit");
              }}
            />
          ))
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            {availableTargets.length === 0
              ? mode === "bots"
                ? gt`Connect an environment to view and create Bots.`
                : gt`Connect an environment to view and create scheduled tasks.`
              : gt`No environments match these filters. Change the filter above.`}
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

export function SettingsScheduledTaskNewRouteScreen() {
  const gt = useGT();
  return <SettingsScheduledTaskEditorScreen title={gt`New scheduled task`} />;
}

export function SettingsScheduledTaskEditRouteScreen() {
  const gt = useGT();
  return <SettingsScheduledTaskEditorScreen title={gt`Edit scheduled task`} />;
}

function currentTimeMs(): number {
  return Date.now();
}

function triggerModeIcon(mode: BotTriggerMode) {
  if (mode === "fixed") return "calendar.badge.clock" as const;
  if (mode === "once") return "alarm" as const;
  if (mode === "webhook") return "link" as const;
  return "clock" as const;
}

function BotSkillSnapshotMount(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
}) {
  useAtomMount(providerWorkspaceSnapshotRefresh(props));
  return null;
}

const NOOP_SUBSCRIBE = () => () => {};

type EditingBotTrigger = { readonly isNew: boolean; readonly draft: BotTriggerDraft };

function SettingsScheduledTaskEditorScreen({ title: taskTitle }: { readonly title: string }) {
  const gt = useGT();
  const {
    editor,
    voiceOwnerKey,
    readEditor,
    setEditor,
    hasChanges,
    saving,
    setSaving,
    draftForEnvironment,
  } = useScheduledTaskEditor();
  const [openedTrigger, setOpenedTrigger] = useState<
    (EditingBotTrigger & { readonly ownerKey: string }) | null
  >(null);
  const [nestedTriggerDirty, setNestedTriggerDirty] = useState(false);
  const [standaloneTriggerDirty, setStandaloneTriggerDirty] = useState(false);
  const isFocused = useIsFocused();
  const draft = editor?.draft;
  // A link that swaps the editor must not let an open trigger apply to the new Bot's list.
  const triggerOwnerKey = editor
    ? `${voiceOwnerKey}:${editor.environmentId}:${draft?.botDraftId ?? ""}`
    : null;
  const editingTrigger =
    openedTrigger !== null && openedTrigger.ownerKey === triggerOwnerKey ? openedTrigger : null;
  const setEditingTrigger = (next: EditingBotTrigger | null) =>
    setOpenedTrigger(
      next === null || triggerOwnerKey === null ? null : { ...next, ownerKey: triggerOwnerKey },
    );
  const isBotOrTriggerEditor =
    draft?.bot !== undefined || Boolean(draft?.task?.botId || draft?.triggerBotId);
  useSuppressAndroidHomeFab(isFocused && isBotOrTriggerEditor);
  const title =
    editingTrigger !== null
      ? editingTrigger.isNew
        ? gt`New trigger`
        : gt`Edit trigger`
      : draft?.bot !== undefined
        ? draft.bot
          ? gt`Edit Bot`
          : gt`New Bot`
        : draft?.task?.botId
          ? gt`Edit trigger`
          : draft?.triggerBotId
            ? gt`Add trigger`
            : taskTitle;
  const { availableTargets } = useSettingsEnvironmentFilter();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  // Set once the save lands, so the removal guard lets the editor close.
  const saved = useRef(false);
  const ownerKey = editor ? `${voiceOwnerKey}:${editor.environmentId}` : null;
  const prompt = editor?.draft.prompt ?? "";
  const [selectionState, setSelectionState] = useState<{
    readonly ownerKey: string | null;
    readonly selection: ComposerEditorSelection;
  } | null>(null);
  const selection =
    selectionState?.ownerKey === ownerKey
      ? selectionState.selection
      : { start: prompt.length, end: prompt.length };
  const setSelection = (next: ComposerEditorSelection) =>
    setSelectionState({ ownerKey, selection: next });
  const setPrompt = (next: string) =>
    setEditor((current) =>
      current
        ? {
            ...current,
            draft: { ...current.draft, prompt: next },
          }
        : current,
    );
  const voiceInput = useVoiceInputController({
    ownerKey,
    label: editor?.draft.title.trim() || title,
    selection,
    readDraftMessage: () => {
      const current = readEditor();
      if (current?.environmentId !== editor?.environmentId) return null;
      return current?.draft.prompt ?? null;
    },
    onChangeSelection: setSelection,
    onChangeDraftMessage: (text) => {
      if (readEditor()?.environmentId === editor?.environmentId) setPrompt(text);
    },
    disabled: saving,
  });
  const discardDictation = voiceInput.discard;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the shared recorder must release this draft when its editor closes or changes environments
  useEffect(() => discardDictation, [discardDictation]);
  const requestCloseNestedTrigger = () => {
    if (!nestedTriggerDirty) {
      setEditingTrigger(null);
      return;
    }
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => {
          setNestedTriggerDirty(false);
          setEditingTrigger(null);
        },
      },
    ]);
  };
  const preventRemove = Boolean(
    editingTrigger !== null || standaloneTriggerDirty || hasChanges || saving || voiceInput.isBusy,
  );
  usePreventRemove(preventRemove, ({ data }) => {
    if (saved.current) {
      navigation.dispatch(data.action);
      return;
    }
    if (editingTrigger !== null) {
      requestCloseNestedTrigger();
      return;
    }
    if (saving) {
      Dialog.alert(gt`Saving task`, gt`Wait for the task to finish saving before leaving.`);
      return;
    }
    Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
      { text: gt`Keep editing`, style: "cancel" },
      {
        text: gt`Discard changes`,
        style: "destructive",
        onPress: () => {
          discardDictation();
          discardScheduledTaskEditor();
          navigation.dispatch(data.action);
        },
      },
    ]);
  });
  return (
    <SettingsScreen
      title={title}
      // Native Back pops before removal guards; a bar action lets the guard run first.
      guardBack={preventRemove}
    >
      <ScrollView
        key={editingTrigger === null ? "bot-editor" : `bot-trigger:${editingTrigger.draft.id}`}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {editor ? (
          <TaskForm
            key={editor.environmentId}
            environmentId={editor.environmentId}
            environmentLabel={
              availableTargets.find((target) => target.environmentId === editor.environmentId)
                ?.label ?? editor.environmentLabel
            }
            availableTargets={availableTargets}
            draft={editor.draft}
            saving={saving}
            setSaving={setSaving}
            dictationPending={voiceInput.blocksSubmission}
            editingTrigger={editingTrigger}
            setEditingTrigger={setEditingTrigger}
            onNestedTriggerDirtyChange={setNestedTriggerDirty}
            onRequestCloseNestedTrigger={requestCloseNestedTrigger}
            onStandaloneTriggerDirtyChange={setStandaloneTriggerDirty}
            promptField={
              <ScheduledTaskPromptField
                label={
                  editor.draft.bot !== undefined
                    ? gt`Standing instructions`
                    : editor.draft.task?.botId || editor.draft.triggerBotId
                      ? gt`Optional assignment and context`
                      : undefined
                }
                value={prompt}
                onChange={setPrompt}
                selection={selection}
                onChangeSelection={setSelection}
                disabled={saving}
                voiceInput={voiceInput}
              />
            }
            setDraft={(update) => {
              if (!saving)
                setEditor((current) =>
                  current ? { ...current, draft: update(current.draft) } : current,
                );
            }}
            setEnvironmentDraft={(update) => {
              if (!saving)
                setEditor((current) =>
                  current && current.environmentId === editor.environmentId
                    ? { ...current, draft: update(current.draft) }
                    : current,
                );
            }}
            onSaved={() => {
              saved.current = true;
              setStandaloneTriggerDirty(false);
              markScheduledTaskEditorSaved();
              if (navigation.isFocused()) navigation.goBack();
            }}
            onCancel={() => {
              navigation.goBack();
            }}
            onChangeEnvironment={(target) => {
              setNestedTriggerDirty(false);
              setEditingTrigger(null);
              setEditor((current) =>
                !current || target.environmentId === current.environmentId
                  ? current
                  : {
                      environmentId: target.environmentId,
                      environmentLabel: target.label,
                      draft: {
                        ...draftForEnvironment(target.environmentId),
                        ...(current.draft.bot === null
                          ? {
                              bot: null,
                              botDraftId: current.draft.botDraftId,
                              botBaseline: null,
                              botTriggers: current.draft.botTriggers ?? [],
                              removedBotTriggerIds: current.draft.removedBotTriggerIds ?? [],
                              botSaveFailure: null,
                              botTriggerErrors: undefined,
                              skills: current.draft.skills ?? [],
                              cloudMode: current.draft.cloudMode,
                              workspace: "root" as const,
                              limit: current.draft.limit ?? "",
                              scheduling: current.draft.scheduling ?? "disabled",
                              runtimeMode: current.draft.runtimeMode,
                              threadMode: current.draft.threadMode,
                            }
                          : {}),
                        title: current.draft.title,
                        prompt: current.draft.prompt,
                        schedule: current.draft.schedule,
                        enabled: current.draft.enabled,
                      },
                    },
              );
            }}
          />
        ) : (
          <Text className="px-2 text-base text-foreground-muted">
            {availableTargets.length === 0
              ? gt`Connect an environment to create a scheduled task.`
              : gt`No environments match the current filters. Change the filters to create a task.`}
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function keepsExplicitModelIn(
  draft: Draft,
  config: ReturnType<typeof useEnvironmentServerConfig>,
  projectId: ProjectId,
): boolean {
  if (!draft.modelSelectionIsExplicit) return false;
  const instanceId = draft.modelSelection?.instanceId;
  if (instanceId === undefined || !config?.settings) return true;
  const provider = config.providers.find((candidate) => candidate.instanceId === instanceId);
  return provider
    ? resolveReportedProviderEnabled(config.settings, projectId, provider)
    : resolveProjectProviderInstanceEnabled(config.settings, projectId, instanceId);
}

function TaskForm({
  environmentId,
  environmentLabel,
  availableTargets,
  draft,
  saving,
  setSaving,
  dictationPending,
  editingTrigger,
  setEditingTrigger,
  onNestedTriggerDirtyChange,
  onRequestCloseNestedTrigger,
  onStandaloneTriggerDirtyChange,
  promptField,
  setDraft,
  setEnvironmentDraft,
  onSaved,
  onCancel,
  onChangeEnvironment,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly availableTargets: readonly SettingsTarget[];
  readonly draft: Draft;
  readonly saving: boolean;
  readonly setSaving: (saving: boolean) => void;
  readonly dictationPending: boolean;
  readonly editingTrigger: EditingBotTrigger | null;
  readonly setEditingTrigger: (next: EditingBotTrigger | null) => void;
  readonly onNestedTriggerDirtyChange: (dirty: boolean) => void;
  readonly onRequestCloseNestedTrigger: () => void;
  readonly onStandaloneTriggerDirtyChange: (dirty: boolean) => void;
  readonly promptField: ReactNode;
  readonly setDraft: (update: (current: Draft) => Draft) => void;
  readonly setEnvironmentDraft: (update: (current: Draft) => Draft) => void;
  readonly onSaved: () => void;
  readonly onCancel: () => void;
  readonly onChangeEnvironment: (target: SettingsTarget) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { readEditor } = useScheduledTaskEditor();
  const navigation = useNavigation<NativeStackNavigationProp<ScheduledTaskRoutes>>();
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  // Pinned first. The chosen project stays listed after it is archived.
  const projects = useProjects()
    .filter(
      (project) =>
        project.environmentId === environmentId &&
        (project.archivedAt == null ||
          project.id === draft.projectId ||
          project.id === draft.task?.projectId),
    )
    .sort((left, right) => Number(right.pinnedAt != null) - Number(left.pinnedAt != null));
  const selectedProject = projects.find((project) => project.id === draft.projectId) ?? null;
  const automaticBaseRef = draft.workspace === "worktree" && !trimAsciiWhitespace(draft.baseRef);
  const automaticBaseRefCwd = automaticBaseRef ? (selectedProject?.workspaceRoot ?? null) : null;
  const automaticBaseRefs = usePaginatedBranches({
    environmentId,
    cwd: automaticBaseRefCwd,
    query: "",
  });
  const worktreeBaseRef = scheduledTaskWorktreeBaseRef(draft.baseRef, automaticBaseRefs.refs);
  // Until the project's refs load, the automatic base would save as `main`. A failed lookup falls back to it.
  const automaticBaseRefLoading =
    automaticBaseRefCwd !== null &&
    automaticBaseRefs.data === null &&
    automaticBaseRefs.error === null;
  const config = useEnvironmentServerConfig(environmentId);
  const destinationLabel = useScheduledTaskDestinationLabel(environmentId, draft.threadId);
  const boundThread = useScheduledTaskThread(environmentId, draft.threadId);
  // Bound runs use the thread's current model, so the locked row shows that one.
  const shownSelection =
    draft.threadId === null ? draft.modelSelection : (boundThread?.modelSelection ?? null);
  const modelOptions = buildModelOptions(config, null, undefined, draft.projectId);
  // Existing webhook tasks keep the option so they can still switch to a timer.
  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const upsert = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "scheduled task upsert",
    reportFailure: false,
  });
  const removeTriggerTask = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
    reportFailure: false,
  });
  // Hosts that serve `bots.mutate` refuse a trigger write when the host copy moved since opening.
  const canMutateBots = useAtomValue(serverEnvironment.mutateBot.permissionAtom(environmentId));
  const sendBotMutation = useBotMutationSend();
  const sendGuardedTrigger = async (
    step: BotMutationStep,
    revisions: Record<string, number | null>,
    cloudAny: boolean,
  ) => {
    const outcome = await sendExactHostTriggerStep(gt, m, {
      environmentId,
      step,
      cloudAny,
      canMutate: canMutateBots,
      mutationVersion: tasks.data?.botFeatures?.mutationVersion ?? null,
      send: sendBotMutation,
    });
    if (outcome.ok && (step.type === "upsertTrigger" || step.type === "deleteTrigger"))
      revisions[step.triggerId] = outcome.revision;
    return outcome;
  };
  const submissionPending = useRef(false);
  const [runSettingsOpen, setRunSettingsOpen] = useState(false);
  const [customSkillInput, setCustomSkillInput] = useState("");
  const [timePickerOpen, setTimePickerOpen] = useState(false);
  const [runAtPicker, setRunAtPicker] = useState<"date" | "time" | null>(null);
  const taskMissing =
    draft.task !== null &&
    tasks.data !== null &&
    !tasks.data.tasks.some((task) => task.id === draft.task?.id);
  const runAtZone = scheduleTimeZoneLabel(tasks.data?.timeZone);
  const environmentUnavailable = !availableTargets.some(
    (target) => target.environmentId === environmentId,
  );

  const failure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      void getMessages().then((resolveMessage) => {
        Dialog.alert(title, atomCommandFailureMessage(result, resolveMessage));
      });
    }
  };

  const offersOnce =
    config?.environment.capabilities.oneTimeSchedules === true ||
    draft.task?.schedule.type === "once";
  const offersThreadModes = config?.environment.capabilities.scheduledTaskThreadModes === true;
  const offersGateScripts = config?.environment.capabilities.scheduledTaskGateScripts === true;
  const bots = tasks.data?.bots ?? [];
  const botFeatures = readBotFeatures(tasks.data);
  const command = useAtomCommand(serverEnvironment.botCommand, { label: "Bot" });
  const isBot = draft.bot !== undefined;
  const triggerBotId = draft.task?.botId ?? draft.triggerBotId;
  const botBlocked = (isBot || !!triggerBotId) && needsBotHostUpdate(config?.environment);
  const owner = bots.find((bot) => bot.id === triggerBotId);
  const openScratch = useAtomCommand(projectEnvironment.openScratch);
  const chooseScratch = async () => {
    const result = await openScratch({ environmentId, input: {} });
    if (result._tag === "Success")
      setEnvironmentDraft((current) => ({
        ...changeDraftProject(current, result.value.id),
        modelSelection: current.modelSelection ?? scheduledTaskDefaultModel(config, result.value),
      }));
  };
  const offerScratch = isBot && !projects.some((p) => p.isScratch);
  const botTriggers = draft.botTriggers ?? [];
  const needsSecondPrecision =
    isBot &&
    botTriggers.some((trigger) =>
      botTriggerNeedsSecondPrecision(
        trigger,
        tasks.data?.tasks.find((entry) => entry.id === trigger.id)?.nextRunAt,
      ),
    );
  const nowMinute = useSyncExternalStore(
    !needsSecondPrecision ? minuteTick.subscribe : NOOP_SUBSCRIBE,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  const nowSecondMs = useSyncExternalStore(
    needsSecondPrecision ? secondTick.subscribe : NOOP_SUBSCRIBE,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const nowMs = needsSecondPrecision ? nowSecondMs : Date.parse(`${nowMinute}:00.000Z`);
  const botSkills = normalizeBotSkills(draft.skills);
  const discoveredSkills = isBot
    ? availableBotSkills(config, selectedProject?.workspaceRoot, draft.modelSelection)
    : [];
  const selectedProvider =
    config?.providers?.find(
      (provider) => provider.instanceId === draft.modelSelection?.instanceId,
    ) ?? null;
  const shouldMountSkillSnapshot =
    isBot &&
    botFeatures.skills &&
    selectedProvider !== null &&
    Boolean(selectedProject?.workspaceRoot) &&
    typeof serverEnvironment.providersValueAtom === "function";
  const cloudBlocked =
    isBot && !botFeatures.cloud && draft.cloudMode !== undefined && draft.enabled;
  const allowedBotRuntimeModes = RUNTIME_MODE_CHOICES.filter(
    (choice) =>
      managedRuntimeModeDenial(config?.managedPolicy, choice.mode) === undefined ||
      choice.mode === draft.runtimeMode,
  );
  const [standaloneTriggerInitial] = useState<BotTriggerDraft | null>(() => {
    if (!triggerBotId || isBot) return null;
    return draft.task
      ? taskToBotTriggerDraft(draft.task)
      : createEmptyBotTriggerDraft(randomUUID, { nowMs });
  });

  const saveStandaloneTrigger = async (triggerDraft: BotTriggerDraft) => {
    if (
      !triggerBotId ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      submissionPending.current ||
      saving ||
      taskMissing ||
      environmentUnavailable ||
      botBlocked
    )
      return;
    const ownerBot = owner;
    const projectId = ownerBot?.projectId ?? draft.projectId;
    const modelSelection =
      ownerBot?.modelSelection ??
      (draft.modelSelection
        ? withImplicitFastModeSelection(draft.modelSelection, config?.providers ?? [])
        : null);
    if (!projectId || !modelSelection) {
      Dialog.alert(m(msg("Trigger")), m(incompleteTrigger));
      return;
    }
    const liveTask = tasks.data?.tasks.find((entry) => entry.id === triggerDraft.id);
    const triggerToBuild = normalizeFriendlyBotTrigger(triggerDraft);
    const validationError = validateBotTriggerDraft(triggerToBuild, {
      offersOnce,
      webhookDenial,
      requiresSignature: (ownerBot?.runtimeMode ?? draft.runtimeMode) === "full-access",
      nowMs: currentTimeMs(),
      resolve: m,
    });
    if (validationError) {
      Dialog.alert(m(msg("Trigger")), validationError);
      return;
    }
    const existingBotTasks = (tasks.data?.tasks ?? [])
      .filter((entry) => entry.botId === triggerBotId)
      .map(taskToBotTriggerDraft);
    const siblings = existingBotTasks.some((entry) => entry.id === triggerToBuild.id)
      ? existingBotTasks.map((entry) => (entry.id === triggerToBuild.id ? triggerToBuild : entry))
      : [...existingBotTasks, triggerToBuild];
    const resolvedTitle = resolveBotTriggerTitle(triggerToBuild, siblings, {
      nowMs: currentTimeMs(),
      timeZone: tasks.data?.timeZone,
      locale,
      resolve: m,
    });
    const signatureResolution = resolveBotTriggerWebhookSignatureConflict(triggerToBuild, liveTask);
    if (signatureResolution.kind === "conflict") {
      Dialog.alert(
        m(msg("Trigger")),
        gt`Another device enabled webhook signature verification for "${{ title: resolvedTitle }}". Reopen it to review before saving.`,
      );
      return;
    }
    const fallbackRuntimeMode = ownerBot?.runtimeMode ?? draft.runtimeMode;
    const effectiveRuntimeMode =
      clampManagedRuntimeMode(config?.managedPolicy, fallbackRuntimeMode) ?? fallbackRuntimeMode;
    const syntheticBot: UltraBot = ownerBot ?? {
      id: triggerBotId,
      name: draft.title || m(msg("Bots")),
      instructions: "",
      description: "",
      enabled: true,
      projectId,
      modelSelection,
      runtimeMode: effectiveRuntimeMode,
      interactionMode: draft.task?.interactionMode ?? "default",
      threadMode: draft.threadMode,
      scheduling: "disabled",
      limitMinutes: null,
    };
    const triggerInput = buildBotTriggerUpsertInput({
      bot: syntheticBot,
      draft: triggerToBuild,
      title: resolvedTitle,
      creationSource: draft.task?.creationSource ?? "mobile",
      offersThreadModes,
      runtimeMode: effectiveRuntimeMode,
      liveTask,
    });
    if (!triggerInput) {
      Dialog.alert(m(msg("Trigger")), m(incompleteTrigger));
      return;
    }
    const writePath = botTriggerWritePath(tasks.data, canMutateBots);
    if (writePath === "waiting" || writePath === "denied") {
      Dialog.alert(m(msg("Trigger")), botTriggerWriteBlockedText(writePath, m));
      return;
    }
    // The revision this editor opened with, never the host's live copy.
    const guardedStep =
      writePath === "guarded"
        ? guardedTriggerUpsert(
            triggerInput,
            draft.task?.revision === undefined
              ? undefined
              : { [draft.task.id]: draft.task.revision },
          )
        : null;
    if (writePath === "guarded" && guardedStep === null) {
      Dialog.alert(m(msg("Trigger")), staleBotTriggerText(m));
      return;
    }
    submissionPending.current = true;
    setSaving(true);
    if (guardedStep !== null) {
      const outcome = await sendGuardedTrigger(guardedStep, {}, syntheticBot.cloudMode === "any");
      setSaving(false);
      if (!outcome.ok) {
        submissionPending.current = false;
        Dialog.alert(gt`Could not save task`, outcome.error);
        return;
      }
      onSaved();
      return;
    }
    const result = await upsert({ environmentId, input: triggerInput });
    setSaving(false);
    if (result._tag === "Failure") {
      submissionPending.current = false;
      failure(gt`Could not save task`, result);
      return;
    }
    onSaved();
  };

  const save = async () => {
    const current = readEditor();
    if (!current || current.environmentId !== environmentId) return;
    const draft = current.draft;
    if (
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      submissionPending.current ||
      saving ||
      dictationPending ||
      taskMissing ||
      environmentUnavailable ||
      botBlocked ||
      automaticBaseRefLoading
    )
      return;

    if (isBot) {
      if (
        !draft.title.trim() ||
        !draft.prompt.trim() ||
        !draft.projectId ||
        !draft.modelSelection
      ) {
        Dialog.alert(m(msg("Bots")), m(incompleteBot));
        return;
      }
      if (!projects.some((project) => project.id === draft.projectId)) {
        Dialog.alert(gt`Project unavailable`, gt`Choose a project in this environment.`);
        return;
      }
      if (!botFeatures.cloud && draft.cloudMode !== undefined && draft.enabled) {
        Dialog.alert(
          m(msg("Cloud mode unavailable")),
          m(
            msg(
              "This environment is not configured for Cloud Bots. Switch to Local or pause this Bot to save.",
            ),
          ),
        );
        return;
      }
      const clampedRuntime =
        clampManagedRuntimeMode(config?.managedPolicy, draft.runtimeMode) ?? draft.runtimeMode;
      const baseInput: ScheduledTaskUpsertInput = {
        title: draft.title.trim(),
        prompt: draft.prompt.trim(),
        projectId: draft.projectId,
        modelSelection: withImplicitFastModeSelection(
          draft.modelSelection,
          config?.providers ?? [],
        ),
        schedule: { type: "interval", everyMs: 60_000 },
        enabled: draft.enabled,
        threadId: null,
        ...(offersThreadModes ? { threadMode: draft.threadMode } : {}),
        workspaceStrategy: { type: "root" },
        runtimeMode: clampedRuntime,
        interactionMode: draft.bot?.interactionMode ?? "default",
        creationSource: "mobile",
      };
      const stableBotId = draft.bot?.id ?? draft.botDraftId ?? randomUUID();
      const request = saveBot(draft, baseInput, () => stableBotId, botFeatures);
      if (!request) {
        Dialog.alert(
          m(msg("Maximum run time (minutes)")),
          m(msg("Enter a positive whole number.")),
        );
        return;
      }
      const saveNowMs = currentTimeMs();
      const currentTriggers = draft.botTriggers ?? [];
      const preparedTriggers: Array<{
        readonly draft: BotTriggerDraft;
        readonly title: string;
        readonly input: ScheduledTaskUpsertInput;
      }> = [];
      const savedTriggerMeta: Record<string, SavedBotTriggerMeta> = {};
      for (const trigger of currentTriggers) {
        if (!trigger.dirty) continue;
        const liveTrigger = tasks.data?.tasks.find((entry) => entry.id === trigger.id);
        const triggerToBuild = normalizeFriendlyBotTrigger(trigger);
        const validationError = validateBotTriggerDraft(triggerToBuild, {
          offersOnce,
          webhookDenial,
          requiresSignature: clampedRuntime === "full-access",
          nowMs: saveNowMs,
          resolve: m,
        });
        if (validationError) {
          Dialog.alert(m(msg("Trigger")), validationError);
          return;
        }
        const resolvedTitle = resolveBotTriggerTitle(triggerToBuild, currentTriggers, {
          nowMs: saveNowMs,
          timeZone: tasks.data?.timeZone,
          locale,
          resolve: m,
        });
        const signatureResolution = resolveBotTriggerWebhookSignatureConflict(
          triggerToBuild,
          liveTrigger,
        );
        if (signatureResolution.kind === "conflict") {
          Dialog.alert(
            m(msg("Trigger")),
            gt`Another device enabled webhook signature verification for "${{ title: resolvedTitle }}". Reopen it to review before saving.`,
          );
          return;
        }
        const triggerInput = buildBotTriggerUpsertInput({
          bot: request.bot,
          draft: triggerToBuild,
          title: resolvedTitle,
          creationSource: liveTrigger?.creationSource ?? "mobile",
          offersThreadModes,
          runtimeMode: clampedRuntime,
          liveTask: liveTrigger,
        });
        if (!triggerInput) {
          Dialog.alert(m(msg("Trigger")), m(incompleteTrigger));
          return;
        }
        savedTriggerMeta[trigger.id] = {
          savedRunAt:
            triggerInput.schedule.type === "once" ? triggerInput.schedule.runAt : undefined,
          savedSchedule: triggerInput.schedule,
          savedTitle: resolvedTitle,
          trigger: triggerToBuild,
        };
        preparedTriggers.push({
          draft: triggerToBuild,
          title: resolvedTitle,
          input: triggerInput,
        });
      }
      const writePath = botTriggerWritePath(tasks.data, canMutateBots);
      const removedTriggers = draft.removedBotTriggerIds ?? [];
      const openedRevisions = draft.botTriggerRevisions;
      if (
        (writePath === "waiting" || writePath === "denied") &&
        (preparedTriggers.length > 0 || removedTriggers.length > 0)
      ) {
        Dialog.alert(m(msg("Bots")), botTriggerWriteBlockedText(writePath, m));
        return;
      }
      if (
        writePath === "guarded" &&
        firstStaleTrigger(
          preparedTriggers.map((entry) => entry.input),
          removedTriggers.map((entry) => entry.id),
          openedRevisions,
        ) !== null
      ) {
        Dialog.alert(m(msg("Bots")), staleBotTriggerText(m));
        return;
      }
      const savedRevisions: Record<string, number | null> = {};
      submissionPending.current = true;
      setSaving(true);
      const raisesToFullAccess = raisesBotToFullAccess(draft.bot, request.bot);
      const outcome = await executeBotSave({
        botPersisted: draft.bot !== null,
        botDirty: isBotFieldsDirty(draft.botBaseline, request.bot),
        raisesToFullAccess,
        saveBot: async (create) => {
          const result = await command({
            environmentId,
            input: { type: "save", create, bot: request.bot },
          });
          if (result._tag === "Success") return { ok: true };
          return {
            ok: false,
            error: isAtomCommandInterrupted(result)
              ? m(msg("Save was interrupted."))
              : atomCommandFailureMessage(result, m),
          };
        },
        triggers: preparedTriggers,
        removedTriggers,
        upsertTrigger: async (triggerInput) => {
          if (writePath === "guarded") {
            const guardedStep = guardedTriggerUpsert(triggerInput, {
              ...openedRevisions,
              ...withoutNulls(savedRevisions),
            });
            if (guardedStep === null) return { ok: false, error: staleBotTriggerText(m) };
            return sendGuardedTrigger(guardedStep, savedRevisions, request.bot.cloudMode === "any");
          }
          const result = await upsert({ environmentId, input: triggerInput });
          if (result._tag === "Success") return { ok: true };
          return {
            ok: false,
            error: isAtomCommandInterrupted(result)
              ? m(msg("Save was interrupted."))
              : atomCommandFailureMessage(result, m),
          };
        },
        deleteTrigger: async (id) => {
          if (writePath === "guarded") {
            const guardedStep = guardedTriggerDelete(request.bot.id, id, openedRevisions);
            if (guardedStep === null) return { ok: false, error: staleBotTriggerText(m) };
            return sendGuardedTrigger(guardedStep, savedRevisions, request.bot.cloudMode === "any");
          }
          const result = await removeTriggerTask({ environmentId, input: { id } });
          if (result._tag === "Success") return { ok: true };
          return {
            ok: false,
            error: isAtomCommandInterrupted(result)
              ? m(msg("Save was interrupted."))
              : atomCommandFailureMessage(result, m),
          };
        },
      });
      submissionPending.current = false;
      setSaving(false);
      if (Object.keys(savedRevisions).length > 0)
        setDraft((prev) => ({
          ...prev,
          botTriggerRevisions: mergeTriggerRevisions(prev.botTriggerRevisions, savedRevisions),
        }));
      if (outcome.botError !== null) {
        // Triggers sent ahead of the Bot are already saved, so a retry must not send them again.
        if (raisesToFullAccess)
          setDraft((prev) => applyBotSaveResult(prev, request.bot, outcome, m, savedTriggerMeta));
        Dialog.alert(m(msg("Bots")), outcome.botError);
        return;
      }
      if (outcome.failures.length > 0) {
        setDraft((prev) => applyBotSaveResult(prev, request.bot, outcome, m, savedTriggerMeta));
        Dialog.alert(m(msg("Partial save")), formatBotPartialSaveError(outcome, m));
        return;
      }
      // The Bot designs the new appearance in its own chat, where its four options appear.
      const designRequest = avatarDesignRequest(draft.bot, draft.avatarDescription);
      if (designRequest)
        void command({
          environmentId,
          input: botMessage(
            request.bot.id,
            m(msg`Update your avatar: ${{ description: designRequest }}`),
          ),
        }).then((result) => {
          if (result._tag !== "Success")
            Dialog.alert(m(msg("Bots")), botMessageFailure(squashAtomCommandFailure(result), m));
        });
      onSaved();
      return;
    }

    const liveTask = tasks.data?.tasks.find((task) => task.id === draft.task?.id);
    // Preserve signatures edited on other clients by sending the task's current value.
    const schedule = scheduleFromDraft(
      draft.schedule.mode === "webhook" && liveTask?.schedule.type === "webhook"
        ? { ...draft.schedule, signature: liveTask.schedule.signature }
        : draft.schedule,
      cannotInheritWebhookSettings(draft.task?.schedule.type, liveTask?.schedule.type),
    );
    if (
      draft.schedule.mode === "webhook" &&
      parseMaxDeliveryAge(draft.schedule.maxDeliveryAgeMinutes) === undefined
    ) {
      Dialog.alert(
        gt`Invalid age limit`,
        gt`Enter whole minutes from 1 to ${{ max: MAX_WEBHOOK_DELIVERY_AGE_MINUTES }}, or leave it blank.`,
      );
      return;
    }
    if (draft.schedule.mode === "once" && !offersOnce) {
      Dialog.alert(
        gt`Once is not available here`,
        gt`This environment runs an older ${{ product: "T3 Code" }}. Update it to schedule a one-time task, or pick another schedule.`,
      );
      return;
    }
    const parsedFilters = parseWebhookFilterDrafts(draft.schedule.filters, m);
    if (draft.schedule.mode === "webhook" && "error" in parsedFilters) {
      Dialog.alert(gt`Invalid filter`, parsedFilters.error);
      return;
    }
    if (draft.schedule.mode === "webhook" && schedule === null) {
      Dialog.alert(
        gt`Invalid webhook settings`,
        gt`Each dedupe key must contain a valid request placeholder. The coalesce window must be whole seconds from 10 to 3600, or blank.`,
      );
      return;
    }
    if (
      !draft.title.trim() ||
      (!triggerBotId && !draft.prompt.trim()) ||
      !draft.projectId ||
      !draft.modelSelection ||
      !schedule ||
      (draft.workspace === "existing_worktree" && !draft.checkoutPath.trim())
    ) {
      if (triggerBotId) Dialog.alert(m(msg("Trigger")), m(incompleteTrigger));
      else
        Dialog.alert(
          gt`Incomplete task`,
          gt`Add a name, prompt, project, model, valid schedule, and checkout path if needed.`,
        );
      return;
    }
    if (!projects.some((project) => project.id === draft.projectId)) {
      Dialog.alert(gt`Project unavailable`, gt`Choose a project in this environment.`);
      return;
    }
    const input: ScheduledTaskUpsertInput = {
      ...(triggerBotId ? { botId: triggerBotId } : {}),
      ...(draft.task ? { id: draft.task.id, requireExisting: true } : {}),
      title: draft.title.trim(),
      prompt: draft.prompt.trim(),
      projectId: draft.projectId,
      modelSelection:
        owner?.modelSelection ??
        withImplicitFastModeSelection(draft.modelSelection, config?.providers ?? []),
      schedule,
      enabled: draft.enabled,
      threadId: draft.threadId,
      ...(draft.threadId === null && draft.task?.threadId != null ? { unbindThread: true } : {}),
      ...(offersThreadModes ? { threadMode: draft.threadMode } : {}),
      ...(draft.sendMode === (draft.task?.sendMode ?? "queue") ? {} : { sendMode: draft.sendMode }),
      workspaceStrategy:
        draft.workspace === "root"
          ? { type: "root" }
          : draft.workspace === "existing_worktree"
            ? { type: "existing_worktree", worktreePath: draft.checkoutPath.trim() }
            : {
                type: "worktree",
                baseRef: worktreeBaseRef,
                startFromOrigin: draft.startFromOrigin,
              },
      // Tasks have no mode picker; a mode above the administrator's ceiling is refused.
      runtimeMode:
        clampManagedRuntimeMode(config?.managedPolicy, draft.runtimeMode) ?? draft.runtimeMode,
      interactionMode: draft.task?.interactionMode ?? "default",
      ...(offersGateScripts ? { gateScript: draft.gateScript.trim() || null } : {}),
      creationSource: draft.task?.creationSource ?? "mobile",
    };
    submissionPending.current = true;
    setSaving(true);
    const result = await upsert({ environmentId, input });
    setSaving(false);
    if (result._tag === "Failure") {
      submissionPending.current = false;
      failure(gt`Could not save task`, result);
      return;
    }
    onSaved();
  };

  if (isBot && editingTrigger !== null) {
    // The list can change under an open editor; never retarget the edit to another row.
    const finishTriggerEdit = (outcome: BotTriggerListEdit | null) => {
      if (outcome === null) return;
      onNestedTriggerDirtyChange(false);
      setEditingTrigger(null);
      if (outcome.conflict === "missing") {
        Dialog.alert(
          m(msg("Trigger")),
          gt`This trigger was removed while you were editing. Your changes were not applied.`,
        );
      } else if (outcome.conflict === "changed") {
        Dialog.alert(
          m(msg("Trigger")),
          gt`This trigger changed while you were editing. Your changes were not applied.`,
        );
      }
    };
    const liveTriggerTask = editingTrigger.draft.persisted
      ? (tasks.data?.tasks.find((entry) => entry.id === editingTrigger.draft.id) ?? null)
      : null;
    return (
      <BotTriggerEditor
        key={editingTrigger.draft.id}
        botName={draft.title}
        environmentLabel={environmentLabel}
        botEnabled={draft.enabled}
        isCloudBot={draft.cloudMode !== undefined}
        isNew={editingTrigger.isNew}
        initialDraft={editingTrigger.draft}
        liveTask={liveTriggerTask}
        timeZone={tasks.data?.timeZone}
        offersOnce={offersOnce || editingTrigger.draft.mode === "once"}
        webhookDenial={webhookDenial}
        disabled={saving || environmentUnavailable || !canOperate}
        renderWebhookDetails={({ task, signatureConfigured, disabled }) => (
          <WebhookScheduleDetails
            environmentId={environmentId}
            task={task}
            signatureConfigured={signatureConfigured}
            disabled={disabled}
          />
        )}
        onChangeDraft={(next) =>
          onNestedTriggerDirtyChange(
            botTriggerDraftSignature(next) !== botTriggerDraftSignature(editingTrigger.draft),
          )
        }
        onApply={(updated) => {
          let outcome: BotTriggerListEdit | null = null;
          setDraft((current) => {
            const edit = commitBotTriggerEdit(
              current.botTriggers ?? [],
              current.removedBotTriggerIds ?? [],
              { original: editingTrigger.draft, isNew: editingTrigger.isNew },
              updated,
            );
            outcome = edit;
            if (edit.conflict !== null) return current;
            const nextErrors = current.botTriggerErrors
              ? Object.fromEntries(
                  Object.entries(current.botTriggerErrors).filter(([id]) => id !== updated.id),
                )
              : undefined;
            return {
              ...current,
              botTriggers: edit.triggers,
              botSaveFailure: null,
              botTriggerErrors:
                nextErrors && Object.keys(nextErrors).length > 0 ? nextErrors : undefined,
            };
          });
          finishTriggerEdit(outcome);
        }}
        onCancel={onRequestCloseNestedTrigger}
        onRemove={
          editingTrigger.isNew
            ? undefined
            : () => {
                let outcome: BotTriggerListEdit | null = null;
                setDraft((current) => {
                  const fallbackTitle = resolveBotTriggerTitle(
                    editingTrigger.draft,
                    current.botTriggers ?? [],
                    { nowMs, timeZone: tasks.data?.timeZone, locale, resolve: m },
                  );
                  const edit = removeBotTriggerEdit(
                    current.botTriggers ?? [],
                    current.removedBotTriggerIds ?? [],
                    editingTrigger.draft,
                    fallbackTitle,
                  );
                  outcome = edit;
                  if (edit.conflict !== null) return current;
                  return {
                    ...current,
                    botTriggers: edit.triggers,
                    removedBotTriggerIds: edit.removed,
                    botSaveFailure: null,
                  };
                });
                finishTriggerEdit(outcome);
              }
        }
      />
    );
  }

  if (triggerBotId && !isBot && standaloneTriggerInitial !== null) {
    const liveTask = tasks.data
      ? (tasks.data.tasks.find((entry) => entry.id === draft.task?.id) ?? null)
      : draft.task;
    return (
      <View className="gap-5">
        {taskMissing ? (
          <Text className="px-1 text-base text-danger-foreground">
            <T>This task no longer exists.</T>
          </Text>
        ) : null}
        {botBlocked ? (
          <Text className="px-1 text-base text-danger-foreground">{m(botHostWarning)}</Text>
        ) : null}
        {environmentUnavailable ? (
          <Text className="px-1 text-base text-danger-foreground">
            <T>This environment is disconnected. Reconnect before saving.</T>
          </Text>
        ) : null}
        <BotTriggerEditor
          key={standaloneTriggerInitial.id}
          botName={owner?.name ?? draft.title}
          environmentLabel={environmentLabel}
          botEnabled={owner?.enabled ?? true}
          isCloudBot={readBotCloudMode(owner) !== undefined}
          isNew={draft.task === null}
          initialDraft={standaloneTriggerInitial}
          liveTask={liveTask}
          timeZone={tasks.data?.timeZone}
          offersOnce={offersOnce}
          webhookDenial={webhookDenial}
          disabled={!canOperate || saving || taskMissing || environmentUnavailable || botBlocked}
          saving={saving}
          submitLabel={saving ? gt`Saving…` : gt`Save trigger`}
          renderWebhookDetails={({ task, signatureConfigured, disabled }) => (
            <WebhookScheduleDetails
              environmentId={environmentId}
              task={task}
              signatureConfigured={signatureConfigured}
              disabled={disabled}
            />
          )}
          onChangeDraft={(next) =>
            onStandaloneTriggerDirtyChange(
              botTriggerDraftSignature(next) !== botTriggerDraftSignature(standaloneTriggerInitial),
            )
          }
          onApply={(updated) => void saveStandaloneTrigger(updated)}
          onCancel={onCancel}
        />
      </View>
    );
  }

  if (isBot) {
    const projectLabel = projects.some((p) => p.id === draft.projectId && p.isScratch)
      ? gt`No project`
      : (selectedProject?.title ??
        (projects.length ? gt`Choose project` : gt`No projects available`));
    const modelLabel =
      modelOptions.find(
        (option) =>
          option.selection.instanceId === shownSelection?.instanceId &&
          option.selection.model === shownSelection?.model,
      )?.label ??
      shownSelection?.model ??
      (modelOptions.length ? gt`Choose model` : gt`No models available`);
    const runtimeModeLabel = m(
      RUNTIME_MODE_CHOICES.find((choice) => choice.mode === draft.runtimeMode)?.label ??
        draft.runtimeMode,
    );
    const runSettingsSummary = [modelLabel, runtimeModeLabel, projectLabel].join(" · ");
    const limitNumber = draft.limit?.trim() ? Number(draft.limit) : null;
    const invalidLimit =
      limitNumber !== null && (!Number.isSafeInteger(limitNumber) || limitNumber < 1);
    const missingRequired =
      !draft.title.trim() || !draft.prompt.trim() || !draft.projectId || !draft.modelSelection;
    const invalidTriggersCount = countInvalidBotTriggers(botTriggers, {
      nowMs,
      timeZone: tasks.data?.timeZone,
      offersOnce,
      webhookDenial,
    });
    const recap = botRecapText(
      {
        botBlocked,
        environmentUnavailable,
        missingRequired,
        invalidLimit,
        cloudBlocked,
        invalidTriggersCount,
        enabled: draft.enabled,
        triggerCount: botTriggers.length,
        hasPartialFailure: Boolean(draft.botSaveFailure),
      },
      m,
    );
    const showSkillsSection = botFeatures.skills || botSkills.length > 0;
    const showCloudSection = botFeatures.cloud || draft.cloudMode !== undefined;
    const cloudModeKey = draft.cloudMode ?? "local";
    const cloudOptions: ReadonlyArray<{ readonly id: string; readonly title: string }> = [
      { id: "local", title: m(botCloudModeLabels.local) },
      ...(botFeatures.cloud || draft.cloudMode === "pinned"
        ? [{ id: "pinned", title: m(botCloudModeLabels.pinned) }]
        : []),
      ...(botFeatures.cloud || draft.cloudMode === "any"
        ? [{ id: "any", title: m(botCloudModeLabels.any) }]
        : []),
    ];

    return (
      <View className="gap-5">
        {shouldMountSkillSnapshot && selectedProvider && selectedProject?.workspaceRoot ? (
          <BotSkillSnapshotMount
            environmentId={environmentId}
            instanceId={selectedProvider.instanceId}
            cwd={selectedProject.workspaceRoot}
          />
        ) : null}
        <View
          className="gap-5"
          pointerEvents={saving ? "none" : "auto"}
          accessibilityElementsHidden={saving}
          importantForAccessibility={saving ? "no-hide-descendants" : "auto"}
        >
          {botBlocked ? (
            <Text className="px-1 text-base text-danger-foreground">{m(botHostWarning)}</Text>
          ) : null}
          {environmentUnavailable ? (
            <Text className="px-1 text-base text-danger-foreground">
              <T>This environment is disconnected. Reconnect before saving.</T>
            </Text>
          ) : null}
          {cloudBlocked ? (
            <Text className="px-1 text-base text-danger-foreground">
              <T>
                Cloud Bots are not configured on this host. Switch to Local or pause this Bot to
                save.
              </T>
            </Text>
          ) : null}
          {draft.botSaveFailure ? (
            <Text className="px-1 text-base text-danger-foreground">{draft.botSaveFailure}</Text>
          ) : null}

          <SettingsSection>
            <SelectRow
              label={gt`Runs on`}
              value={environmentLabel}
              valueIcon={
                <EnvironmentMachineSymbol
                  kind={resolveEnvironmentMachineKind(config)}
                  size={18}
                  tintColorClassName="accent-foreground-muted"
                />
              }
              actions={
                draft.bot || saving || dictationPending
                  ? []
                  : availableTargets.map((target) => ({
                      id: target.environmentId,
                      title: target.label,
                      image:
                        ENVIRONMENT_MACHINE_SYMBOLS[
                          resolveEnvironmentMachineKind(target.serverConfig)
                        ],
                      state: target.environmentId === environmentId ? "on" : undefined,
                    }))
              }
              onSelect={(id) => {
                const target = availableTargets.find((entry) => entry.environmentId === id);
                if (target) onChangeEnvironment(target);
              }}
            />
            <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
              <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                {draft.enabled
                  ? gt({ context: "switch label, whether the Bot runs" })`Enabled`
                  : gt({ context: "switch label, Bot is paused" })`Paused`}
              </Text>
              <ThemedSwitch
                accessibilityLabel={gt`Bot enabled`}
                value={draft.enabled}
                onValueChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
              />
            </View>
          </SettingsSection>

          <SettingsSection
            key={draft.bot?.id ?? draft.botDraftId ?? "new-bot"}
            title={m(msg("Bots"))}
          >
            <FormField
              label={gt`Name`}
              disabled={saving}
              value={draft.title}
              placeholder={gt`Give your Bot a name`}
              inputClassName="min-h-[44px] font-sans text-base text-foreground android:min-h-[48px]"
              onChange={(title) => setDraft((current) => ({ ...current, title }))}
            />
            <FormField
              label={gt`Avatar description`}
              value={draft.avatarDescription ?? ""}
              placeholder={gt`Describe any character`}
              disabled={saving}
              onChange={(avatarDescription) =>
                setDraft((current) => ({
                  ...current,
                  avatarDescription: avatarDescription.slice(0, 512),
                }))
              }
            />
            {(draft.bot?.avatar || draft.bot?.avatarDraft) && (
              <Button
                tone="secondary"
                disabled={saving}
                label={gt`Reset avatar`}
                onPress={() => {
                  const botId = draft.bot?.id;
                  if (!botId) return;
                  void command({
                    environmentId,
                    input: { type: "avatar", id: botId, change: { action: "reset" } },
                  }).then((result) => {
                    if (result._tag === "Success")
                      setDraft((current) => ({ ...current, avatarDescription: "" }));
                    else Dialog.alert(m(msg("Bots")), atomCommandFailureMessage(result, m));
                  });
                }}
              />
            )}
            {promptField}
          </SettingsSection>

          <SettingsSection
            title={
              botTriggers.length > 0
                ? gt`Triggers (${{ count: botTriggers.length }})`
                : gt`Triggers`
            }
            footer={
              botTriggers.length > 0
                ? gt`Each trigger runs the Bot independently. You can also run it on demand.`
                : gt`On demand only. Add a trigger to run this Bot automatically.`
            }
          >
            {botTriggers.map((rawTrigger, index) => {
              const trigger = normalizeFriendlyBotTrigger(rawTrigger);
              const liveTriggerTask = tasks.data?.tasks.find((entry) => entry.id === trigger.id);
              const forecast = computeBotTriggerForecast(trigger, {
                nowMs,
                timeZone: tasks.data?.timeZone,
                locale,
                offersOnce: offersOnce || trigger.persisted,
                webhookDenial,
                persistedNextRunAt: liveTriggerTask?.nextRunAt,
                resolve: m,
              });
              const resolvedTitle = resolveBotTriggerTitle(trigger, botTriggers, {
                nowMs,
                timeZone: tasks.data?.timeZone,
                locale,
                resolve: m,
              });
              const detail = formatBotTriggerDetail({
                trigger,
                forecast,
                botEnabled: draft.enabled,
                nowMs,
                locale,
                timeZone: tasks.data?.timeZone,
                resolve: m,
              });
              const triggerError = draft.botTriggerErrors?.[trigger.id];
              return (
                <Pressable
                  key={trigger.id}
                  accessibilityRole="button"
                  accessibilityLabel={gt`Edit ${{ title: resolvedTitle }}`}
                  disabled={saving}
                  onPress={() => {
                    onNestedTriggerDirtyChange(false);
                    setEditingTrigger({ isNew: false, draft: trigger });
                  }}
                  className={
                    index === 0
                      ? "min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
                      : "min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
                  }
                >
                  <SymbolView
                    name={triggerModeIcon(trigger.mode)}
                    size={18}
                    tintColorClassName="accent-primary-text"
                  />
                  <View className="min-w-0 flex-1 gap-0.5">
                    <Text textRole="body" className="text-foreground" numberOfLines={1}>
                      {resolvedTitle}
                    </Text>
                    <Text
                      className={
                        forecast.error
                          ? "text-sm text-danger-foreground"
                          : "text-sm text-foreground-muted"
                      }
                      numberOfLines={2}
                    >
                      {detail}
                    </Text>
                    {trigger.assignment.trim() ? (
                      <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                        {trigger.assignment.trim()}
                      </Text>
                    ) : null}
                    {triggerError ? (
                      <Text className="text-xs text-danger-foreground" numberOfLines={2}>
                        {triggerError}
                      </Text>
                    ) : null}
                  </View>
                  <Text textRole="footnote" className="font-t3-medium text-primary-text">
                    <T>Edit</T>
                  </Text>
                </Pressable>
              );
            })}
            <Pressable
              accessibilityRole="button"
              disabled={saving}
              onPress={() => {
                onNestedTriggerDirtyChange(false);
                setEditingTrigger({
                  isNew: true,
                  draft: createEmptyBotTriggerDraft(randomUUID, { nowMs }),
                });
              }}
              className={
                botTriggers.length > 0
                  ? "min-h-14 flex-row items-center justify-center gap-2 border-t border-border-subtle px-4 py-3 active:opacity-70"
                  : "min-h-14 flex-row items-center justify-center gap-2 px-4 py-3 active:opacity-70"
              }
            >
              <SymbolView name="plus" size={16} tintColorClassName="accent-primary-text" />
              <Text textRole="body" className="font-t3-medium text-primary-text">
                {m(msg("Add trigger"))}
              </Text>
            </Pressable>
          </SettingsSection>

          {showSkillsSection ? (
            <SettingsSection
              title={gt`Skills (optional)`}
              footer={gt`Requested explicitly when this Bot wakes up. Does not change permissions.`}
            >
              {discoveredSkills.length > 0 ? (
                <SelectRow
                  label={gt`Available skills`}
                  value={
                    botSkills.length > 0 ? gt`${{ count: botSkills.length }} selected` : gt`None`
                  }
                  actions={discoveredSkills.map((skill) => ({
                    id: skill.name,
                    title: skill.name,
                    attributes: { keepsMenuPresented: true },
                    state: botSkills.some(
                      (selected) => selected.toLowerCase() === skill.name.toLowerCase(),
                    )
                      ? ("on" as const)
                      : undefined,
                  }))}
                  onSelect={(skillName) =>
                    setDraft((current) => ({
                      ...current,
                      skills: toggleBotSkill(current.skills, skillName),
                    }))
                  }
                />
              ) : null}
              {botSkills.map((skillName, index) => (
                <View
                  key={skillName}
                  className={
                    index === 0 && discoveredSkills.length === 0
                      ? "min-h-12 flex-row items-center gap-3 py-1 pl-4 pr-1"
                      : "min-h-12 flex-row items-center gap-3 border-t border-border-subtle py-1 pl-4 pr-1"
                  }
                >
                  <Text
                    textRole="body"
                    className="min-w-0 flex-1 text-foreground"
                    numberOfLines={1}
                  >
                    {skillName}
                  </Text>
                  {botFeatures.skills ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Remove skill ${{ name: skillName }}`}
                      disabled={saving}
                      onPress={() =>
                        setDraft((current) => ({
                          ...current,
                          skills: toggleBotSkill(current.skills, skillName),
                        }))
                      }
                      className="min-h-[44px] min-w-[44px] shrink-0 items-center justify-center active:opacity-70 android:min-h-[48px] android:min-w-[48px]"
                    >
                      <SymbolView
                        name="xmark"
                        size={14}
                        tintColorClassName="accent-foreground-muted"
                      />
                    </Pressable>
                  ) : null}
                </View>
              ))}
              {botFeatures.skills ? (
                <View
                  className={
                    discoveredSkills.length > 0 || botSkills.length > 0
                      ? "flex-row items-center gap-2 border-t border-border-subtle px-4 py-2.5"
                      : "flex-row items-center gap-2 px-4 py-2.5"
                  }
                >
                  <RNTextInput
                    accessibilityLabel={gt`Add skill by name`}
                    value={customSkillInput}
                    readOnly={saving}
                    onChangeText={setCustomSkillInput}
                    textAlignVertical="center"
                    placeholder={gt`Add skill by name`}
                    placeholderTextColorClassName="accent-foreground-muted"
                    className="min-h-[44px] min-w-0 flex-1 font-sans text-base text-foreground android:min-h-[48px]"
                  />
                  <BotActionButton
                    label={gt`Add`}
                    accessibilityLabel={gt`Add skill`}
                    disabled={saving || !customSkillInput.trim()}
                    onPress={() => {
                      const trimmed = customSkillInput.trim();
                      if (!trimmed) return;
                      setDraft((current) => ({
                        ...current,
                        skills: addBotSkill(current.skills, trimmed),
                      }));
                      setCustomSkillInput("");
                    }}
                  />
                </View>
              ) : null}
            </SettingsSection>
          ) : null}

          {showCloudSection ? (
            <SettingsSection
              title={gt`Cloud scheduling`}
              footer={
                !botFeatures.cloud
                  ? gt`Cloud Bots are not configured on this host.`
                  : draft.cloudMode === "pinned"
                    ? gt`Cloud queues scheduled runs and webhooks for this host. Cloud webhooks require the sender to be connected to Tailscale.`
                    : draft.cloudMode === "any"
                      ? gt`Cloud queues runs for any eligible online host. Another host needs a matching copy of this Bot. Ask Ultra to set one up. Cloud webhooks require the sender to be connected to Tailscale.`
                      : gt`Runs locally on this host only.`
              }
            >
              <SelectRow
                label={gt`Run mode`}
                value={m(botCloudModeLabels[cloudModeKey])}
                actions={cloudOptions.map((option) => ({
                  id: option.id,
                  title: option.title,
                  state: cloudModeKey === option.id ? ("on" as const) : undefined,
                }))}
                onSelect={(id) =>
                  setDraft((current) => ({
                    ...current,
                    cloudMode: id === "local" ? undefined : (id as BotCloudMode),
                  }))
                }
              />
            </SettingsSection>
          ) : null}

          <SettingsSection>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: runSettingsOpen }}
              onPress={() => setRunSettingsOpen((open) => !open)}
              className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
            >
              <SymbolView
                name="slider.horizontal.3"
                size={18}
                tintColorClassName="accent-foreground-muted"
              />
              <View className="min-w-0 flex-1 gap-0.5">
                <Text textRole="body" className="text-foreground">
                  <T>Run settings</T>
                </Text>
                <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                  {runSettingsSummary}
                </Text>
              </View>
              <SymbolView
                name={runSettingsOpen ? "chevron.up" : "chevron.down"}
                size={14}
                tintColorClassName="accent-chevron"
                type="monochrome"
              />
            </Pressable>
            {runSettingsOpen ? (
              <>
                <SelectRow
                  label={gt`Project`}
                  borderTop
                  value={projectLabel}
                  actions={[
                    ...(offerScratch ? [{ id: "__scratch__", title: gt`No project` }] : []),
                    ...projects.map((project) => ({
                      id: project.id,
                      title: project.isScratch ? m(msg("No project")) : project.title,
                      state: project.id === draft.projectId ? ("on" as const) : undefined,
                    })),
                  ]}
                  onSelect={(id) => {
                    if (id === "__scratch__") {
                      void chooseScratch();
                      return;
                    }
                    const project = projects.find((item) => item.id === id);
                    if (!project) return;
                    setEnvironmentDraft((current) => {
                      const keepsExplicitModel = keepsExplicitModelIn(current, config, project.id);
                      return {
                        ...changeDraftProject(current, project.id),
                        modelSelection: keepsExplicitModel
                          ? current.modelSelection
                          : scheduledTaskDefaultModel(config, project),
                        modelSelectionIsExplicit: keepsExplicitModel,
                      };
                    });
                  }}
                />
                <PickerRow
                  label={gt`Model`}
                  borderTop
                  value={modelLabel}
                  onPress={() => navigation.navigate("SettingsScheduledTaskModel")}
                  disabled={saving || dictationPending || environmentUnavailable}
                />
                <SelectRow
                  label={m(msg("Approval mode"))}
                  borderTop
                  value={runtimeModeLabel}
                  actions={allowedBotRuntimeModes.map((choice) => ({
                    id: choice.mode,
                    title: m(choice.label),
                    state: choice.mode === draft.runtimeMode ? ("on" as const) : undefined,
                  }))}
                  onSelect={(id) =>
                    setDraft((current) => ({
                      ...current,
                      runtimeMode: id as UltraBot["runtimeMode"],
                    }))
                  }
                />
                {offersThreadModes || draft.threadMode !== "new_thread" ? (
                  <SelectRow
                    label={gt`Conversation`}
                    borderTop
                    value={m(THREAD_MODE_LABELS[draft.threadMode])}
                    actions={
                      offersThreadModes
                        ? (Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[]).map(
                            (mode) => ({
                              id: mode,
                              title: m(THREAD_MODE_LABELS[mode]),
                              state: draft.threadMode === mode ? "on" : undefined,
                            }),
                          )
                        : []
                    }
                    onSelect={(id) => {
                      if (id === "new_thread" || id === "continue" || id === "fresh_session") {
                        setDraft((current) => {
                          const currentAutoSettle =
                            current.autoSettle ?? current.threadMode === "new_thread";
                          const matchesDefault =
                            currentAutoSettle === (current.threadMode === "new_thread");
                          return {
                            ...current,
                            threadMode: id,
                            ...(matchesDefault ? { autoSettle: id === "new_thread" } : {}),
                          };
                        });
                      }
                    }}
                  />
                ) : null}
                <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
                  <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                    {gt`Auto-settle after run`}
                  </Text>
                  <ThemedSwitch
                    accessibilityLabel={gt`Auto-settle after run`}
                    value={draft.autoSettle ?? draft.threadMode === "new_thread"}
                    onValueChange={(autoSettle) =>
                      setDraft((current) => ({ ...current, autoSettle }))
                    }
                  />
                </View>
                <FormField
                  label={m(msg("Maximum run time (minutes)"))}
                  placeholder={m(msg("No limit"))}
                  keyboardType="number-pad"
                  value={draft.limit ?? ""}
                  disabled={saving}
                  borderTop
                  onChange={(limit) => setDraft((current) => ({ ...current, limit }))}
                />
                <SelectRow
                  label={m(msg("Scheduling permission"))}
                  borderTop
                  value={m(schedulingLabels[draft.scheduling ?? "disabled"])}
                  actions={Object.entries(schedulingLabels).map(([id, label]) => ({
                    id,
                    title: m(label),
                    state: id === (draft.scheduling ?? "disabled") ? ("on" as const) : undefined,
                  }))}
                  onSelect={(id) =>
                    setDraft((current) => ({
                      ...current,
                      scheduling: id as UltraBot["scheduling"],
                    }))
                  }
                />
                <Text className="px-4 pb-3 text-xs text-foreground-muted">
                  <T>
                    These permissions control what the Bot can schedule. You can always set its
                    triggers here.
                  </T>
                </Text>
                <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
                  <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                    {gt`Expose as MCP tool`}
                  </Text>
                  <ThemedSwitch
                    accessibilityLabel={gt`Expose as MCP tool`}
                    value={draft.mcpToolEnabled === true}
                    onValueChange={(mcpToolEnabled) =>
                      setDraft((current) => ({ ...current, mcpToolEnabled }))
                    }
                  />
                </View>
                <Text className="px-4 pb-3 text-xs text-foreground-muted">
                  <T>
                    Agents in your threads can start this Bot as a tool. Its answer comes back to
                    the thread that asked.
                  </T>
                </Text>
                {draft.mcpToolEnabled === true ? (
                  <>
                    <FormField
                      label={gt`Tool name`}
                      disabled={saving}
                      value={draft.mcpToolName ?? ""}
                      placeholder={normalizeBotMcpToolName(draft.title)}
                      borderTop
                      onChange={(mcpToolName) =>
                        setDraft((current) => ({ ...current, mcpToolName }))
                      }
                    />
                    <FormField
                      label={gt`Tool description`}
                      disabled={saving}
                      value={draft.mcpToolDescription ?? ""}
                      placeholder={gt`What the Bot does, for the agent choosing a tool`}
                      borderTop
                      onChange={(mcpToolDescription) =>
                        setDraft((current) => ({ ...current, mcpToolDescription }))
                      }
                    />
                    {draft.threadMode === "continue" ? (
                      <Text className="px-4 pb-3 text-xs text-foreground-muted">
                        <T>
                          This Bot keeps one conversation, so calls from several agents share it and
                          run one after another.
                        </T>
                      </Text>
                    ) : null}
                  </>
                ) : null}
              </>
            ) : null}
          </SettingsSection>
        </View>

        <Text className="px-1 text-sm text-foreground-muted">{recap}</Text>
        <View className="gap-3">
          <Button
            tone="primary"
            fullWidth
            loading={saving}
            disabled={
              !canOperate ||
              dictationPending ||
              environmentUnavailable ||
              botBlocked ||
              cloudBlocked ||
              invalidTriggersCount > 0
            }
            onPress={() => void save()}
            label={saving ? gt`Saving…` : gt`Save Bot`}
          />
          <Button
            tone="secondary"
            fullWidth
            disabled={saving}
            onPress={onCancel}
            label={gt`Cancel`}
          />
        </View>
      </View>
    );
  }

  return (
    <View className="gap-5">
      <View
        className="gap-5"
        pointerEvents={saving ? "none" : "auto"}
        accessibilityElementsHidden={saving}
        importantForAccessibility={saving ? "no-hide-descendants" : "auto"}
      >
        {taskMissing ? (
          <Text className="px-1 text-base text-danger-foreground">
            <T>This task no longer exists.</T>
          </Text>
        ) : null}

        {botBlocked ? (
          <Text className="px-1 text-base text-danger-foreground">{m(botHostWarning)}</Text>
        ) : null}
        {environmentUnavailable ? (
          <Text className="px-1 text-base text-danger-foreground">
            <T>This environment is disconnected. Reconnect before saving.</T>
          </Text>
        ) : null}
        <SettingsSection>
          <SelectRow
            label={gt`Runs on`}
            value={environmentLabel}
            valueIcon={
              <EnvironmentMachineSymbol
                kind={resolveEnvironmentMachineKind(config)}
                size={18}
                tintColorClassName="accent-foreground-muted"
              />
            }
            actions={
              draft.task || draft.bot || triggerBotId || saving || dictationPending
                ? []
                : availableTargets.map((target) => ({
                    id: target.environmentId,
                    title: target.label,
                    image:
                      ENVIRONMENT_MACHINE_SYMBOLS[
                        resolveEnvironmentMachineKind(target.serverConfig)
                      ],
                    state: target.environmentId === environmentId ? "on" : undefined,
                  }))
            }
            onSelect={(id) => {
              const target = availableTargets.find((entry) => entry.environmentId === id);
              if (target) onChangeEnvironment(target);
            }}
          />
        </SettingsSection>
        <SettingsSection
          key={draft.task?.id ?? "new-task"}
          title={gt({ context: "section heading for a scheduled task" })`Task`}
        >
          <FormField
            label={gt`Name`}
            disabled={saving}
            value={draft.title}
            placeholder={isBot ? gt`New Bot` : triggerBotId ? gt`Trigger` : gt`Check for issues`}
            onChange={(title) => setDraft((current) => ({ ...current, title }))}
          />
          {promptField}
        </SettingsSection>
        {isBot ? (
          <SettingsSection>
            <FormField
              label={m(msg("Maximum run time (minutes)"))}
              placeholder={m(msg("No limit"))}
              value={draft.limit ?? ""}
              disabled={saving}
              onChange={(limit) => setDraft((current) => ({ ...current, limit }))}
            />
            <SelectRow
              label={m(msg("Scheduling permission"))}
              value={m(schedulingLabels[draft.scheduling ?? "disabled"])}
              actions={Object.entries(schedulingLabels).map(([id, label]) => ({
                id,
                title: m(label),
              }))}
              onSelect={(id) =>
                setDraft((current) => ({
                  ...current,
                  scheduling: id as UltraBot["scheduling"],
                }))
              }
            />
            <SelectRow
              label={m(msg("Approval mode"))}
              value={m(
                RUNTIME_MODE_CHOICES.find((choice) => choice.mode === draft.runtimeMode)?.label ??
                  draft.runtimeMode,
              )}
              actions={RUNTIME_MODE_CHOICES.map((choice) => ({
                id: choice.mode,
                title: m(choice.label),
              }))}
              onSelect={(id) =>
                setDraft((current) => ({
                  ...current,
                  runtimeMode: id as UltraBot["runtimeMode"],
                }))
              }
            />
          </SettingsSection>
        ) : null}

        {!triggerBotId ? (
          <>
            <SettingsSection title={gt({ context: "section heading: project and model" })`Context`}>
              <SelectRow
                label={gt`Project`}
                value={
                  projects.some((p) => p.id === draft.projectId && p.isScratch)
                    ? gt`No project`
                    : (projects.find((project) => project.id === draft.projectId)?.title ??
                      (projects.length ? gt`Choose project` : gt`No projects available`))
                }
                actions={[
                  ...(offerScratch ? [{ id: "__scratch__", title: gt`No project` }] : []),
                  ...projects.map((project) => ({
                    id: project.id,
                    title: project.isScratch ? m(msg("No project")) : project.title,
                    state: project.id === draft.projectId ? ("on" as const) : undefined,
                  })),
                ]}
                onSelect={(id) => {
                  if (id === "__scratch__") {
                    void chooseScratch();
                    return;
                  }
                  const project = projects.find((item) => item.id === id);
                  if (!project) return;
                  setEnvironmentDraft((current) => {
                    const keepsExplicitModel = keepsExplicitModelIn(current, config, project.id);
                    return {
                      ...changeDraftProject(current, project.id),
                      modelSelection: keepsExplicitModel
                        ? current.modelSelection
                        : scheduledTaskDefaultModel(config, project),
                      modelSelectionIsExplicit: keepsExplicitModel,
                    };
                  });
                }}
              />
              <PickerRow
                label={gt`Model`}
                borderTop
                value={
                  modelOptions.find(
                    (option) =>
                      option.selection.instanceId === shownSelection?.instanceId &&
                      option.selection.model === shownSelection?.model,
                  )?.label ??
                  shownSelection?.model ??
                  (modelOptions.length ? gt`Choose model` : gt`No models available`)
                }
                onPress={() => navigation.navigate("SettingsScheduledTaskModel")}
                // The saved selection only seeds new threads; bound runs ignore it.
                disabled={
                  saving || dictationPending || environmentUnavailable || draft.threadId !== null
                }
              />
            </SettingsSection>

            {offersThreadModes || draft.threadMode !== "new_thread" ? (
              <SettingsSection
                title={gt`Destination`}
                footer={
                  isBot
                    ? gt`Standing instructions apply to every run.`
                    : draft.threadMode === "new_thread"
                      ? gt`Each run starts a new thread.`
                      : draft.threadMode === "continue"
                        ? draft.threadId === null
                          ? gt`Runs continue one conversation. The first run starts the thread. Deleting it also deletes this task.`
                          : gt`Runs continue one conversation. Deleting it also deletes this task.`
                        : draft.threadId === null
                          ? gt`Runs share one thread, each in a fresh session without earlier runs' context. The first run starts the thread. Deleting it also deletes this task.`
                          : gt`Runs share one thread, each in a fresh session without earlier runs' context. Deleting it also deletes this task.`
                }
              >
                {offersThreadModes ? (
                  <SelectRow
                    label={gt`Runs go to`}
                    value={m(THREAD_MODE_LABELS[draft.threadMode])}
                    actions={(Object.keys(THREAD_MODE_LABELS) as ScheduledTaskThreadMode[]).map(
                      (mode) => ({
                        id: mode,
                        title: m(THREAD_MODE_LABELS[mode]),
                        state: draft.threadMode === mode ? "on" : undefined,
                      }),
                    )}
                    onSelect={(id) => {
                      if (id === "new_thread")
                        setDraft((current) => ({
                          ...unbindDraftFromThread(current),
                          threadMode: id,
                        }));
                      else if (id === "continue" || id === "fresh_session")
                        setDraft((current) => ({ ...current, threadMode: id }));
                    }}
                  />
                ) : null}
                {!isBot && draft.threadMode !== "new_thread" ? (
                  <PickerRow
                    label={gt`Thread`}
                    borderTop={offersThreadModes}
                    value={destinationLabel}
                    onPress={() => navigation.navigate("SettingsScheduledTaskThread")}
                    // Without thread modes there is no way back to a new thread each run, so stay read-only.
                    disabled={
                      !offersThreadModes ||
                      !draft.projectId ||
                      saving ||
                      dictationPending ||
                      environmentUnavailable
                    }
                  />
                ) : null}
              </SettingsSection>
            ) : null}

            {!isBot &&
            !triggerBotId &&
            draft.threadMode === "continue" &&
            config?.environment.capabilities.scheduledTaskSendMode === true ? (
              <SettingsSection
                title={gt`Thread`}
                footer={m(SCHEDULED_TASK_SEND_MODE_COPY[draft.sendMode].description)}
              >
                <SelectRow
                  label={gt({ context: "how a scheduled task sends its prompt" })`Delivery`}
                  value={m(SCHEDULED_TASK_SEND_MODE_COPY[draft.sendMode].label)}
                  actions={
                    saving || dictationPending
                      ? []
                      : SCHEDULED_TASK_SEND_MODES.map((mode) => ({
                          id: mode,
                          title: m(SCHEDULED_TASK_SEND_MODE_COPY[mode].label),
                          state: mode === draft.sendMode ? "on" : undefined,
                        }))
                  }
                  onSelect={(id) => {
                    const mode = SCHEDULED_TASK_SEND_MODES.find((candidate) => candidate === id);
                    if (mode) setDraft((current) => ({ ...current, sendMode: mode }));
                  }}
                />
              </SettingsSection>
            ) : null}
          </>
        ) : null}

        {!isBot ? (
          <>
            {!triggerBotId ? (
              <SettingsSection title={gt`Workspace`}>
                <SelectRow
                  label={gt`Run in`}
                  value={
                    draft.workspace === "worktree"
                      ? gt`New worktree`
                      : draft.workspace === "root"
                        ? gt`Project checkout`
                        : gt`Specific checkout`
                  }
                  actions={[
                    {
                      id: "worktree",
                      title: gt`New worktree`,
                      state: draft.workspace === "worktree" ? "on" : undefined,
                    },
                    {
                      id: "root",
                      title: gt`Project checkout`,
                      state: draft.workspace === "root" ? "on" : undefined,
                    },
                    {
                      id: "existing_worktree",
                      title: gt`Specific checkout`,
                      state: draft.workspace === "existing_worktree" ? "on" : undefined,
                    },
                  ]}
                  onSelect={(id) => {
                    if (id === "worktree" || id === "root" || id === "existing_worktree")
                      setDraft((current) => ({ ...current, workspace: id }));
                  }}
                />
                {draft.workspace === "worktree" ? (
                  <PickerRow
                    label={gt`Base branch`}
                    value={resolveNewTaskBranchLabel(
                      {
                        branchName: automaticBaseRefLoading ? null : worktreeBaseRef,
                        startFromOrigin: draft.startFromOrigin,
                        workspaceMode: "worktree",
                      },
                      m,
                    )}
                    borderTop
                    disabled={
                      !draft.projectId || saving || dictationPending || environmentUnavailable
                    }
                    onPress={() => navigation.navigate("SettingsScheduledTaskBranch")}
                  />
                ) : null}
                {draft.workspace === "existing_worktree" ? (
                  <FormField
                    label={gt`Checkout path`}
                    disabled={saving}
                    value={draft.checkoutPath}
                    borderTop
                    onChange={(checkoutPath) =>
                      setEnvironmentDraft((current) => ({
                        ...current,
                        checkoutPath: resolvePastedPath(current.checkoutPath, checkoutPath),
                      }))
                    }
                  />
                ) : null}
              </SettingsSection>
            ) : null}

            <SettingsSection title={gt({ context: "noun, section heading" })`Schedule`}>
              <View className="px-4 py-3">
                <SegmentedControl
                  variant="card"
                  options={[
                    { value: "fixed_time", label: gt`At a time` },
                    // Older servers reject one-time schedules on save.
                    ...(offersOnce || draft.schedule.mode === "once"
                      ? [
                          {
                            value: "once" as const,
                            label: gt({ context: "one-time schedule option" })`Once`,
                          },
                        ]
                      : []),
                    { value: "interval", label: gt`Interval` },
                    ...(webhookDenial === undefined || draft.schedule.mode === "webhook"
                      ? [{ value: "webhook" as const, label: gt`On webhook` }]
                      : []),
                  ]}
                  selected={draft.schedule.mode}
                  onSelect={(mode) => {
                    setTimePickerOpen(false);
                    setRunAtPicker(null);
                    setDraft((current) => ({
                      ...current,
                      prompt:
                        !triggerBotId && mode === "webhook" && !current.prompt.trim()
                          ? DEFAULT_WEBHOOK_PROMPT
                          : current.prompt,
                      schedule: {
                        ...current.schedule,
                        mode,
                        runAt:
                          mode === "once" && !current.schedule.runAt
                            ? nextLocalHour(Date.now()).toISOString()
                            : current.schedule.runAt,
                      },
                    }));
                  }}
                />
              </View>
              {draft.schedule.mode === "fixed_time" ? (
                <>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      runAtZone
                        ? gt`Time, ${{ time: formatTime(draft.schedule.timeOfDay) }} ${{ zone: runAtZone }}`
                        : gt`Time, ${{ time: formatTime(draft.schedule.timeOfDay) }}`
                    }
                    onPress={() => setTimePickerOpen((open) => !open)}
                    className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
                  >
                    <Text textRole="body" className="text-foreground">
                      {gt({ context: "time of day" })`Time`}
                    </Text>
                    <Text
                      textRole="footnote"
                      className="min-w-0 flex-1 text-right text-foreground-muted"
                    >
                      {formatTime(draft.schedule.timeOfDay)}
                      {runAtZone ? ` ${runAtZone}` : ""}
                    </Text>
                    <SymbolView
                      name="chevron.right"
                      size={14}
                      tintColorClassName="accent-chevron"
                      type="monochrome"
                    />
                  </Pressable>
                  {timePickerOpen ? (
                    <DateTimePicker
                      value={timePickerValue(draft.schedule.timeOfDay)}
                      mode="time"
                      display={Platform.OS === "ios" ? "spinner" : "default"}
                      onDismiss={() => setTimePickerOpen(false)}
                      onValueChange={(_, selected) => {
                        if (Platform.OS === "android") setTimePickerOpen(false);
                        const timeOfDay = `${String(selected.getHours()).padStart(2, "0")}:${String(selected.getMinutes()).padStart(2, "0")}`;
                        setDraft((current) => ({
                          ...current,
                          schedule: { ...current.schedule, timeOfDay },
                        }));
                      }}
                    />
                  ) : null}
                  <SelectRow
                    label={gt({ context: "noun, which days a task repeats on" })`Repeat`}
                    value={repeatLabel(draft.schedule.weekdays, m, locale)}
                    borderTop
                    actions={[
                      {
                        id: "every_day",
                        title: gt`Every day`,
                        state: draft.schedule.weekdays.length === 7 ? "on" : undefined,
                      },
                      {
                        id: "weekdays",
                        title: gt`Weekdays`,
                        state: isWeekdays(draft.schedule.weekdays) ? "on" : undefined,
                      },
                      ...DAYS.map((day) => ({
                        id: String(day.index),
                        title: weekdayShortLabel(day.index, locale),
                        attributes: { keepsMenuPresented: true },
                        state: draft.schedule.weekdays.includes(day.index)
                          ? ("on" as const)
                          : undefined,
                      })),
                    ]}
                    onSelect={(id) => {
                      setDraft((current) => {
                        const weekdays =
                          id === "every_day"
                            ? DAYS.map((day) => day.index)
                            : id === "weekdays"
                              ? [1, 2, 3, 4, 5]
                              : (() => {
                                  const day = DAYS.find((item) => String(item.index) === id);
                                  if (!day) return current.schedule.weekdays;
                                  return current.schedule.weekdays.includes(day.index)
                                    ? current.schedule.weekdays.filter(
                                        (index) => index !== day.index,
                                      )
                                    : [...current.schedule.weekdays, day.index];
                                })();
                        return { ...current, schedule: { ...current.schedule, weekdays } };
                      });
                    }}
                  />
                </>
              ) : draft.schedule.mode === "webhook" &&
                webhookDenial !== undefined &&
                draft.enabled ? (
                <Text className="border-t border-border-subtle px-4 py-3 text-sm text-foreground-muted">
                  {gt`${{ reason: webhookDenial }} Switch the task to a timer, or turn it off, to save it.`}
                </Text>
              ) : draft.schedule.mode === "once" ? (
                (["date", "time"] as const).map((field) => {
                  const runAt = new Date(draft.schedule.runAt);
                  const label = field === "date" ? formatRunAtDate(runAt) : formatRunAtTime(runAt);
                  return (
                    <View key={field}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={
                          field === "date"
                            ? gt`Date, ${{ date: label }}`
                            : gt`Time, ${{ time: label }}`
                        }
                        onPress={() => setRunAtPicker((open) => (open === field ? null : field))}
                        className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
                      >
                        <Text textRole="body" className="text-foreground">
                          {field === "date" ? gt`Date` : gt({ context: "time of day" })`Time`}
                        </Text>
                        <Text
                          textRole="footnote"
                          className="min-w-0 flex-1 text-right text-foreground-muted"
                        >
                          {label}
                        </Text>
                        <SymbolView
                          name="chevron.right"
                          size={14}
                          tintColorClassName="accent-chevron"
                          type="monochrome"
                        />
                      </Pressable>
                      {runAtPicker === field ? (
                        <DateTimePicker
                          value={runAt}
                          mode={field}
                          display={Platform.OS === "ios" ? "spinner" : "default"}
                          onDismiss={() => setRunAtPicker(null)}
                          onValueChange={(_, selected) => {
                            // Android shows a dialog that closes on pick; iOS stays inline.
                            if (Platform.OS === "android") setRunAtPicker(null);
                            setDraft((current) => ({
                              ...current,
                              schedule: { ...current.schedule, runAt: selected.toISOString() },
                            }));
                          }}
                        />
                      ) : null}
                    </View>
                  );
                })
              ) : draft.schedule.mode === "webhook" ? (
                <>
                  <WebhookScheduleDetails
                    environmentId={environmentId}
                    // Use the live row for rotated URLs; hide the URL once a loaded list no longer contains the task.
                    task={
                      tasks.data
                        ? (tasks.data.tasks.find((task) => task.id === draft.task?.id) ?? null)
                        : draft.task
                    }
                    signatureConfigured={draft.schedule.signature !== null}
                    disabled={!canOperate || saving || environmentUnavailable}
                  />
                  <FormField
                    label={gt`Skip requests older than (minutes)`}
                    value={draft.schedule.maxDeliveryAgeMinutes}
                    placeholder={gt`Run every request`}
                    keyboardType="number-pad"
                    disabled={saving}
                    borderTop
                    onChange={(maxDeliveryAgeMinutes) =>
                      setDraft((current) => ({
                        ...current,
                        schedule: { ...current.schedule, maxDeliveryAgeMinutes },
                      }))
                    }
                  />
                  <WebhookFilterRows
                    filters={draft.schedule.filters}
                    disabled={saving}
                    onChange={(update) =>
                      setDraft((current) => ({
                        ...current,
                        schedule: {
                          ...current.schedule,
                          filters: update(current.schedule.filters),
                        },
                      }))
                    }
                  />
                  <FormField
                    label={gt`Duplicate request key`}
                    value={draft.schedule.replayKey}
                    placeholder="{{headers.delivery-id}}"
                    disabled={saving}
                    borderTop
                    onChange={(replayKey) =>
                      setDraft((current) => ({
                        ...current,
                        schedule: { ...current.schedule, replayKey },
                      }))
                    }
                  />
                  <Text className="px-4 pb-3 text-sm text-foreground-muted">
                    <T>Requests with the same key run only once within 7 days.</T>
                  </Text>
                  <FormField
                    label={gt`Coalesce key template`}
                    value={draft.schedule.coalesceKey}
                    placeholder="{{body.id}}"
                    disabled={saving}
                    borderTop
                    onChange={(coalesceKey) =>
                      setDraft((current) => ({
                        ...current,
                        schedule: { ...current.schedule, coalesceKey },
                      }))
                    }
                  />
                  <FormField
                    label={gt`Coalesce window (seconds, 10–3600)`}
                    value={draft.schedule.coalesceWindowSeconds}
                    placeholder="120"
                    keyboardType="number-pad"
                    disabled={saving}
                    borderTop
                    onChange={(coalesceWindowSeconds) =>
                      setDraft((current) => ({
                        ...current,
                        schedule: { ...current.schedule, coalesceWindowSeconds },
                      }))
                    }
                  />
                  <Text className="px-4 pb-3 text-sm text-foreground-muted">
                    <T>
                      Coalescing runs the latest payload when the window from the first delivery
                      closes. Empty keys run normally.
                    </T>
                  </Text>
                </>
              ) : (
                <>
                  <FormField
                    label={gt`Minutes between runs`}
                    value={draft.schedule.intervalMinutes}
                    keyboardType="decimal-pad"
                    disabled={saving}
                    borderTop
                    onChange={(intervalMinutes) =>
                      setDraft((current) => ({
                        ...current,
                        schedule: { ...current.schedule, intervalMinutes },
                      }))
                    }
                  />
                  {!(parseIntervalMinutes(draft.schedule.intervalMinutes) >= 1) ? (
                    <Text className="px-4 pb-3 text-sm text-danger-foreground">
                      <T>
                        Intervals must be at least 1 minute. Update this interval before saving.
                      </T>
                    </Text>
                  ) : draft.task?.schedule.type === "interval" &&
                    draft.task.schedule.everyMs < 60_000 ? (
                    <Text className="px-4 pb-3 text-sm text-foreground-muted">
                      <T>
                        This task previously ran more than once per minute. Saving requires an
                        interval of at least 1 minute.
                      </T>
                    </Text>
                  ) : null}
                </>
              )}
              {!triggerBotId && offersGateScripts && draft.schedule.mode !== "webhook" ? (
                <>
                  <FormField
                    label={gt`Gate script (optional)`}
                    value={draft.gateScript}
                    // oxlint-disable-next-line t3code/no-untranslated-copy -- example shell command
                    placeholder='test -n "$(git status --porcelain)"'
                    disabled={saving}
                    borderTop
                    onChange={(gateScript) => setDraft((current) => ({ ...current, gateScript }))}
                  />
                  <Text className="px-4 pb-3 text-sm text-foreground-muted">
                    <T>Runs before each scheduled run. The agent starts only if it exits 0.</T>
                  </Text>
                </>
              ) : null}
              <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
                <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                  {gt({ context: "switch label, whether the task runs" })`Enabled`}
                </Text>
                <ThemedSwitch
                  accessibilityLabel={gt`Task enabled`}
                  value={draft.enabled}
                  onValueChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
                />
              </View>
            </SettingsSection>
          </>
        ) : null}
        {!isBot && draft.schedule.mode === "fixed_time" ? (
          <Text className="px-2 text-sm text-foreground-muted">
            <T>Time uses the environment's time zone, which may differ from your phone's.</T>
          </Text>
        ) : null}
      </View>
      <Button
        tone="primary"
        fullWidth
        loading={saving}
        disabled={
          !canOperate ||
          dictationPending ||
          taskMissing ||
          environmentUnavailable ||
          botBlocked ||
          automaticBaseRefLoading ||
          // The server refuses an enabled webhook task under this policy.
          (draft.enabled && draft.schedule.mode === "webhook" && webhookDenial !== undefined)
        }
        onPress={() => void save()}
        label={
          saving
            ? gt`Saving…`
            : isBot
              ? gt`Save Bot`
              : triggerBotId
                ? gt`Save trigger`
                : draft.task
                  ? gt`Save changes`
                  : gt`Create task`
        }
      />
    </View>
  );
}

function WebhookScheduleDetails({
  environmentId,
  task,
  signatureConfigured,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly signatureConfigured: boolean;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const [rotating, setRotating] = useState(false);
  const rotate = useAtomCommand(serverEnvironment.rotateScheduledTaskWebhookToken, {
    label: "scheduled task rotate webhook token",
    reportFailure: false,
  });
  const preparedConnection = usePreparedConnection(environmentId);
  const httpBaseUrl =
    preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null;
  const webhook = task?.schedule.type === "webhook" ? task.webhook : undefined;
  const resolved = webhook ? webhookAddress(webhook, httpBaseUrl, m) : null;
  return (
    <View className="gap-2 border-t border-border-subtle px-4 py-3">
      <Text className="text-sm text-foreground-muted">
        {gt`The prompt can use ${{ body: "{{body.a.b}}" }}, ${{ headers: "{{headers.name}}" }}, ${{ query: "{{query.name}}" }}, ${{ wholeBody: "{{body}}" }} and ${{ request: "{{request}}" }}. The filled-in prompt is all the agent sees.`}
      </Text>
      {task === null || resolved === null ? (
        <Text className="text-sm text-foreground-muted">
          <T>Save the task to get its webhook URL.</T>
        </Text>
      ) : (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Copy webhook URL`}
            accessibilityHint={gt`Copies the URL to the clipboard`}
            disabled={!resolved.copyable}
            onPress={() => void tryCopyTextWithHaptic(resolved.address)}
            className="gap-1 active:opacity-70"
          >
            <Text textRole="body" className="text-foreground">
              {resolved.copyable ? gt`Webhook URL` : gt`Webhook path`}
            </Text>
            <Text className="text-sm text-foreground-muted" numberOfLines={2} selectable>
              {resolved.address}
            </Text>
          </Pressable>
          {resolved.note !== null ? (
            <Text className="text-sm text-foreground-muted">{resolved.note}</Text>
          ) : null}
          <Button
            label={rotating ? gt`Rotating…` : gt`Rotate URL`}
            tone="danger"
            disabled={disabled || rotating}
            onPress={() =>
              Dialog.alert(gt`Rotate URL?`, gt`The current URL stops working immediately.`, [
                { text: gt`Cancel`, style: "cancel" },
                {
                  text: gt({ context: "verb, replace the webhook URL" })`Rotate`,
                  style: "destructive",
                  onPress: () => {
                    setRotating(true);
                    void rotate({ environmentId, input: { id: task.id } }).then(async (result) => {
                      setRotating(false);
                      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                        Dialog.alert(
                          gt`Could not rotate URL`,
                          atomCommandFailureMessage(result, await getMessages()),
                        );
                      }
                    });
                  },
                },
              ])
            }
            loading={rotating}
          />
        </>
      )}
      {signatureConfigured ? (
        <Text className="text-sm text-foreground-muted">
          <T>Signature check configured on desktop/web.</T>
        </Text>
      ) : null}
    </View>
  );
}

function MobileBot({
  environmentId,
  bot,
  allowed,
  onEdit,
  onTrigger,
}: {
  environmentId: EnvironmentId;
  bot: UltraBot;
  allowed: boolean;
  onEdit: () => void;
  onTrigger: () => void;
}) {
  const m = useMessages();
  const [assignment, setAssignment] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [runs, setRuns] = useState<readonly BotRun[]>([]);
  const selectDetail = useSelectWorkspaceDetail();
  const command = useAtomCommand(serverEnvironment.botCommand, { label: "Bot" });
  const act = async (input: BotCommand) => {
    setBusy(true);
    const result = await command({ environmentId, input });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        Dialog.alert(m(msg("Bots")), atomCommandFailureMessage(result, m));
      return;
    }
    if (input.type === "history")
      setRuns(input.offset ? [...runs, ...result.value.runs] : result.value.runs);
    if (input.type === "run") {
      setAssignment("");
      await act({ type: "history", id: bot.id, offset: 0 });
    }
  };
  return (
    <View className="gap-2 p-3">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        className="min-h-[48px] flex-row items-center gap-3"
      >
        <View
          className="size-10 items-center justify-center rounded-xl"
          style={{ backgroundColor: botColor(bot.id) }}
        >
          <SymbolView name="robot" size={24} tintColor="#ffffff" />
        </View>
        <View className="min-w-0 flex-1 gap-1">
          <Text className="font-t3-medium text-base text-foreground" numberOfLines={2}>
            {bot.name}
          </Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            {[
              bot.enabled ? m(msg("Enabled")) : m(msg("Paused")),
              bot.modelSelection.model,
              ...(readBotCloudMode(bot) ? [m(botCloudModeLabels[readBotCloudMode(bot)!])] : []),
              ...(readBotSkills(bot).length > 0
                ? [
                    m(
                      msg`${plural(
                        { count: readBotSkills(bot).length },
                        {
                          one: part`${{ count: readBotSkills(bot).length }} skill`,
                          other: part`${{ count: readBotSkills(bot).length }} skills`,
                        },
                      )}`,
                    ),
                  ]
                : []),
            ].join(" · ")}
          </Text>
        </View>
        <SymbolView
          name={expanded ? "chevron.up" : "chevron.down"}
          size={15}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      </Pressable>
      <View className="flex-row flex-wrap gap-2">
        <BotActionButton
          label={m(msg("Edit"))}
          accessibilityLabel={m(msg`Edit ${{ name: bot.name }}`)}
          disabled={!allowed || busy}
          onPress={onEdit}
        />
        <BotActionButton
          label={m(msg("Add trigger"))}
          accessibilityLabel={m(msg`Add trigger for ${{ name: bot.name }}`)}
          disabled={!allowed || busy}
          onPress={onTrigger}
        />
      </View>
      {expanded ? (
        <>
          <FormField
            label={m(msg("Optional assignment and context"))}
            value={assignment}
            disabled={busy}
            onChange={setAssignment}
          />
          <BotActionButton
            label={m(msg("Run now"))}
            accessibilityLabel={`${m(msg("Run now"))}, ${bot.name}`}
            disabled={!allowed || busy}
            onPress={() => void act({ type: "run", id: bot.id, assignment })}
          />
          <BotActionButton
            label={bot.enabled ? m(msg("Pause")) : m(msg("Enable"))}
            accessibilityLabel={`${bot.enabled ? m(msg("Pause")) : m(msg("Enable"))}, ${bot.name}`}
            disabled={!allowed || busy}
            onPress={() => void act({ type: "setEnabled", id: bot.id, enabled: !bot.enabled })}
          />
          <BotActionButton
            label={confirm ? m(msg("Remove Bot and triggers")) : m(msg("Remove"))}
            accessibilityLabel={`${confirm ? m(msg("Remove Bot and triggers")) : m(msg("Remove"))}, ${bot.name}`}
            disabled={!allowed || busy}
            onPress={() => (confirm ? void act({ type: "delete", id: bot.id }) : setConfirm(true))}
          />
          {confirm ? (
            <BotActionButton
              label={m(msg("Cancel"))}
              accessibilityLabel={`${m(msg("Cancel"))}, ${bot.name}`}
              disabled={!allowed || busy}
              onPress={() => setConfirm(false)}
            />
          ) : null}
          <BotActionButton
            label={m(msg("Run history"))}
            accessibilityLabel={`${m(msg("Run history"))}, ${bot.name}`}
            disabled={!allowed || busy}
            onPress={() => void act({ type: "history", id: bot.id, offset: 0 })}
          />
          {runs.map((run) => (
            <View key={run.messageId}>
              <BotActionButton
                label={
                  new Date(run.requestedAt).toLocaleString() +
                  " · " +
                  (run.timedOut
                    ? m(msg("Timed out"))
                    : run.status
                      ? m(botRunLabels[run.status])
                      : m(msg("Unavailable"))) +
                  " · " +
                  (run.triggerName ?? m(msg("Manual"))) +
                  " · " +
                  run.assignment +
                  (run.mode === "fresh_session"
                    ? " · " + m(msg("Replies go to the current session."))
                    : "")
                }
                disabled={!allowed || busy}
                onPress={() => {
                  requestThreadMessageJump(
                    scopedThreadKey(environmentId, run.threadId),
                    run.messageId,
                  );
                  selectDetail({
                    name: "Thread",
                    params: {
                      environmentId: String(environmentId),
                      threadId: String(run.threadId),
                    },
                  });
                }}
              />
            </View>
          ))}
          {runs.length > 0 && runs.length % 50 === 0 ? (
            <BotActionButton
              label={m(msg("Load more"))}
              accessibilityLabel={`${m(msg("Load more"))}, ${bot.name}`}
              disabled={!allowed || busy}
              onPress={() => void act({ type: "history", id: bot.id, offset: runs.length })}
            />
          ) : null}
        </>
      ) : null}
    </View>
  );
}
type GT = ReturnType<typeof useGT>;

/**
 * Runs one guarded exact-host trigger step through the stored shared runner: an unanswered write
 * survives closing the screen and a restart, and sending the same change again resumes its
 * operation so the host replays its receipt. The revision is the trigger's new one, null once gone.
 */
async function sendExactHostTriggerStep(
  gt: GT,
  m: MessageResolver,
  input: {
    readonly environmentId: EnvironmentId;
    readonly step: BotMutationStep;
    readonly cloudAny: boolean;
    readonly canMutate: boolean;
    readonly mutationVersion: number | null;
    readonly send: ReturnType<typeof useBotMutationSend>;
  },
): Promise<
  | { readonly ok: true; readonly revision: number | null }
  | { readonly ok: false; readonly error: string }
> {
  const { step } = input;
  if (step.type !== "upsertTrigger" && step.type !== "deleteTrigger")
    return { ok: false, error: m(msg("Save was interrupted.")) };
  const run = await runExactHostTrigger({
    environmentId: input.environmentId,
    step,
    cloudAny: input.cloudAny,
    destination: {
      environmentId: input.environmentId,
      connected: true,
      canMutate: input.canMutate,
      mutationVersion: input.mutationVersion,
    },
    send: input.send,
    newId: randomUUID,
  });
  if (run.kind === "uncertain")
    return {
      ok: false,
      error: gt`No answer from this environment, so the change may have applied. It is kept under Unfinished Bot changes; retry it there, or save the same change again.`,
    };
  if (run.kind === "not_sent")
    return {
      ok: false,
      error:
        run.reason === "storage"
          ? gt`Could not save progress on this device. Nothing was sent.`
          : run.reason === "busy"
            ? gt`This change is already being saved. Try again in a moment.`
            : run.reason === "held"
              ? gt`This environment cannot take the change right now. Nothing was sent.`
              : m(msg("Save was interrupted.")),
    };
  const outcome = guardedTriggerOutcome(run.result);
  if (outcome.ok)
    return { ok: true, revision: step.type === "deleteTrigger" ? null : outcome.revision };
  // A trigger someone else already removed is the outcome a removal wanted.
  if (step.type === "deleteTrigger" && outcome.reason === "missing")
    return { ok: true, revision: null };
  if (outcome.reason === "refused") return { ok: false, error: outcome.message };
  return {
    ok: false,
    error:
      outcome.reason === "changed"
        ? gt`This trigger changed on another device since you opened it, or already exists. Nothing was written; reopen it to review.`
        : outcome.reason === "missing"
          ? gt`This trigger was removed on another device. Nothing was written.`
          : gt`This trigger no longer belongs to this Bot. Nothing was written.`,
  };
}

function EnvironmentTasks({
  mode,
  environment,
  now,
  projectIds,
  onCreate,
  onEdit,
}: {
  readonly mode: AutomationListMode;
  readonly environment: SettingsTarget;
  readonly now: number;
  readonly projectIds: readonly ProjectId[] | null;
  readonly onCreate: (action?: BotAction, existingTriggers?: readonly ScheduledTask[]) => void;
  readonly onEdit: (task: ScheduledTask) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const environmentId = environment.environmentId;
  const outdated = needsBotHostUpdate(environment.serverConfig?.environment);
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const { standalone, triggers } = groupBotTasks(tasks.data?.tasks ?? []);
  const visibleTasks = standalone.filter(
    (task) => !projectIds || projectIds.includes(task.projectId),
  );
  const visibleBots = (tasks.data?.bots ?? []).filter(
    (bot) => !projectIds || projectIds.includes(bot.projectId),
  );
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const setEnabled = useAtomCommand(serverEnvironment.setScheduledTaskEnabled, {
    label: "scheduled task enabled",
    reportFailure: false,
  });
  const runNow = useAtomCommand(serverEnvironment.runScheduledTaskNow, {
    label: "scheduled task run",
    reportFailure: false,
  });
  const remove = useAtomCommand(serverEnvironment.deleteScheduledTask, {
    label: "scheduled task delete",
    reportFailure: false,
  });
  const selectDetail = useSelectWorkspaceDetail();
  const failure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      void getMessages().then((resolveMessage) => {
        Dialog.alert(title, atomCommandFailureMessage(result, resolveMessage));
      });
    }
  };

  const canMutateBots = useAtomValue(serverEnvironment.mutateBot.permissionAtom(environmentId));
  const sendBotMutation = useBotMutationSend();

  const act = async (task: ScheduledTask, action: "run" | "toggle" | "delete") => {
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) return;
    if (task.botId !== undefined && action !== "run") {
      await actOnBotTrigger(task, task.botId, action);
      return;
    }
    const result =
      action === "run"
        ? await runNow({ environmentId, input: { id: task.id } })
        : action === "toggle"
          ? await setEnabled({ environmentId, input: { id: task.id, enabled: !task.enabled } })
          : await remove({ environmentId, input: { id: task.id } });
    failure(
      action === "run"
        ? gt`Could not run task`
        : action === "toggle"
          ? gt`Could not update task`
          : gt`Could not delete task`,
      result,
    );
  };

  /**
   * A Bot trigger's Pause/Resume or Delete expects the revision this list shows, so a change made
   * elsewhere conflicts instead of being overwritten. Only a host proven to predate revision-checked
   * writes takes the old commands.
   */
  const actOnBotTrigger = async (
    task: ScheduledTask,
    botId: string,
    action: "toggle" | "delete",
  ) => {
    const title = action === "toggle" ? gt`Could not update task` : gt`Could not delete task`;
    const path = botTriggerWritePath(tasks.data, canMutateBots);
    if (path === "waiting" || path === "denied") {
      Dialog.alert(title, botTriggerWriteBlockedText(path, m));
      return;
    }
    const write = path === "guarded" ? botTriggerRowWrite(task, botId, action) : null;
    if (write?.kind === "stale") {
      Dialog.alert(title, staleBotTriggerText(m));
      return;
    }
    if (write?.kind === "guarded") {
      const outcome = await sendExactHostTriggerStep(gt, m, {
        environmentId,
        step: write.step,
        cloudAny: tasks.data?.bots?.find((bot) => bot.id === botId)?.cloudMode === "any",
        canMutate: canMutateBots,
        mutationVersion: tasks.data?.botFeatures?.mutationVersion ?? null,
        send: sendBotMutation,
      });
      if (!outcome.ok) Dialog.alert(title, outcome.error);
      return;
    }
    // A legacy host, or a pause/resume this client cannot restate exactly: only the flag flips.
    const result =
      action === "toggle"
        ? await setEnabled({ environmentId, input: { id: task.id, enabled: !task.enabled } })
        : await remove({ environmentId, input: { id: task.id } });
    failure(title, result);
  };

  const renderTask = (
    task: ScheduledTask,
    index: number,
    owner?: { readonly name: string; readonly enabled: boolean },
  ) => {
    const title = owner ? `${task.title} · ${owner.name}` : task.title;
    const actionsLabel = gt`Actions for ${{ title }}`;
    const schedule = describeSchedule(task, tasks.data?.timeZone, m, locale);
    const ownerPaused = owner !== undefined && !owner.enabled;
    return (
      <View
        key={task.id}
        className={
          index === 0
            ? "flex-row items-start gap-1 px-4 py-3"
            : "flex-row items-start gap-1 border-t border-border-subtle px-4 py-3"
        }
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Edit ${{ title }}`}
          onPress={() => {
            onEdit(task);
          }}
          className="min-h-[44px] min-w-0 flex-1 justify-center gap-1 active:opacity-70 android:min-h-[48px]"
        >
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {task.botId ? m(msg("Trigger")) + " · " : ""}
            {task.title}
          </Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={2}>
            {!task.enabled
              ? gt`${{ schedule }} · Paused`
              : !ownerPaused && task.nextRunAt
                ? gt`${{ schedule }} · ${{ nextRun: formatNextScheduledTaskRun(task.nextRunAt, now, m) }}`
                : schedule}
          </Text>
          {task.blockedByPolicy ? (
            <Text className="text-sm text-foreground-muted" numberOfLines={2}>
              {task.blockedByPolicy}
            </Text>
          ) : null}
          {task.lastRunError ? (
            <Text className="text-sm text-danger-foreground" numberOfLines={2}>
              <T>
                Last run failed: <Var>{task.lastRunError}</Var>
              </T>
            </Text>
          ) : null}
        </Pressable>
        <Menu
          accessible
          accessibilityRole="button"
          accessibilityLabel={actionsLabel}
          className="min-h-[44px] min-w-[44px] shrink-0 items-center justify-center android:min-h-[48px] android:min-w-[48px]"
          actions={[
            { id: "edit", title: gt`Edit` },
            ...(task.threadId !== null && scheduledTaskThreadMode(task) !== "new_thread"
              ? [{ id: "thread", title: gt`Open thread` }]
              : []),
            {
              id: "toggle",
              title: task.enabled ? gt`Pause` : gt`Resume`,
              attributes: { disabled: !canOperate },
            },
            ...(task.schedule.type === "webhook"
              ? []
              : [{ id: "run", title: gt`Run now`, attributes: { disabled: !canOperate } }]),
            {
              id: "delete",
              title: gt`Delete`,
              attributes: { destructive: true, disabled: !canOperate },
            },
          ]}
          onPressAction={({ nativeEvent }) => {
            const action = nativeEvent.event;
            if (action === "edit") {
              onEdit(task);
            } else if (action === "thread" && task.threadId !== null) {
              selectDetail({
                name: "Thread",
                params: {
                  environmentId: String(environmentId),
                  threadId: String(task.threadId),
                },
              });
            } else if (action === "delete") {
              Dialog.alert(gt`Delete task?`, task.title, [
                { text: gt`Cancel`, style: "cancel" },
                {
                  text: gt`Delete`,
                  style: "destructive",
                  onPress: () => void act(task, "delete"),
                },
              ]);
            } else if (action === "toggle" || action === "run") {
              void act(task, action);
            }
          }}
        >
          <View
            accessible={false}
            importantForAccessibility="no-hide-descendants"
            className="min-h-[44px] min-w-[44px] shrink-0 items-center justify-center android:min-h-[48px] android:min-w-[48px]"
          >
            <SymbolView
              name="ellipsis"
              size={18}
              tintColorClassName="accent-icon"
              type="monochrome"
            />
          </View>
        </Menu>
      </View>
    );
  };
  return (
    <SettingsSection
      title={environment.label}
      titleIcon={
        <EnvironmentMachineSymbol
          kind={resolveEnvironmentMachineKind(environment.serverConfig)}
          size={16}
          tintColorClassName={
            Platform.OS === "android" ? "accent-primary" : "accent-foreground-muted"
          }
        />
      }
    >
      {mode === "bots" ? (
        <>
          <View className="gap-2 p-3">
            {outdated ? (
              <Text className="text-base text-danger-foreground">{m(botHostWarning)}</Text>
            ) : null}
            <BotActionButton
              label={gt`New Bot`}
              icon="plus"
              tone="primary"
              disabled={!canOperate || outdated}
              onPress={() => onCreate({ kind: "new" })}
            />
          </View>
          {tasks.error ? (
            <Text className="border-t border-border-subtle p-4 text-base text-danger-foreground">
              {tasks.error}
            </Text>
          ) : !tasks.data ? (
            <Text className="border-t border-border-subtle p-4 text-base text-foreground-muted">
              <T>Loading…</T>
            </Text>
          ) : visibleBots.length === 0 ? (
            outdated ? null : (
              <Text className="border-t border-border-subtle p-4 text-base text-foreground-muted">
                {gt`No Bots found`}
              </Text>
            )
          ) : (
            visibleBots.map((bot) => (
              <View key={bot.id} className="border-t border-border-subtle">
                <MobileBot
                  bot={bot}
                  environmentId={environmentId}
                  allowed={canOperate}
                  onEdit={() => onCreate({ kind: "edit", bot }, triggers.get(bot.id) ?? [])}
                  onTrigger={() => onCreate({ kind: "trigger", bot })}
                />
                <View className="pl-4">
                  {triggers.get(bot.id)?.map((task, index) => renderTask(task, index, bot))}
                </View>
              </View>
            ))
          )}
        </>
      ) : (
        <>
          <View className="p-3">
            <BotActionButton
              label={gt`New task`}
              icon="plus"
              tone="primary"
              disabled={!canOperate}
              onPress={() => onCreate()}
            />
          </View>
          {tasks.error ? (
            <Text className="border-t border-border-subtle p-4 text-base text-danger-foreground">
              {tasks.error}
            </Text>
          ) : !tasks.data ? (
            <Text className="border-t border-border-subtle p-4 text-base text-foreground-muted">
              <T>Loading tasks…</T>
            </Text>
          ) : visibleTasks.length === 0 ? (
            <Text className="border-t border-border-subtle p-4 text-base text-foreground-muted">
              {projectIds === null ? gt`No scheduled tasks yet.` : gt`No tasks in this project.`}
            </Text>
          ) : (
            <View className="border-t border-border-subtle">
              {visibleTasks.map((task, index) => renderTask(task, index))}
            </View>
          )}
        </>
      )}
    </SettingsSection>
  );
}
