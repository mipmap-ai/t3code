import {
  BOT_EVENT_DELAY_UNIT_SECONDS,
  BOT_INTERVAL_PRESETS,
  BOT_INTERVAL_UNIT_MINUTES,
  botTriggerNeedsSecondPrecision,
  computeBotTriggerActivePreview,
  formatBotIntervalSummary,
  hasAdvancedWebhookOptions,
  hasPreservedInterval,
  intervalMinutesFromDraft,
  toLocalDateTimeInput,
  type BotEventDelayUnit,
  type BotIntervalUnit,
  type BotTriggerDraft,
  type BotTriggerMode,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { minuteTick, secondTick } from "@t3tools/client-runtime/clock";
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
  DEFAULT_EVENT_COOLDOWN_SECONDS,
  MAX_WEBHOOK_FILTERS,
  ULTRA_BOT_EVENT_TYPES,
  type ScheduledTask,
  type UltraBotEventType,
} from "@t3tools/contracts/scheduledTask";
import { DateTimePicker } from "@expo/ui/community/datetime-picker";
import { msg, T, useGT, useLocale, useMessages, Var } from "gt-react-native";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { Platform, Pressable, TextInput as RNTextInput, View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { Button } from "../../../components/ui/Button";
import * as Dialog from "../../../components/ui/Dialog";
import { Menu } from "../../../components/ui/Menu";
import { ThemedSwitch } from "../../../components/ui/ThemedSwitch";
import { normalizeFriendlyBotTrigger } from "../botFormHelpers";
import { SettingsSection } from "./SettingsSection";

const NOOP_SUBSCRIBE = () => () => {};

const DAYS = [1, 2, 3, 4, 5, 6, 0] as const;

// 2024-01-07 was a Sunday, so day index 0 to 6 maps onto Sunday to Saturday.
function weekdayLabel(index: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" }).format(
    Date.UTC(2024, 0, 7 + index),
  );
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

function formatRunAtDate(value: Date): string {
  return value.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

function formatRunAtTime(value: Date): string {
  return value.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function parseOnceDate(runAt: string, nowMs: number): Date {
  const parsed = runAt ? new Date(runAt) : new Date(nowMs);
  return Number.isNaN(parsed.getTime()) ? new Date(nowMs) : parsed;
}

function delayUnitDisplayLabel(
  unit: BotEventDelayUnit,
  singular: boolean,
  gt: ReturnType<typeof useGT>,
): string {
  if (unit === "seconds") return singular ? gt`second` : gt`seconds`;
  if (unit === "minutes") return singular ? gt`minute` : gt`minutes`;
  return singular ? gt`hour` : gt`hours`;
}

function eventTypeDisplayLabel(eventType: UltraBotEventType, gt: ReturnType<typeof useGT>): string {
  if (eventType === "host.disk.low") return gt`Low disk space (host.disk.low)`;
  if (eventType === "git.remote_ref.updated") {
    return gt`Git remote ref updated (git.remote_ref.updated)`;
  }
  return eventType;
}

function unitDisplayLabel(
  unit: BotIntervalUnit,
  singular: boolean,
  gt: ReturnType<typeof useGT>,
): string {
  if (unit === "minutes") return singular ? gt`minute` : gt`minutes`;
  if (unit === "hours") return singular ? gt`hour` : gt`hours`;
  return singular ? gt`day` : gt`days`;
}

function presetDisplayLabel(
  amount: number,
  unit: BotIntervalUnit,
  gt: ReturnType<typeof useGT>,
): string {
  if (unit === "minutes") return gt`${{ count: amount }} min`;
  if (unit === "hours") return gt`${{ count: amount }} hr`;
  return gt`${{ count: amount }} day`;
}

function TriggerFormField(props: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly keyboardType?: "number-pad";
  readonly disabled?: boolean;
  readonly placeholder?: string;
  readonly multiline?: boolean;
  readonly borderTop?: boolean;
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
        multiline={props.multiline}
        textAlignVertical={props.multiline ? "top" : "center"}
        keyboardType={props.keyboardType}
        placeholder={props.placeholder}
        placeholderTextColorClassName="accent-foreground-muted"
        className={
          props.multiline
            ? "min-h-20 font-sans text-base text-foreground"
            : "min-h-8 font-sans text-base text-foreground"
        }
      />
    </View>
  );
}

function TriggerWebhookFilters(props: {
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
          <TriggerFormField
            label={gt({ context: "webhook payload field path" })`Path`}
            value={filter.path}
            placeholder="body.action"
            disabled={props.disabled}
            onChange={(path) => update(filter.id, { path })}
          />
          <Menu
            actions={WEBHOOK_FILTER_OPS.map((option) => ({
              id: option.op,
              title: m(option.label),
              state: option.op === filter.op ? ("on" as const) : undefined,
            }))}
            onPressAction={({ nativeEvent }) => {
              const known = WEBHOOK_FILTER_OPS.find((option) => option.op === nativeEvent.event);
              if (known) update(filter.id, { op: known.op });
            }}
          >
            <Pressable
              accessibilityRole="button"
              disabled={props.disabled}
              className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
            >
              <Text textRole="body" className="text-foreground">
                {gt({ context: "noun, the comparison a webhook filter applies" })`Test`}
              </Text>
              <Text
                textRole="footnote"
                className="min-w-0 flex-1 text-right text-foreground-muted"
                numberOfLines={1}
              >
                {m(WEBHOOK_FILTER_OPS.find((option) => option.op === filter.op)?.label ?? "")}
              </Text>
              <SymbolView
                name="chevron.down"
                size={14}
                tintColorClassName="accent-chevron"
                type="monochrome"
              />
            </Pressable>
          </Menu>
          {filter.op === "exists" ? null : (
            <TriggerFormField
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

export function BotTriggerEditor(props: {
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
  readonly renderWebhookDetails: (params: {
    readonly task: ScheduledTask | null;
    readonly signatureConfigured: boolean;
    readonly disabled: boolean;
  }) => ReactNode;
  readonly onChangeDraft?: (draft: BotTriggerDraft) => void;
  readonly onApply: (draft: BotTriggerDraft) => void;
  readonly onCancel: () => void;
  readonly onRemove?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [working, setWorkingState] = useState<BotTriggerDraft>(props.initialDraft);
  const updateWorking = (updater: (current: BotTriggerDraft) => BotTriggerDraft) => {
    const next = updater(working);
    setWorkingState(next);
    props.onChangeDraft?.(next);
  };
  const [timePickerOpen, setTimePickerOpen] = useState(false);
  const [runAtPicker, setRunAtPicker] = useState<"date" | "time" | null>(null);
  const [assignmentOpen, setAssignmentOpen] = useState(
    () => props.initialDraft.assignment.trim().length > 0,
  );
  const [advancedWebhookOpen, setAdvancedWebhookOpen] = useState(() =>
    hasAdvancedWebhookOptions(props.initialDraft),
  );
  const [scheduleRowWidth, setScheduleRowWidth] = useState<number | null>(null);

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
  const minTapHeight = Platform.OS === "android" ? 48 : 44;

  const modeOptions: ReadonlyArray<{ readonly value: BotTriggerMode; readonly label: string }> = [
    { value: "interval", label: gt`Interval` },
    { value: "fixed", label: gt`At a time` },
    ...(props.offersOnce || working.mode === "once"
      ? [{ value: "once" as const, label: gt({ context: "one-time schedule option" })`Once` }]
      : []),
    ...(props.webhookDenial === undefined || working.mode === "webhook"
      ? [{ value: "webhook" as const, label: gt`Webhook` }]
      : []),
    { value: "event", label: gt`Event` },
  ];

  const stepInterval = (delta: number) => {
    const base = Number.parseInt(working.intervalAmount.trim(), 10);
    const next = Math.max(1, (Number.isFinite(base) ? base : 0) + delta);
    updateWorking((current) => ({
      ...current,
      intervalAmount: String(next),
      preservedEveryMs: null,
    }));
  };

  const toggleDay = (day: number) => {
    updateWorking((current) => ({
      ...current,
      weekdays: current.weekdays.includes(day)
        ? current.weekdays.filter((entry) => entry !== day)
        : [...current.weekdays, day].sort((a, b) => a - b),
    }));
  };

  const confirmRemove = () => {
    if (!props.onRemove) return;
    Dialog.alert(gt`Remove trigger?`, working.name.trim() || forecast.summary, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: gt`Remove trigger`,
        style: "destructive",
        onPress: props.onRemove,
      },
    ]);
  };

  return (
    <View className="gap-5">
      <Text className="px-1 text-sm text-foreground-muted">
        {gt`${{ bot: props.botName.trim() || m(msg("New Bot")) }} · ${{ host: props.environmentLabel }}`}
      </Text>

      <SettingsSection>
        <TriggerFormField
          label={gt`Trigger name (optional)`}
          value={working.name}
          placeholder={forecast.summary}
          disabled={props.disabled}
          onChange={(name) => updateWorking((current) => ({ ...current, name }))}
        />
      </SettingsSection>

      <SettingsSection title={gt({ context: "noun, section heading" })`Schedule`}>
        <View
          className="px-4 py-3"
          onLayout={(event) => {
            const width = Math.round(event.nativeEvent.layout.width);
            setScheduleRowWidth((current) => (current === width ? current : width));
          }}
        >
          {(() => {
            const useTwoColumnModes =
              modeOptions.length > 2 &&
              (scheduleRowWidth === null || scheduleRowWidth < 40 + modeOptions.length * 88);
            const handleSelectMode = (mode: BotTriggerMode) => {
              if (props.disabled) return;
              setTimePickerOpen(false);
              setRunAtPicker(null);
              const suggested = mode === "once" && !working.runAt ? nextLocalHour(liveNowMs) : null;
              updateWorking((current) => ({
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
            return (
              <View
                className={
                  useTwoColumnModes
                    ? "flex-row flex-wrap gap-1.5 rounded-2xl bg-screen p-1"
                    : "flex-row items-center gap-1 rounded-full bg-screen p-1"
                }
              >
                {modeOptions.map((option) => {
                  const selected = working.mode === option.value;
                  return (
                    <Pressable
                      key={option.value}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      disabled={props.disabled}
                      onPress={() => handleSelectMode(option.value)}
                      style={{ minHeight: minTapHeight }}
                      className={
                        useTwoColumnModes
                          ? selected
                            ? "min-w-[46%] flex-1 items-center justify-center rounded-xl bg-primary px-2.5 py-2"
                            : "min-w-[46%] flex-1 items-center justify-center rounded-xl px-2.5 py-2 active:opacity-70"
                          : selected
                            ? "flex-1 items-center justify-center rounded-full bg-primary px-2 py-2"
                            : "flex-1 items-center justify-center rounded-full px-2 py-2 active:opacity-70"
                      }
                    >
                      <Text
                        numberOfLines={1}
                        className={
                          selected
                            ? "font-t3-medium text-sm text-primary-foreground"
                            : "text-sm text-foreground-muted"
                        }
                      >
                        {option.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            );
          })()}
        </View>

        {working.mode === "interval" ? (
          <>
            <View className="gap-3 border-t border-border-subtle px-4 py-3">
              <Text className="text-sm text-foreground-muted">
                <T>Run every</T>
              </Text>
              <View className="flex-row flex-wrap items-center gap-2">
                <View className="shrink-0 flex-row items-center gap-2">
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Decrease interval`}
                    disabled={props.disabled}
                    onPress={() => stepInterval(-1)}
                    style={{ width: minTapHeight, height: minTapHeight }}
                    className="items-center justify-center rounded-xl border border-border-subtle bg-screen active:opacity-70"
                  >
                    <SymbolView name="minus" size={16} tintColorClassName="accent-foreground" />
                  </Pressable>
                  <RNTextInput
                    accessibilityLabel={gt`Interval amount`}
                    value={working.intervalAmount}
                    placeholder={preservedCustomInterval !== null ? gt`Unchanged` : undefined}
                    placeholderTextColorClassName="accent-foreground-muted"
                    readOnly={props.disabled}
                    keyboardType="number-pad"
                    onChangeText={(intervalAmount) =>
                      updateWorking((current) => ({
                        ...current,
                        intervalAmount,
                        preservedEveryMs: null,
                      }))
                    }
                    style={{ minHeight: minTapHeight }}
                    className="w-20 rounded-xl border border-border-subtle bg-screen px-3 text-center font-sans text-base text-foreground"
                  />
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={gt`Increase interval`}
                    disabled={props.disabled}
                    onPress={() => stepInterval(1)}
                    style={{ width: minTapHeight, height: minTapHeight }}
                    className="items-center justify-center rounded-xl border border-border-subtle bg-screen active:opacity-70"
                  >
                    <SymbolView name="plus" size={16} tintColorClassName="accent-foreground" />
                  </Pressable>
                </View>
                <View className="min-w-[128px] flex-1">
                  <Menu
                    actions={(Object.keys(BOT_INTERVAL_UNIT_MINUTES) as BotIntervalUnit[]).map(
                      (unit) => ({
                        id: unit,
                        title: unitDisplayLabel(unit, singularUnit, gt),
                        state: working.intervalUnit === unit ? ("on" as const) : undefined,
                      }),
                    )}
                    onPressAction={({ nativeEvent }) => {
                      const unit = nativeEvent.event as BotIntervalUnit;
                      if (unit in BOT_INTERVAL_UNIT_MINUTES) {
                        updateWorking((current) => ({
                          ...current,
                          intervalUnit: unit,
                          preservedEveryMs: null,
                        }));
                      }
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Interval unit`}
                      disabled={props.disabled}
                      style={{ minHeight: minTapHeight }}
                      className="flex-row items-center justify-between gap-2 rounded-xl border border-border-subtle bg-screen px-3 active:opacity-70"
                    >
                      <Text textRole="body" numberOfLines={1} className="shrink text-foreground">
                        {unitDisplayLabel(working.intervalUnit, singularUnit, gt)}
                      </Text>
                      <SymbolView
                        name="chevron.down"
                        size={14}
                        tintColorClassName="accent-chevron"
                        type="monochrome"
                      />
                    </Pressable>
                  </Menu>
                </View>
              </View>
              <View className="flex-row flex-wrap gap-2">
                {BOT_INTERVAL_PRESETS.map((preset) => {
                  const presetMinutes = preset.amount * BOT_INTERVAL_UNIT_MINUTES[preset.unit];
                  const selected = activeTotalMinutes === presetMinutes;
                  return (
                    <Pressable
                      key={`${preset.amount}-${preset.unit}`}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      disabled={props.disabled}
                      onPress={() =>
                        updateWorking((current) => ({
                          ...current,
                          intervalAmount: String(preset.amount),
                          intervalUnit: preset.unit,
                          preservedEveryMs: null,
                        }))
                      }
                      style={{ minHeight: minTapHeight }}
                      className={
                        selected
                          ? "items-center justify-center rounded-full bg-primary px-4 py-2"
                          : "items-center justify-center rounded-full border border-border-subtle bg-screen px-4 py-2 active:opacity-70"
                      }
                    >
                      <Text
                        numberOfLines={1}
                        className={
                          selected
                            ? "font-t3-medium text-sm text-primary-foreground"
                            : "text-sm text-foreground"
                        }
                      >
                        {presetDisplayLabel(preset.amount, preset.unit, gt)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
            {working.legacySubMinuteInterval ? (
              <Text className="px-4 pb-3 text-sm text-foreground-muted">
                <T>
                  This task previously ran more than once per minute. Saving requires an interval of
                  at least 1 minute.
                </T>
              </Text>
            ) : null}
            {preservedCustomInterval !== null ? (
              <Text className="px-4 pb-3 text-sm text-foreground-muted">
                {gt`Keeping existing interval (${{ interval: formatBotIntervalSummary(preservedCustomInterval, m) }}). Enter a new interval below to change it.`}
              </Text>
            ) : null}
          </>
        ) : working.mode === "fixed" ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={
                runAtZone
                  ? gt`Time, ${{ time: formatTime(working.timeOfDay) }} ${{ zone: runAtZone }}`
                  : gt`Time, ${{ time: formatTime(working.timeOfDay) }}`
              }
              disabled={props.disabled}
              onPress={() => setTimePickerOpen((open) => !open)}
              className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
            >
              <Text textRole="body" className="text-foreground">
                {gt({ context: "time of day" })`Time`}
              </Text>
              <Text textRole="footnote" className="min-w-0 flex-1 text-right text-foreground-muted">
                {formatTime(working.timeOfDay)}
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
                value={timePickerValue(working.timeOfDay)}
                mode="time"
                display={Platform.OS === "ios" ? "spinner" : "default"}
                onDismiss={() => setTimePickerOpen(false)}
                onValueChange={(_, selected) => {
                  if (Platform.OS === "android") setTimePickerOpen(false);
                  const timeOfDay = `${String(selected.getHours()).padStart(2, "0")}:${String(selected.getMinutes()).padStart(2, "0")}`;
                  updateWorking((current) => ({ ...current, timeOfDay }));
                }}
              />
            ) : null}
            <View className="gap-3 border-t border-border-subtle px-4 py-3">
              <View className="flex-row items-center justify-between gap-2">
                <Text className="text-sm text-foreground-muted">
                  <T>Repeat on</T>
                </Text>
                <View className="flex-row items-center gap-3">
                  <Pressable
                    accessibilityRole="button"
                    disabled={props.disabled}
                    onPress={() =>
                      updateWorking((current) => ({ ...current, weekdays: [1, 2, 3, 4, 5] }))
                    }
                    className="py-1 active:opacity-70"
                  >
                    <Text className="font-t3-medium text-sm text-primary-text">
                      <T>Weekdays</T>
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={props.disabled}
                    onPress={() =>
                      updateWorking((current) => ({ ...current, weekdays: [0, 1, 2, 3, 4, 5, 6] }))
                    }
                    className="py-1 active:opacity-70"
                  >
                    <Text className="font-t3-medium text-sm text-primary-text">
                      <T>Every day</T>
                    </Text>
                  </Pressable>
                </View>
              </View>
              <View className="flex-row justify-between gap-1">
                {DAYS.map((day) => {
                  const selected = working.weekdays.includes(day);
                  return (
                    <Pressable
                      key={day}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      disabled={props.disabled}
                      onPress={() => toggleDay(day)}
                      style={{ minHeight: minTapHeight }}
                      className={
                        selected
                          ? "flex-1 items-center justify-center rounded-full bg-primary px-1"
                          : "flex-1 items-center justify-center rounded-full border border-border-subtle bg-screen px-1 active:opacity-70"
                      }
                    >
                      <Text
                        className={
                          selected
                            ? "font-t3-medium text-xs text-primary-foreground"
                            : "text-xs text-foreground"
                        }
                        numberOfLines={1}
                      >
                        {weekdayLabel(day, locale)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          </>
        ) : working.mode === "once" ? (
          (["date", "time"] as const).map((field) => {
            const runAtDate = parseOnceDate(working.runAt, liveNowMs);
            const label =
              field === "date" ? formatRunAtDate(runAtDate) : formatRunAtTime(runAtDate);
            return (
              <View key={field}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={
                    field === "date" ? gt`Date, ${{ date: label }}` : gt`Time, ${{ time: label }}`
                  }
                  disabled={props.disabled}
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
                    value={runAtDate}
                    mode={field}
                    display={Platform.OS === "ios" ? "spinner" : "default"}
                    onDismiss={() => setRunAtPicker(null)}
                    onValueChange={(_, selected) => {
                      if (Platform.OS === "android") setRunAtPicker(null);
                      updateWorking((current) => ({
                        ...current,
                        runAt: toLocalDateTimeInput(selected),
                      }));
                    }}
                  />
                ) : null}
              </View>
            );
          })
        ) : working.mode === "event" ? (
          <>
            <Menu
              actions={ULTRA_BOT_EVENT_TYPES.map((eventType) => ({
                id: eventType,
                title: eventTypeDisplayLabel(eventType, gt),
                state:
                  (working.eventName ?? "host.disk.low") === eventType
                    ? ("on" as const)
                    : undefined,
              }))}
              onPressAction={({ nativeEvent }) => {
                const known = ULTRA_BOT_EVENT_TYPES.find(
                  (eventType) => eventType === nativeEvent.event,
                );
                if (known) {
                  updateWorking((current) => ({ ...current, eventName: known }));
                }
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Ultra event`}
                disabled={props.disabled}
                className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
              >
                <Text textRole="body" className="text-foreground">
                  <T>Ultra event</T>
                </Text>
                <Text
                  textRole="footnote"
                  className="min-w-0 flex-1 text-right text-foreground-muted"
                  numberOfLines={1}
                >
                  {eventTypeDisplayLabel(working.eventName ?? "host.disk.low", gt)}
                </Text>
                <SymbolView
                  name="chevron.down"
                  size={14}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                />
              </Pressable>
            </Menu>
            {working.eventName === "git.remote_ref.updated" ? (
              <TriggerFormField
                label={gt`Git ref`}
                value={working.eventRef ?? ""}
                placeholder="refs/heads/ultra"
                disabled={props.disabled}
                borderTop
                onChange={(eventRef) => updateWorking((current) => ({ ...current, eventRef }))}
              />
            ) : null}
            <View className="gap-2 border-t border-border-subtle px-4 py-3">
              <Text className="text-sm text-foreground-muted">
                <T>Delay after event</T>
              </Text>
              <View className="flex-row items-center gap-2">
                <RNTextInput
                  accessibilityLabel={gt`Delay after event`}
                  value={working.eventDelayAmount ?? ""}
                  placeholder="0"
                  placeholderTextColorClassName="accent-foreground-muted"
                  readOnly={props.disabled}
                  keyboardType="number-pad"
                  onChangeText={(eventDelayAmount) =>
                    updateWorking((current) => ({ ...current, eventDelayAmount }))
                  }
                  style={{ minHeight: minTapHeight }}
                  className="w-24 rounded-xl border border-border-subtle bg-screen px-3 text-center font-sans text-base text-foreground"
                />
                <View className="min-w-[128px] flex-1">
                  <Menu
                    actions={(Object.keys(BOT_EVENT_DELAY_UNIT_SECONDS) as BotEventDelayUnit[]).map(
                      (unit) => ({
                        id: unit,
                        title: delayUnitDisplayLabel(
                          unit,
                          Number((working.eventDelayAmount ?? "").trim()) === 1,
                          gt,
                        ),
                        state:
                          (working.eventDelayUnit ?? "minutes") === unit
                            ? ("on" as const)
                            : undefined,
                      }),
                    )}
                    onPressAction={({ nativeEvent }) => {
                      const unit = nativeEvent.event;
                      if (unit === "seconds" || unit === "minutes" || unit === "hours") {
                        updateWorking((current) => ({ ...current, eventDelayUnit: unit }));
                      }
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Delay unit`}
                      disabled={props.disabled}
                      style={{ minHeight: minTapHeight }}
                      className="flex-row items-center justify-between gap-2 rounded-xl border border-border-subtle bg-screen px-3 active:opacity-70"
                    >
                      <Text textRole="body" numberOfLines={1} className="shrink text-foreground">
                        {delayUnitDisplayLabel(
                          working.eventDelayUnit ?? "minutes",
                          Number((working.eventDelayAmount ?? "").trim()) === 1,
                          gt,
                        )}
                      </Text>
                      <SymbolView
                        name="chevron.down"
                        size={14}
                        tintColorClassName="accent-chevron"
                        type="monochrome"
                      />
                    </Pressable>
                  </Menu>
                </View>
              </View>
              <Text className="text-xs text-foreground-muted">
                <T>
                  Wait this long after the event fires before running the Bot. Leave blank or 0 for
                  no offset.
                </T>
              </Text>
            </View>
            <TriggerFormField
              label={gt`Cooldown (seconds)`}
              value={working.eventCooldownSeconds ?? String(DEFAULT_EVENT_COOLDOWN_SECONDS)}
              placeholder={String(DEFAULT_EVENT_COOLDOWN_SECONDS)}
              keyboardType="number-pad"
              disabled={props.disabled}
              borderTop
              onChange={(eventCooldownSeconds) =>
                updateWorking((current) => ({ ...current, eventCooldownSeconds }))
              }
            />
            <Text className="px-4 pb-3 text-sm text-foreground-muted">
              <T>
                Fires once per episode with single-flight protection and this minimum cooldown
                between runs.
              </T>
            </Text>
          </>
        ) : props.webhookDenial !== undefined && working.enabled ? (
          <Text className="border-t border-border-subtle px-4 py-3 text-sm text-danger-foreground">
            {gt`${{ reason: props.webhookDenial }} Switch the trigger to a timer, or turn it off, to save it.`}
          </Text>
        ) : (
          <>
            {props.renderWebhookDetails({
              task: props.liveTask,
              signatureConfigured: working.signatureEnabled,
              disabled: props.disabled,
            })}
            {props.isCloudBot ? (
              <Text className="px-4 pb-3 text-sm text-foreground-muted">
                <T>Cloud webhooks require the sender to be connected to Tailscale.</T>
              </Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: advancedWebhookOpen }}
              onPress={() => setAdvancedWebhookOpen((open) => !open)}
              className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3 active:opacity-70"
            >
              <Text textRole="body" className="min-w-0 flex-1 text-foreground">
                <T>Advanced webhook settings</T>
              </Text>
              <SymbolView
                name={advancedWebhookOpen ? "chevron.up" : "chevron.down"}
                size={14}
                tintColorClassName="accent-chevron"
                type="monochrome"
              />
            </Pressable>
            {advancedWebhookOpen ? (
              <>
                <TriggerFormField
                  label={gt`Skip requests older than (minutes)`}
                  value={working.maxDeliveryAgeMinutes}
                  placeholder={gt`Run every request`}
                  keyboardType="number-pad"
                  disabled={props.disabled}
                  borderTop
                  onChange={(maxDeliveryAgeMinutes) =>
                    updateWorking((current) => ({ ...current, maxDeliveryAgeMinutes }))
                  }
                />
                <TriggerWebhookFilters
                  filters={working.filters}
                  disabled={props.disabled}
                  onChange={(update) =>
                    updateWorking((current) => ({ ...current, filters: update(current.filters) }))
                  }
                />
                <TriggerFormField
                  label={gt`Duplicate request key`}
                  value={working.replayKey}
                  placeholder="{{headers.delivery-id}}"
                  disabled={props.disabled}
                  borderTop
                  onChange={(replayKey) => updateWorking((current) => ({ ...current, replayKey }))}
                />
                <Text className="px-4 pb-3 text-sm text-foreground-muted">
                  <T>Requests with the same key run only once within 7 days.</T>
                </Text>
                <TriggerFormField
                  label={gt`Coalesce key template`}
                  value={working.coalesceKey}
                  placeholder="{{body.id}}"
                  disabled={props.disabled}
                  borderTop
                  onChange={(coalesceKey) =>
                    updateWorking((current) => ({ ...current, coalesceKey }))
                  }
                />
                <TriggerFormField
                  label={gt`Coalesce window (seconds, 10–3600)`}
                  value={working.coalesceWindowSeconds}
                  placeholder="120"
                  keyboardType="number-pad"
                  disabled={props.disabled}
                  borderTop
                  onChange={(coalesceWindowSeconds) =>
                    updateWorking((current) => ({ ...current, coalesceWindowSeconds }))
                  }
                />
                <Text className="px-4 pb-3 text-sm text-foreground-muted">
                  <T>
                    Coalescing runs the latest payload when the window from the first delivery
                    closes. Empty keys run normally.
                  </T>
                </Text>
              </>
            ) : null}
          </>
        )}

        {!props.isNew ? (
          <View className="min-h-14 flex-row items-center gap-3 border-t border-border-subtle px-4 py-3">
            <Text textRole="body" className="min-w-0 flex-1 text-foreground">
              {gt({ context: "switch label, whether the trigger runs" })`Trigger enabled`}
            </Text>
            <ThemedSwitch
              accessibilityLabel={gt`Trigger enabled`}
              value={working.enabled}
              onValueChange={(enabled) => updateWorking((current) => ({ ...current, enabled }))}
            />
          </View>
        ) : null}
      </SettingsSection>

      {/* Forecast / validation preview */}
      <SettingsSection>
        <View className="gap-3 px-4 py-3">
          {preview.kind === "error" ? (
            <Text className="text-sm text-danger-foreground">{forecast.error}</Text>
          ) : preview.kind === "paused" ? (
            <Text className="text-sm text-foreground-muted">{preview.pausedMessage}</Text>
          ) : preview.kind === "webhook" && working.mode === "event" ? (
            <View className="gap-1">
              <View className="flex-row items-center gap-2">
                <SymbolView name="alarm" size={16} tintColorClassName="accent-primary-text" />
                <Text className="font-t3-medium text-sm text-foreground">
                  <T>Waiting for Ultra event</T>
                </Text>
              </View>
              <Text className="text-sm text-foreground-muted">{forecast.cadenceHint}</Text>
            </View>
          ) : preview.kind === "webhook" ? (
            <View className="gap-1">
              <View className="flex-row items-center gap-2">
                <SymbolView name="link" size={16} tintColorClassName="accent-primary-text" />
                <Text className="font-t3-medium text-sm text-foreground">
                  <T>Waiting for an incoming request</T>
                </Text>
              </View>
              <Text className="text-sm text-foreground-muted">
                <T>Runs whenever an external service calls this webhook URL.</T>
              </Text>
            </View>
          ) : preview.kind === "elapsed" ? (
            <Text className="text-sm text-foreground-muted">{preview.elapsedMessage}</Text>
          ) : (
            <>
              <View className="flex-row items-center justify-between gap-2">
                <View className="flex-row items-center gap-2">
                  <SymbolView name="clock" size={16} tintColorClassName="accent-primary-text" />
                  <Text className="font-t3-medium text-sm text-foreground">
                    {preview.heading}
                    {preview.zoneLabel ? ` · ${preview.zoneLabel}` : ""}
                  </Text>
                </View>
                {forecast.cadenceHint ? (
                  <Text className="text-xs text-foreground-muted">{forecast.cadenceHint}</Text>
                ) : null}
              </View>
              <View className="flex-row gap-2">
                {preview.slots.map((slot) => (
                  <View
                    key={slot.key}
                    className="min-w-0 flex-1 rounded-xl border border-border-subtle bg-screen px-2.5 py-2"
                  >
                    <Text className="font-t3-medium text-sm text-foreground" numberOfLines={1}>
                      {slot.time}
                    </Text>
                    <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                      {slot.day}
                    </Text>
                  </View>
                ))}
              </View>
            </>
          )}
        </View>
      </SettingsSection>

      {working.mode === "fixed" ? (
        <Text className="px-2 text-sm text-foreground-muted">
          <T>Time uses the environment's time zone, which may differ from your phone's.</T>
        </Text>
      ) : null}

      <SettingsSection>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: assignmentOpen }}
          onPress={() => setAssignmentOpen((open) => !open)}
          className="min-h-14 flex-row items-center gap-3 px-4 py-3 active:opacity-70"
        >
          <Text textRole="body" className="min-w-0 flex-1 text-foreground">
            <T>Optional assignment for this trigger</T>
          </Text>
          <SymbolView
            name={assignmentOpen ? "chevron.up" : "chevron.down"}
            size={14}
            tintColorClassName="accent-chevron"
            type="monochrome"
          />
        </Pressable>
        {assignmentOpen ? (
          <TriggerFormField
            label={gt`Trigger assignment`}
            value={working.assignment}
            placeholder={gt`Extra instructions for this wake-up only`}
            multiline
            disabled={props.disabled}
            borderTop
            onChange={(assignment) => updateWorking((current) => ({ ...current, assignment }))}
          />
        ) : null}
      </SettingsSection>

      <View className="gap-3">
        <Button
          tone="primary"
          fullWidth
          loading={props.saving}
          disabled={props.disabled || forecast.error !== null}
          onPress={() => props.onApply(normalizeFriendlyBotTrigger(working))}
          label={props.submitLabel ?? (props.isNew ? gt`Add trigger` : gt`Done`)}
        />
        <Button
          tone="secondary"
          fullWidth
          disabled={props.disabled}
          onPress={props.onCancel}
          label={gt`Cancel`}
        />
        {!props.isNew && props.onRemove ? (
          <Button
            tone="danger"
            fullWidth
            disabled={props.disabled}
            onPress={confirmRemove}
            label={gt`Remove trigger`}
          />
        ) : null}
      </View>
    </View>
  );
}
