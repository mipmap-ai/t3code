import { useAtomValue } from "@effect/atom-react";
import {
  BOT_EVENT_DELAY_UNIT_SECONDS,
  BOT_INTERVAL_PRESETS,
  BOT_INTERVAL_UNIT_MINUTES,
  botTriggerNeedsSecondPrecision,
  computeBotTriggerActivePreview,
  createEmptyBotTriggerDraft,
  formatBotIntervalSummary,
  hasAdvancedWebhookOptions,
  hasPreservedInterval,
  intervalMinutesFromDraft,
  resolveBotTriggerTitle,
  toLocalDateTimeInput,
  type BotEventDelayUnit,
  type BotIntervalUnit,
  type BotTriggerDraft,
  type BotTriggerMode,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { weekdayShortLabel } from "@t3tools/client-runtime/weekday-label";
import { minuteTick, secondTick } from "@t3tools/client-runtime/clock";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  nextLocalHour,
  scheduleTimeZoneLabel,
} from "@t3tools/client-runtime/scheduled-task-time-zone";
import {
  emptyWebhookFilterDraft,
  removeWebhookFilterDraft,
  WEBHOOK_FILTER_OPS,
  type WebhookFilterDraft,
} from "@t3tools/client-runtime/scheduled-task-webhook";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { webhookAddress } from "@t3tools/client-runtime/webhook-address";
import {
  AuthOrchestrationOperateScope,
  DEFAULT_EVENT_COOLDOWN_SECONDS,
  MAX_WEBHOOK_FILTERS,
  ULTRA_BOT_EVENT_TYPES,
  type EnvironmentId,
  type ScheduledTask,
  type UltraBotEventType,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, useRootContext, View } from "nitro-ui-renderer";

import { type MessageResolver, useLocale, useMessages } from "../../i18n/messages.ts";
import { useViewControllerSize } from "../../navigation/createSheetStackNavigator.tsx";
import { randomUUID } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, pickDate, showAlert } from "../../ui/uikit.ts";
import {
  botTriggerConflictMessage,
  botTriggerDraftSignature,
  botTriggerEditTarget,
  commitBotTriggerEdit,
  normalizeFriendlyBotTrigger,
  removeBotTriggerEdit,
  type BotTriggerEditConflict,
} from "./botFormHelpers.ts";
import { ActionRow, Note, SettingsPage, Switch } from "./controls.tsx";
import {
  readScheduledTaskEditorSession,
  scheduledTaskEditorSessionsAtom,
  updateScheduledTaskEditorDraft,
  type ScheduledTaskDraft,
  type ScheduledTaskEditorSession,
} from "./scheduledTaskDraft.ts";
import { DAYS, formatRunAtDate, formatRunAtTime, toggleWeekday } from "./scheduledTaskForm.ts";

function parseOnceDate(runAt: string, nowMs: number): Date {
  const parsed = runAt ? new Date(runAt) : new Date(nowMs);
  return Number.isNaN(parsed.getTime()) ? new Date(nowMs) : parsed;
}

function unitDisplayLabel(unit: BotIntervalUnit, singular: boolean, m: MessageResolver): string {
  if (unit === "minutes") return singular ? m(msg("minute")) : m(msg("minutes"));
  if (unit === "hours") return singular ? m(msg("hour")) : m(msg("hours"));
  return singular ? m(msg("day")) : m(msg("days"));
}

const EVENT_DELAY_UNITS = Object.keys(BOT_EVENT_DELAY_UNIT_SECONDS) as BotEventDelayUnit[];

function delayUnitDisplayLabel(
  unit: BotEventDelayUnit,
  singular: boolean,
  m: MessageResolver,
): string {
  if (unit === "seconds") return singular ? m(msg("second")) : m(msg("seconds"));
  if (unit === "minutes") return singular ? m(msg("minute")) : m(msg("minutes"));
  return singular ? m(msg("hour")) : m(msg("hours"));
}

function eventTypeDisplayLabel(eventType: UltraBotEventType, m: MessageResolver): string {
  if (eventType === "host.disk.low") return m(msg("Low disk space (host.disk.low)"));
  if (eventType === "git.remote_ref.updated") {
    return m(msg("Git remote ref updated (git.remote_ref.updated)"));
  }
  return eventType;
}

function presetDisplayLabel(amount: number, unit: BotIntervalUnit, m: MessageResolver): string {
  if (unit === "minutes") return m(msg`${{ count: amount }} min`);
  if (unit === "hours") return m(msg`${{ count: amount }} hr`);
  return m(msg`${{ count: amount }} day`);
}

function Hairline() {
  const theme = useTheme();
  return <View layout={{ height: 1, marginLeft: 18 }} style={{ background: theme.separator }} />;
}

function Caption(props: { readonly children: string; readonly tone?: "danger" }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={14}
      color={props.tone === "danger" ? theme.danger : theme.secondary}
      numberOfLines={0}
      layout={{ paddingLeft: 18, paddingRight: 18, paddingBottom: 12 }}
    >
      {props.children}
    </Text>
  );
}

function TriggerField(props: {
  readonly label: string;
  readonly defaultValue: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly multiline?: boolean;
}) {
  const theme = useTheme();
  return (
    <View layout={{ gap: 6, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Text fontSize={14} color={theme.secondary}>
        {props.label}
      </Text>
      <TextInput
        defaultValue={props.defaultValue}
        placeholder={props.placeholder ?? ""}
        multiline={props.multiline === true}
        onTextChanged={(change) => props.onChange(change.text)}
        onBeforeTextChange={(edit) => (props.disabled === true ? edit.text : edit.proposedText)}
        layout={props.multiline === true ? { minHeight: 88 } : { minHeight: 32 }}
      />
    </View>
  );
}

function TriggerValueRow(props: {
  readonly label: string;
  readonly value: string;
  readonly chevron: "down" | "right";
  readonly onPress?: () => void;
  readonly menu?: ReactNode;
  readonly disabled?: boolean;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 52,
        paddingLeft: 18,
        paddingRight: 18,
      }}
      style={{ opacity: disabled ? 0.5 : 1 }}
    >
      <Text fontSize={17} color={theme.foreground}>
        {props.label}
      </Text>
      <Text
        fontSize={15}
        color={theme.secondary}
        numberOfLines={1}
        iosRenderer="label"
        textAlign="end"
        layout={{ flex: 1 }}
      >
        {props.value}
      </Text>
      <Icon
        name={props.chevron === "down" ? "chevron.down" : "chevron.right"}
        size={14}
        color={theme.tertiary}
      />
      {disabled ? null : props.menu}
    </View>
  );
  return props.onPress === undefined || disabled ? (
    content
  ) : (
    <Pressable onPress={props.onPress}>{content}</Pressable>
  );
}

function TriggerWebhookFilterRows(props: {
  readonly filters: ReadonlyArray<WebhookFilterDraft>;
  readonly disabled: boolean;
  readonly onChange: (
    update: (filters: ReadonlyArray<WebhookFilterDraft>) => ReadonlyArray<WebhookFilterDraft>,
  ) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const update = (id: WebhookFilterDraft["id"], patch: Partial<WebhookFilterDraft>) =>
    props.onChange((filters) =>
      filters.map((filter) => (filter.id === id ? { ...filter, ...patch } : filter)),
    );
  return (
    <View>
      {props.filters.map((filter, index) => (
        <View key={filter.id}>
          <Hairline />
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 12,
            }}
          >
            <Text fontSize={14} color={theme.secondary} layout={{ flex: 1 }}>
              {m(msg`Filter ${{ number: index + 1 }}`)}
            </Text>
            <Pressable
              onPress={() => {
                if (!props.disabled)
                  props.onChange((filters) => removeWebhookFilterDraft(filters, filter.id));
              }}
            >
              <Icon name="trash" size={16} color={theme.danger} />
            </Pressable>
          </View>
          <TriggerField
            label={m(msg({ context: "webhook payload field path" })`Path`)}
            placeholder="body.action"
            defaultValue={filter.path}
            disabled={props.disabled}
            onChange={(path) => update(filter.id, { path })}
          />
          <TriggerValueRow
            label={m(msg({ context: "noun, the comparison a webhook filter applies" })`Test`)}
            value={m(WEBHOOK_FILTER_OPS.find((option) => option.op === filter.op)?.label ?? "")}
            chevron="down"
            disabled={props.disabled}
            menu={
              <MenuOverlay
                items={WEBHOOK_FILTER_OPS.map((option) => ({
                  id: option.op,
                  title: m(option.label),
                  group: "op",
                  on: option.op === filter.op,
                }))}
                onSelect={(id) => {
                  const known = WEBHOOK_FILTER_OPS.find((option) => option.op === id);
                  if (known) update(filter.id, { op: known.op });
                }}
              />
            }
          />
          {filter.op === "exists" ? null : (
            <TriggerField
              label={filter.op === "in" ? m(msg("Values, comma-separated")) : m(msg("Value"))}
              // oxlint-disable-next-line t3code/no-untranslated-copy -- webhook action values
              placeholder={filter.op === "in" ? "opened, reopened" : "opened"}
              defaultValue={filter.value}
              disabled={props.disabled}
              onChange={(value) => update(filter.id, { value })}
            />
          )}
        </View>
      ))}
      {props.filters.length < MAX_WEBHOOK_FILTERS ? (
        <View>
          <Hairline />
          <ActionRow
            icon="plus"
            title={m(msg("Add filter"))}
            disabled={props.disabled}
            onPress={() =>
              props.onChange((filters) =>
                filters.length < MAX_WEBHOOK_FILTERS
                  ? [...filters, emptyWebhookFilterDraft()]
                  : filters,
              )
            }
          />
        </View>
      ) : null}
      {props.filters.length > 0 ? (
        <Caption>
          {m(
            msg(
              "Runs only when every filter matches. Other requests are logged as filtered. Separate “is one of” values with commas; a value can't contain a comma.",
            ),
          )}
        </Caption>
      ) : null}
    </View>
  );
}

const NOOP_SUBSCRIBE = () => () => {};

export function BotTriggerForm(props: {
  readonly botName: string;
  readonly environmentLabel: string;
  readonly botEnabled: boolean;
  readonly isCloudBot?: boolean;
  readonly isNew: boolean;
  readonly initialDraft: BotTriggerDraft;
  readonly liveTask: ScheduledTask | null;
  readonly timeZone: string | undefined;
  readonly offersOnce: boolean;
  readonly webhookDenial: string | undefined;
  readonly disabled: boolean;
  readonly saving?: boolean;
  readonly submitLabel?: string;
  readonly nowMs?: number;
  readonly renderWebhookDetails?: (params: {
    readonly task: ScheduledTask | null;
    readonly signatureConfigured: boolean;
    readonly disabled: boolean;
  }) => ReactNode;
  readonly onChangeDraft?: (draft: BotTriggerDraft) => void;
  readonly onApply: (draft: BotTriggerDraft) => void;
  readonly onCancel: () => void;
  readonly onRemove?: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const { width: paneWidth } = useViewControllerSize(useRootContext());
  const minTapHeight = Platform.OS === "android" ? 48 : 44;
  const [working, setWorkingState] = useState<BotTriggerDraft>(props.initialDraft);
  const setWorking = (updater: (current: BotTriggerDraft) => BotTriggerDraft) => {
    setWorkingState((current) => {
      const next = updater(current);
      props.onChangeDraft?.(next);
      return next;
    });
  };
  const [intervalRevision, setIntervalRevision] = useState(0);
  const [assignmentOpen, setAssignmentOpen] = useState(
    () => props.initialDraft.assignment.trim().length > 0,
  );
  const [advancedWebhookOpen, setAdvancedWebhookOpen] = useState(() =>
    hasAdvancedWebhookOptions(props.initialDraft),
  );

  const needsSecondPrecision = botTriggerNeedsSecondPrecision(working, props.liveTask?.nextRunAt);
  const liveMinute = useSyncExternalStore(
    props.nowMs === undefined && !needsSecondPrecision ? minuteTick.subscribe : NOOP_SUBSCRIBE,
    minuteTick.getSnapshot,
    minuteTick.getSnapshot,
  );
  const liveSecondMs = useSyncExternalStore(
    props.nowMs === undefined && needsSecondPrecision ? secondTick.subscribe : NOOP_SUBSCRIBE,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const liveNowMs =
    props.nowMs ?? (needsSecondPrecision ? liveSecondMs : Date.parse(`${liveMinute}:00.000Z`));

  const runAtZone = scheduleTimeZoneLabel(props.timeZone);
  const preview = computeBotTriggerActivePreview(working, {
    nowMs: liveNowMs,
    botEnabled: props.botEnabled,
    timeZone: props.timeZone,
    count: 3,
    locale,
    offersOnce: props.offersOnce,
    webhookDenial: props.webhookDenial,
    persistedNextRunAt: props.liveTask?.nextRunAt,
    resolve: m,
  });
  const { forecast } = preview;

  const preservedCustomInterval = hasPreservedInterval(working) ? working.preservedEveryMs! : null;
  const activeTotalMinutes = intervalMinutesFromDraft(working);
  const numericAmount = Number(working.intervalAmount.trim());
  const singularUnit = Number.isInteger(numericAmount) && numericAmount === 1;
  const singularDelay = Number((working.eventDelayAmount ?? "").trim()) === 1;

  const modeOptions: ReadonlyArray<{ readonly value: BotTriggerMode; readonly label: string }> = [
    { value: "interval", label: m(msg("Interval")) },
    { value: "fixed", label: m(msg("At a time")) },
    ...(props.offersOnce || working.mode === "once"
      ? [{ value: "once" as const, label: m(msg({ context: "one-time schedule option" })`Once`) }]
      : []),
    ...(props.webhookDenial === undefined || working.mode === "webhook"
      ? [{ value: "webhook" as const, label: m(msg("Webhook")) }]
      : []),
    { value: "event", label: m(msg({ context: "Bot trigger type" })`Event`) },
  ];

  const stepInterval = (delta: number) => {
    const base = Number.parseInt(working.intervalAmount.trim(), 10);
    const next = Math.max(1, (Number.isFinite(base) ? base : 0) + delta);
    setWorking((current) => ({
      ...current,
      intervalAmount: String(next),
      preservedEveryMs: null,
    }));
    setIntervalRevision((rev) => rev + 1);
  };

  const runAtDate = parseOnceDate(working.runAt, liveNowMs);

  const confirmRemove = () => {
    if (!props.onRemove) return;
    const onRemove = props.onRemove;
    void showAlert(m(msg("Remove trigger?")), working.name.trim() || forecast.summary, [
      { title: m(msg("Cancel")), style: "cancel" },
      { title: m(msg("Remove trigger")), style: "destructive" },
    ]).then((choice) => {
      if (choice === 1) onRemove();
    });
  };

  return (
    <>
      <Note>
        {m(
          msg`${{ bot: props.botName.trim() || m(msg("New Bot")) }} · ${{ host: props.environmentLabel }}`,
        )}
      </Note>

      <GroupedSection>
        <TriggerField
          label={m(msg("Trigger name (optional)"))}
          defaultValue={working.name}
          placeholder={forecast.summary}
          disabled={props.disabled}
          onChange={(name) => setWorking((current) => ({ ...current, name }))}
        />
      </GroupedSection>

      <GroupedSection
        title={m(msg({ context: "noun, section heading" })`Schedule`)}
        {...(working.mode === "fixed"
          ? {
              footer: m(
                msg("Time uses the environment's time zone, which may differ from your phone's."),
              ),
            }
          : {})}
      >
        <View
          key="mode"
          layout={{ paddingLeft: 14, paddingRight: 14, paddingTop: 12, paddingBottom: 12 }}
        >
          {(() => {
            // Reserve the card insets as well as each button's padding and gap.
            const useTwoColumnModes =
              modeOptions.length > 2 && paneWidth < 64 + modeOptions.length * 88;
            const handleSelectMode = (mode: BotTriggerMode) => {
              if (props.disabled) return;
              const suggested = mode === "once" && !working.runAt ? nextLocalHour(liveNowMs) : null;
              setWorking((current) => ({
                ...current,
                mode,
                ...(mode !== "interval" ? { preservedEveryMs: null } : {}),
                ...(suggested === null
                  ? {}
                  : {
                      runAt: toLocalDateTimeInput(suggested),
                      savedRunAt: suggested.toISOString(),
                    }),
              }));
            };
            const renderModeButton = (option: (typeof modeOptions)[number]) => {
              const selected = working.mode === option.value;
              return (
                <Pressable
                  key={option.value}
                  onPress={() => handleSelectMode(option.value)}
                  layout={{
                    flex: 1,
                    minHeight: minTapHeight,
                    alignItems: "center",
                    justifyContent: "center",
                    paddingLeft: 8,
                    paddingRight: 8,
                    paddingTop: 6,
                    paddingBottom: 6,
                  }}
                  style={{
                    background: selected ? theme.primary : undefined,
                    cornerRadius: useTwoColumnModes ? 12 : 22,
                  }}
                >
                  <Text
                    fontSize={14}
                    fontWeight={selected ? "medium" : "regular"}
                    color={selected ? theme.primaryForeground : theme.secondary}
                    numberOfLines={1}
                  >
                    {option.label}
                  </Text>
                </Pressable>
              );
            };
            if (useTwoColumnModes) {
              const rows: Array<ReadonlyArray<(typeof modeOptions)[number]>> = [];
              for (let idx = 0; idx < modeOptions.length; idx += 2) {
                rows.push(modeOptions.slice(idx, idx + 2));
              }
              return (
                <View
                  layout={{
                    gap: 4,
                    paddingLeft: 4,
                    paddingRight: 4,
                    paddingTop: 4,
                    paddingBottom: 4,
                  }}
                  style={{ background: theme.screen, cornerRadius: 16 }}
                >
                  {rows.map((row) => (
                    <View
                      key={row.map((option) => option.value).join("-")}
                      layout={{ flexDirection: "row", gap: 4 }}
                    >
                      {row.map(renderModeButton)}
                    </View>
                  ))}
                </View>
              );
            }
            return (
              <View
                layout={{
                  flexDirection: "row",
                  gap: 4,
                  paddingLeft: 4,
                  paddingRight: 4,
                  paddingTop: 4,
                  paddingBottom: 4,
                }}
                style={{ background: theme.screen, cornerRadius: 26 }}
              >
                {modeOptions.map(renderModeButton)}
              </View>
            );
          })()}
        </View>

        {working.mode === "interval" ? (
          <View
            key="interval-body"
            layout={{
              gap: 12,
              paddingLeft: 18,
              paddingRight: 18,
              paddingTop: 12,
              paddingBottom: 14,
            }}
          >
            <Text fontSize={14} color={theme.secondary}>
              {m(msg("Run every"))}
            </Text>
            <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Pressable
                  onPress={() => {
                    if (!props.disabled) stepInterval(-1);
                  }}
                  layout={{
                    width: minTapHeight,
                    height: minTapHeight,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  style={{ background: theme.screen, cornerRadius: 12 }}
                >
                  <Icon name="minus" size={16} color={theme.foreground} />
                </Pressable>
                <View
                  layout={{
                    width: 72,
                    minHeight: minTapHeight,
                    justifyContent: "center",
                    paddingLeft: 8,
                    paddingRight: 8,
                  }}
                  style={{ background: theme.screen, cornerRadius: 12 }}
                >
                  <TextInput
                    key={`interval-amount:${intervalRevision}`}
                    defaultValue={working.intervalAmount}
                    placeholder={preservedCustomInterval !== null ? m(msg("Unchanged")) : "30"}
                    onTextChanged={(change) =>
                      setWorking((current) => ({
                        ...current,
                        intervalAmount: change.text,
                        preservedEveryMs: null,
                      }))
                    }
                    onBeforeTextChange={(edit) => (props.disabled ? edit.text : edit.proposedText)}
                    layout={{ minHeight: 32 }}
                  />
                </View>
                <Pressable
                  onPress={() => {
                    if (!props.disabled) stepInterval(1);
                  }}
                  layout={{
                    width: minTapHeight,
                    height: minTapHeight,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  style={{ background: theme.screen, cornerRadius: 12 }}
                >
                  <Icon name="plus" size={16} color={theme.foreground} />
                </Pressable>
              </View>
              <View layout={{ flexGrow: 1, flexShrink: 0, minWidth: 128 }}>
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    height: minTapHeight,
                    paddingLeft: 12,
                    paddingRight: 12,
                  }}
                  style={{ background: theme.screen, cornerRadius: 12 }}
                >
                  <Text
                    fontSize={16}
                    color={theme.foreground}
                    numberOfLines={1}
                    layout={{ flexShrink: 1 }}
                  >
                    {unitDisplayLabel(working.intervalUnit, singularUnit, m)}
                  </Text>
                  <Icon name="chevron.down" size={14} color={theme.tertiary} />
                  {props.disabled ? null : (
                    <MenuOverlay
                      items={(Object.keys(BOT_INTERVAL_UNIT_MINUTES) as BotIntervalUnit[]).map(
                        (unit) => ({
                          id: unit,
                          title: unitDisplayLabel(unit, singularUnit, m),
                          group: "unit",
                          on: working.intervalUnit === unit,
                        }),
                      )}
                      onSelect={(id) => {
                        const unit = id as BotIntervalUnit;
                        if (unit in BOT_INTERVAL_UNIT_MINUTES) {
                          setWorking((current) => ({
                            ...current,
                            intervalUnit: unit,
                            preservedEveryMs: null,
                          }));
                        }
                      }}
                    />
                  )}
                </View>
              </View>
            </View>
            <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {BOT_INTERVAL_PRESETS.map((preset) => {
                const presetMinutes = preset.amount * BOT_INTERVAL_UNIT_MINUTES[preset.unit];
                const selected = activeTotalMinutes === presetMinutes;
                return (
                  <Pressable
                    key={`${preset.amount}-${preset.unit}`}
                    onPress={() => {
                      if (props.disabled) return;
                      setWorking((current) => ({
                        ...current,
                        intervalAmount: String(preset.amount),
                        intervalUnit: preset.unit,
                        preservedEveryMs: null,
                      }));
                      setIntervalRevision((rev) => rev + 1);
                    }}
                    layout={{
                      minHeight: minTapHeight,
                      justifyContent: "center",
                      alignItems: "center",
                      paddingLeft: 14,
                      paddingRight: 14,
                      paddingTop: 8,
                      paddingBottom: 8,
                    }}
                    style={{
                      background: selected ? theme.primary : theme.screen,
                      cornerRadius: 22,
                    }}
                  >
                    <Text
                      fontSize={14}
                      fontWeight={selected ? "medium" : "regular"}
                      color={selected ? theme.primaryForeground : theme.secondary}
                      numberOfLines={1}
                    >
                      {presetDisplayLabel(preset.amount, preset.unit, m)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
            {working.legacySubMinuteInterval ? (
              <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
                {m(
                  msg(
                    "This task previously ran more than once per minute. Saving requires an interval of at least 1 minute.",
                  ),
                )}
              </Text>
            ) : null}
            {preservedCustomInterval !== null ? (
              <Text fontSize={13} color={theme.secondary} numberOfLines={0}>
                {m(
                  msg`Keeping existing interval (${{ interval: formatBotIntervalSummary(preservedCustomInterval, m) }}). Enter a new interval below to change it.`,
                )}
              </Text>
            ) : null}
          </View>
        ) : working.mode === "fixed" ? (
          <View key="fixed-body">
            <TriggerField
              label={
                runAtZone
                  ? m(msg`Time · ${{ zone: runAtZone }}`)
                  : m(msg({ context: "time of day" })`Time`)
              }
              placeholder="10:00"
              defaultValue={working.timeOfDay}
              disabled={props.disabled}
              onChange={(timeOfDay) =>
                setWorking((current) => ({ ...current, timeOfDay: timeOfDay.trim() }))
              }
            />
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingLeft: 18,
                paddingRight: 18,
                paddingTop: 4,
                paddingBottom: 6,
              }}
            >
              <Text fontSize={14} color={theme.secondary}>
                {m(msg("Repeat on"))}
              </Text>
              <View layout={{ flexDirection: "row", gap: 14 }}>
                <Pressable
                  onPress={() => {
                    if (!props.disabled) {
                      setWorking((current) => ({ ...current, weekdays: [1, 2, 3, 4, 5] }));
                    }
                  }}
                >
                  <Text fontSize={14} color={theme.primary}>
                    {m(msg("Weekdays"))}
                  </Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    if (!props.disabled) {
                      setWorking((current) => ({ ...current, weekdays: [0, 1, 2, 3, 4, 5, 6] }));
                    }
                  }}
                >
                  <Text fontSize={14} color={theme.primary}>
                    {m(msg("Every day"))}
                  </Text>
                </Pressable>
              </View>
            </View>
            <View
              layout={{
                flexDirection: "row",
                justifyContent: "space-between",
                paddingLeft: 14,
                paddingRight: 14,
                paddingTop: 6,
                paddingBottom: 12,
              }}
            >
              {DAYS.map((day) => {
                const on = working.weekdays.includes(day);
                return (
                  <Pressable
                    key={day}
                    onPress={() => {
                      if (props.disabled) return;
                      setWorking((current) => ({
                        ...current,
                        weekdays: toggleWeekday(current.weekdays, day),
                      }));
                    }}
                    layout={{
                      width: 40,
                      height: 32,
                      justifyContent: "center",
                      alignItems: "center",
                    }}
                    style={{ background: on ? theme.primary : theme.screen, cornerRadius: 16 }}
                  >
                    <Text fontSize={13} color={on ? theme.primaryForeground : theme.secondary}>
                      {weekdayShortLabel(day, locale)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : working.mode === "once" ? (
          <TriggerValueRow
            key="once-body"
            label={m(msg("Date"))}
            value={`${formatRunAtDate(runAtDate)}, ${formatRunAtTime(runAtDate)}`}
            chevron="right"
            disabled={props.disabled}
            onPress={() => {
              const now = new Date();
              void pickDate({
                title: m(msg("Date")),
                confirmText: m(msg("Done")),
                initial: runAtDate < now ? now : runAtDate,
                minimum: now,
              }).then((picked) => {
                if (picked !== undefined) {
                  const parsed = new Date(picked);
                  if (!Number.isNaN(parsed.getTime())) {
                    setWorking((current) => ({
                      ...current,
                      runAt: toLocalDateTimeInput(parsed),
                    }));
                  }
                }
              });
            }}
          />
        ) : working.mode === "event" ? (
          <View key="event-body">
            <TriggerValueRow
              label={m(msg("Ultra event"))}
              value={eventTypeDisplayLabel(working.eventName ?? "host.disk.low", m)}
              chevron="down"
              disabled={props.disabled}
              menu={
                <MenuOverlay
                  accessibilityTitle={`${m(msg("Ultra event"))}, ${eventTypeDisplayLabel(working.eventName ?? "host.disk.low", m)}`}
                  items={ULTRA_BOT_EVENT_TYPES.map((eventType) => ({
                    id: eventType,
                    title: eventTypeDisplayLabel(eventType, m),
                    group: "event",
                    on: (working.eventName ?? "host.disk.low") === eventType,
                  }))}
                  onSelect={(id) => {
                    const eventName = ULTRA_BOT_EVENT_TYPES.find((eventType) => eventType === id);
                    if (eventName) setWorking((current) => ({ ...current, eventName }));
                  }}
                />
              }
            />
            {working.eventName === "git.remote_ref.updated" ? (
              <>
                <Hairline />
                <TriggerField
                  key="event-ref"
                  label={m(msg("Git ref"))}
                  placeholder="refs/heads/ultra"
                  defaultValue={working.eventRef ?? ""}
                  disabled={props.disabled}
                  onChange={(eventRef) => setWorking((current) => ({ ...current, eventRef }))}
                />
              </>
            ) : null}
            <Hairline />
            <View
              layout={{
                gap: 6,
                paddingLeft: 18,
                paddingRight: 18,
                paddingTop: 12,
                paddingBottom: 12,
              }}
            >
              <Text fontSize={14} color={theme.secondary}>
                {m(msg("Delay after event"))}
              </Text>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <View
                  layout={{
                    width: 96,
                    minHeight: minTapHeight,
                    justifyContent: "center",
                    paddingLeft: 8,
                    paddingRight: 8,
                  }}
                  style={{ background: theme.screen, cornerRadius: 12 }}
                >
                  <TextInput
                    defaultValue={working.eventDelayAmount ?? ""}
                    placeholder="0"
                    onTextChanged={(change) =>
                      setWorking((current) => ({ ...current, eventDelayAmount: change.text }))
                    }
                    onBeforeTextChange={(edit) => (props.disabled ? edit.text : edit.proposedText)}
                    layout={{ minHeight: 32 }}
                  />
                </View>
                <View
                  layout={{
                    flex: 1,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    height: minTapHeight,
                    paddingLeft: 12,
                    paddingRight: 12,
                  }}
                  style={{ background: theme.screen, cornerRadius: 12 }}
                >
                  <Text
                    fontSize={16}
                    color={theme.foreground}
                    numberOfLines={1}
                    layout={{ flexShrink: 1 }}
                  >
                    {delayUnitDisplayLabel(working.eventDelayUnit ?? "minutes", singularDelay, m)}
                  </Text>
                  <Icon name="chevron.down" size={14} color={theme.tertiary} />
                  {props.disabled ? null : (
                    <MenuOverlay
                      accessibilityTitle={`${m(msg("Delay after event"))}, ${delayUnitDisplayLabel(working.eventDelayUnit ?? "minutes", singularDelay, m)}`}
                      items={EVENT_DELAY_UNITS.map((unit) => ({
                        id: unit,
                        title: delayUnitDisplayLabel(unit, singularDelay, m),
                        group: "delay-unit",
                        on: (working.eventDelayUnit ?? "minutes") === unit,
                      }))}
                      onSelect={(id) => {
                        const eventDelayUnit = EVENT_DELAY_UNITS.find((unit) => unit === id);
                        if (eventDelayUnit) {
                          setWorking((current) => ({ ...current, eventDelayUnit }));
                        }
                      }}
                    />
                  )}
                </View>
              </View>
            </View>
            <Caption>
              {m(
                msg(
                  "Wait this long after the event fires before running the Bot. Leave blank or 0 for no offset.",
                ),
              )}
            </Caption>
            <Hairline />
            <TriggerField
              key="event-cooldown"
              label={m(msg("Cooldown (seconds)"))}
              placeholder={String(DEFAULT_EVENT_COOLDOWN_SECONDS)}
              defaultValue={working.eventCooldownSeconds ?? String(DEFAULT_EVENT_COOLDOWN_SECONDS)}
              disabled={props.disabled}
              onChange={(eventCooldownSeconds) =>
                setWorking((current) => ({ ...current, eventCooldownSeconds }))
              }
            />
            <Caption>
              {m(
                msg(
                  "Fires once per episode with single-flight protection and this minimum cooldown between runs.",
                ),
              )}
            </Caption>
          </View>
        ) : props.webhookDenial !== undefined && working.enabled ? (
          <Caption key="webhook-denied" tone="danger">
            {m(
              msg`${{ reason: props.webhookDenial }} Switch the trigger to a timer, or turn it off, to save it.`,
            )}
          </Caption>
        ) : (
          <View key="webhook-body">
            {props.renderWebhookDetails ? (
              props.renderWebhookDetails({
                task: props.liveTask,
                signatureConfigured: working.signatureEnabled,
                disabled: props.disabled,
              })
            ) : (
              <View
                layout={{
                  gap: 6,
                  paddingLeft: 18,
                  paddingRight: 18,
                  paddingTop: 12,
                  paddingBottom: 12,
                }}
              >
                <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                  {m(msg("After saving, point an external service at this webhook URL."))}
                </Text>
                {working.signatureEnabled ? (
                  <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                    {m(msg("Signature check configured on desktop/web."))}
                  </Text>
                ) : null}
              </View>
            )}
            {props.isCloudBot ? (
              <Caption>
                {m(msg("Cloud webhooks require the sender to be connected to Tailscale."))}
              </Caption>
            ) : null}
            <Hairline />
            <Pressable
              onPress={() => setAdvancedWebhookOpen((open) => !open)}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                minHeight: 52,
                paddingLeft: 18,
                paddingRight: 18,
              }}
            >
              <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
                {m(msg("Advanced webhook settings"))}
              </Text>
              <Icon
                name={advancedWebhookOpen ? "chevron.up" : "chevron.down"}
                size={14}
                color={theme.tertiary}
              />
            </Pressable>
            {advancedWebhookOpen ? (
              <>
                <Hairline />
                <TriggerField
                  label={m(msg("Skip requests older than (minutes)"))}
                  placeholder={m(msg("Run every request"))}
                  defaultValue={working.maxDeliveryAgeMinutes}
                  disabled={props.disabled}
                  onChange={(maxDeliveryAgeMinutes) =>
                    setWorking((current) => ({ ...current, maxDeliveryAgeMinutes }))
                  }
                />
                <TriggerWebhookFilterRows
                  filters={working.filters}
                  disabled={props.disabled}
                  onChange={(update) =>
                    setWorking((current) => ({ ...current, filters: update(current.filters) }))
                  }
                />
                <Hairline />
                <TriggerField
                  label={m(msg("Duplicate request key"))}
                  placeholder="{{headers.delivery-id}}"
                  defaultValue={working.replayKey}
                  disabled={props.disabled}
                  onChange={(replayKey) => setWorking((current) => ({ ...current, replayKey }))}
                />
                <Caption>
                  {m(msg("Requests with the same key run only once within 7 days."))}
                </Caption>
                <Hairline />
                <TriggerField
                  label={m(msg("Coalesce key template"))}
                  placeholder="{{body.id}}"
                  defaultValue={working.coalesceKey}
                  disabled={props.disabled}
                  onChange={(coalesceKey) => setWorking((current) => ({ ...current, coalesceKey }))}
                />
                <Hairline />
                <TriggerField
                  label={m(msg("Coalesce window (seconds, 10–3600)"))}
                  placeholder="120"
                  defaultValue={working.coalesceWindowSeconds}
                  disabled={props.disabled}
                  onChange={(coalesceWindowSeconds) =>
                    setWorking((current) => ({ ...current, coalesceWindowSeconds }))
                  }
                />
                <Caption>
                  {m(
                    msg(
                      "Coalescing runs the latest payload when the window from the first delivery closes. Empty keys run normally.",
                    ),
                  )}
                </Caption>
              </>
            ) : null}
          </View>
        )}

        {!props.isNew ? (
          <View
            key="trigger-enabled"
            layout={{
              flexDirection: "row",
              alignItems: "center",
              gap: 12,
              minHeight: 52,
              paddingLeft: 18,
              paddingRight: 18,
            }}
          >
            <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
              {m(msg({ context: "switch label, whether the trigger runs" })`Trigger enabled`)}
            </Text>
            <Switch
              value={working.enabled}
              disabled={props.disabled}
              onChange={(enabled) => setWorking((current) => ({ ...current, enabled }))}
            />
          </View>
        ) : null}
      </GroupedSection>

      {/* Forecast / validation preview */}
      <GroupedSection>
        <View
          layout={{ gap: 10, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}
        >
          {preview.kind === "error" && forecast.error !== null ? (
            <Text fontSize={14} color={theme.danger} numberOfLines={0}>
              {forecast.error}
            </Text>
          ) : preview.kind === "paused" ? (
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {preview.pausedMessage}
            </Text>
          ) : preview.kind === "webhook" && working.mode === "event" ? (
            <View layout={{ gap: 4 }}>
              <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                {forecast.summary}
              </Text>
              {forecast.cadenceHint ? (
                <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                  {forecast.cadenceHint}
                </Text>
              ) : null}
            </View>
          ) : preview.kind === "webhook" ? (
            <View layout={{ gap: 4 }}>
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Icon name="link" size={16} color={theme.primary} />
                <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                  {m(msg("Waiting for an incoming request"))}
                </Text>
              </View>
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {m(msg("Runs whenever an external service calls this webhook URL."))}
              </Text>
            </View>
          ) : preview.kind === "elapsed" ? (
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {preview.elapsedMessage}
            </Text>
          ) : (
            <>
              <View
                layout={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Icon name="clock" size={16} color={theme.primary} />
                  <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
                    {preview.heading}
                    {preview.zoneLabel ? ` · ${preview.zoneLabel}` : ""}
                  </Text>
                </View>
                {forecast.cadenceHint ? (
                  <Text fontSize={13} color={theme.secondary}>
                    {forecast.cadenceHint}
                  </Text>
                ) : null}
              </View>
              <View layout={{ flexDirection: "row", gap: 8 }}>
                {preview.slots.map((slot) => (
                  <View
                    key={slot.key}
                    layout={{
                      flex: 1,
                      gap: 2,
                      paddingLeft: 10,
                      paddingRight: 10,
                      paddingTop: 8,
                      paddingBottom: 8,
                    }}
                    style={{ background: theme.screen, cornerRadius: 12 }}
                  >
                    <Text
                      fontSize={14}
                      fontWeight="medium"
                      color={theme.foreground}
                      numberOfLines={1}
                    >
                      {slot.time}
                    </Text>
                    <Text fontSize={12} color={theme.secondary} numberOfLines={1}>
                      {slot.day}
                    </Text>
                  </View>
                ))}
              </View>
            </>
          )}
        </View>
      </GroupedSection>

      <GroupedSection>
        <Pressable
          key="assignment-toggle"
          onPress={() => setAssignmentOpen((open) => !open)}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            minHeight: 52,
            paddingLeft: 18,
            paddingRight: 18,
          }}
        >
          <Text fontSize={17} color={theme.foreground} layout={{ flex: 1 }}>
            {m(msg("Optional assignment for this trigger"))}
          </Text>
          <Icon
            name={assignmentOpen ? "chevron.up" : "chevron.down"}
            size={14}
            color={theme.tertiary}
          />
        </Pressable>
        {assignmentOpen ? (
          <TriggerField
            key="assignment-input"
            label={m(msg("Trigger assignment"))}
            defaultValue={working.assignment}
            placeholder={m(msg("Extra instructions for this wake-up only"))}
            multiline
            disabled={props.disabled}
            onChange={(assignment) => setWorking((current) => ({ ...current, assignment }))}
          />
        ) : null}
      </GroupedSection>

      <GroupedSection>
        <ActionRow
          key="apply"
          icon="checkmark.circle"
          title={props.submitLabel ?? (props.isNew ? m(msg("Add trigger")) : m(msg("Done")))}
          busyTitle={m(msg("Saving…"))}
          busy={props.saving === true}
          disabled={props.disabled || forecast.error !== null}
          onPress={() => props.onApply(normalizeFriendlyBotTrigger(working))}
        />
        <ActionRow
          key="cancel"
          icon="xmark"
          title={m(msg("Cancel"))}
          disabled={props.disabled}
          onPress={props.onCancel}
        />
        {!props.isNew && props.onRemove ? (
          <GroupedRow
            key="remove"
            icon="trash"
            title={m(msg("Remove trigger"))}
            tint={theme.danger}
            disabled={props.disabled}
            onPress={confirmRemove}
          />
        ) : null}
      </GroupedSection>
    </>
  );
}

function alertCommandFailure(title: string, result: AtomCommandResult<unknown, unknown>): void {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    void showAlert(title, String(squashAtomCommandFailure(result)));
  }
}

export function WebhookScheduleDetails(props: {
  readonly environmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly signatureConfigured: boolean;
  readonly disabled: boolean;
}) {
  const { environmentId, task } = props;
  const m = useMessages();
  const theme = useTheme();
  const [rotating, setRotating] = useState(false);
  const connection = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const webhook = task?.schedule.type === "webhook" ? task.webhook : undefined;
  const resolved = webhook ? webhookAddress(webhook, httpBaseUrl, m) : null;
  const rotate = async (id: ScheduledTask["id"]) => {
    const choice = await showAlert(
      m(msg("Rotate URL?")),
      m(msg("The current URL stops working immediately.")),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        {
          title: m(msg({ context: "verb, replace the webhook URL" })`Rotate`),
          style: "destructive",
        },
      ],
    );
    if (choice !== 1) return;
    setRotating(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.rotateScheduledTaskWebhookToken,
      { environmentId, input: { id } },
      { reportFailure: false },
    );
    setRotating(false);
    alertCommandFailure(m(msg("Could not rotate URL")), result);
  };
  return (
    <View layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
        {m(
          msg`The prompt can use ${{ body: "{{body.a.b}}" }}, ${{ headers: "{{headers.name}}" }}, ${{ query: "{{query.name}}" }}, ${{ wholeBody: "{{body}}" }} and ${{ request: "{{request}}" }}. The filled-in prompt is all the agent sees.`,
        )}
      </Text>
      {task === null || resolved === null ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(msg("Save the task to get its webhook URL."))}
        </Text>
      ) : (
        <>
          <Pressable
            onPress={() => {
              if (resolved.copyable) copyText(resolved.address);
            }}
            layout={{ gap: 4 }}
          >
            <Text fontSize={17} color={theme.foreground}>
              {resolved.copyable ? m(msg("Webhook URL")) : m(msg("Webhook path"))}
            </Text>
            <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
              {resolved.address}
            </Text>
          </Pressable>
          {resolved.note !== null ? (
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {resolved.note}
            </Text>
          ) : null}
          <Button
            label={rotating ? m(msg("Rotating…")) : m(msg("Rotate URL"))}
            tone="danger"
            compact
            disabled={props.disabled || rotating}
            onPress={() => void rotate(task.id)}
          />
        </>
      )}
      {props.signatureConfigured ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {m(msg("Signature check configured on desktop/web."))}
        </Text>
      ) : null}
    </View>
  );
}

function ScheduledTaskTriggerBody(props: {
  readonly session: ScheduledTaskEditorSession;
  readonly opened: BotTriggerDraft;
  readonly isNew: boolean;
  readonly botName: string;
  readonly environmentLabel: string;
}) {
  const m = useMessages();
  const locale = useLocale();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { session, opened: initialDraft, isNew, botName, environmentLabel } = props;
  const environmentId = session.environmentId;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const tasksResult = useAtomValue(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const tasksData = AsyncResult.getOrElse(tasksResult, () => null);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const [target] = useState(() => botTriggerEditTarget(initialDraft, isNew));
  const [triggerDirty, setTriggerDirty] = useState(false);
  const allowRemoveRef = useRef(false);
  const confirmingDiscardRef = useRef(false);

  useEffect(() => {
    navigation.setOptions({
      onAndroidBackPress: triggerDirty ? () => navigation.goBack() : undefined,
    });
    return () => {
      navigation.setOptions({ onAndroidBackPress: undefined });
    };
  }, [navigation, triggerDirty]);

  useEffect(() => {
    return navigation.addListener("beforeRemove", (event) => {
      if (allowRemoveRef.current || !triggerDirty) return;
      event.preventDefault();
      if (confirmingDiscardRef.current) return;
      confirmingDiscardRef.current = true;
      void showAlert(m(msg("Discard changes?")), m(msg("Your unsaved changes will be lost.")), [
        { title: m(msg("Keep editing")), style: "cancel" },
        { title: m(msg("Discard changes")), style: "destructive" },
      ]).then((choice) => {
        confirmingDiscardRef.current = false;
        if (choice === 1) {
          allowRemoveRef.current = true;
          navigation.dispatch(event.data.action);
        }
      });
    });
  }, [m, navigation, triggerDirty]);

  const offersOnce =
    config?.environment.capabilities.oneTimeSchedules === true || initialDraft.mode === "once";
  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const liveTask = initialDraft.persisted
    ? (tasksData?.tasks.find((entry) => entry.id === initialDraft.id) ?? null)
    : null;

  // Reads the session at write time: the list may have been reordered, trimmed or replaced
  // since this screen opened, so the write lands on the same trigger ID or not at all.
  const writeOrConflict = (
    write: (current: ScheduledTaskDraft) => ScheduledTaskDraft | BotTriggerEditConflict,
  ) => {
    const current = readScheduledTaskEditorSession(session.key);
    const next = current === null ? ("removed" as const) : write(current.draft);
    if (typeof next === "string") {
      void showAlert(m(msg("Trigger")), botTriggerConflictMessage(next, m)).then(() => {
        allowRemoveRef.current = true;
        navigation.goBack();
      });
      return;
    }
    updateScheduledTaskEditorDraft(() => next, session.key);
    allowRemoveRef.current = true;
    navigation.goBack();
  };

  return (
    <SettingsPage>
      <BotTriggerForm
        botName={botName || session.draft.title}
        environmentLabel={environmentLabel}
        botEnabled={session.draft.enabled}
        isCloudBot={session.draft.cloudMode !== undefined}
        isNew={isNew}
        initialDraft={initialDraft}
        liveTask={liveTask}
        timeZone={tasksData?.timeZone}
        offersOnce={offersOnce}
        webhookDenial={webhookDenial}
        disabled={!canOperate}
        renderWebhookDetails={({ task, signatureConfigured, disabled }) => (
          <WebhookScheduleDetails
            environmentId={environmentId}
            task={task}
            signatureConfigured={signatureConfigured}
            disabled={disabled}
          />
        )}
        onChangeDraft={(next) =>
          setTriggerDirty(botTriggerDraftSignature(next) !== botTriggerDraftSignature(initialDraft))
        }
        onApply={(updated) =>
          writeOrConflict((current) => {
            const committed = commitBotTriggerEdit(current.botTriggers ?? [], target, updated);
            if ("conflict" in committed) return committed.conflict;
            const nextErrors = current.botTriggerErrors
              ? Object.fromEntries(
                  Object.entries(current.botTriggerErrors).filter(([id]) => id !== updated.id),
                )
              : undefined;
            return {
              ...current,
              botTriggers: committed.triggers,
              botSaveFailure: null,
              botTriggerErrors:
                nextErrors && Object.keys(nextErrors).length > 0 ? nextErrors : undefined,
            };
          })
        }
        onCancel={() => navigation.goBack()}
        onRemove={
          isNew
            ? undefined
            : () =>
                writeOrConflict((current) => {
                  const fallbackTitle = resolveBotTriggerTitle(
                    initialDraft,
                    current.botTriggers ?? [],
                    { nowMs: Date.now(), timeZone: tasksData?.timeZone, locale, resolve: m },
                  );
                  const removed = removeBotTriggerEdit(
                    current.botTriggers ?? [],
                    current.removedBotTriggerIds ?? [],
                    target,
                    fallbackTitle,
                  );
                  if ("conflict" in removed) return removed.conflict;
                  return {
                    ...current,
                    botTriggers: removed.triggers,
                    removedBotTriggerIds: removed.removed,
                    botSaveFailure: null,
                  };
                })
        }
      />
    </SettingsPage>
  );
}

export function ScheduledTaskTriggerScreen() {
  const m = useMessages();
  const { sessionKey, triggerId, botName, environmentLabel } = useRoute()
    .params as SettingsRoutes["ScheduledTaskTrigger"];
  const session = useAtomValue(
    scheduledTaskEditorSessionsAtom,
    (sessions) => sessions.get(sessionKey) ?? null,
  );
  // Pins what the editor opened on; later list changes are checked against it, not adopted.
  const [opened] = useState<BotTriggerDraft | null>(() => {
    if (triggerId === null) return createEmptyBotTriggerDraft(randomUUID);
    return session?.draft.botTriggers?.find((entry) => entry.id === triggerId) ?? null;
  });
  if (session === null) {
    return (
      <SettingsPage>
        <Note>{m(msg("Open a scheduled task form first."))}</Note>
      </SettingsPage>
    );
  }
  if (opened === null) {
    return (
      <SettingsPage>
        <Note tone="danger">{m(msg("This trigger no longer exists."))}</Note>
      </SettingsPage>
    );
  }
  return (
    <ScheduledTaskTriggerBody
      session={session}
      opened={opened}
      isNew={triggerId === null}
      botName={botName}
      environmentLabel={environmentLabel}
    />
  );
}
