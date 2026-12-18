import { useAtomValue } from "@effect/atom-react";
import {
  BOT_INTERVAL_PRESETS,
  BOT_INTERVAL_UNIT_MINUTES,
  computeBotTriggerForecast,
  createEmptyBotTriggerDraft,
  hasAdvancedWebhookOptions,
  intervalMinutesFromDraft,
  resolveBotTriggerTitle,
  toLocalDateTimeInput,
  type BotIntervalUnit,
  type BotTriggerDraft,
  type BotTriggerMode,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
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
  MAX_WEBHOOK_FILTERS,
  type EnvironmentId,
  type ScheduledTask,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState, type ReactNode } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { type MessageResolver, useLocale, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, pickDate, showAlert } from "../../ui/uikit.ts";
import {
  commitBotTriggerList,
  formatBotForecastSlot,
  normalizeFriendlyBotTrigger,
  removeBotTriggerFromList,
} from "./botFormHelpers.ts";
import { ActionRow, Note, SettingsPage, Switch } from "./controls.tsx";
import {
  scheduledTaskEditorAtom,
  updateScheduledTaskEditorDraft,
  type ScheduledTaskEditorSession,
} from "./scheduledTaskDraft.ts";
import {
  DAYS,
  formatRunAtDate,
  formatRunAtTime,
  toggleWeekday,
  weekdayLabel,
} from "./scheduledTaskForm.ts";

function parseOnceDate(runAt: string, nowMs: number): Date {
  const parsed = runAt ? new Date(runAt) : new Date(nowMs);
  return Number.isNaN(parsed.getTime()) ? new Date(nowMs) : parsed;
}

function unitDisplayLabel(unit: BotIntervalUnit, singular: boolean, m: MessageResolver): string {
  if (unit === "minutes") return singular ? m(msg("minute")) : m(msg("minutes"));
  if (unit === "hours") return singular ? m(msg("hour")) : m(msg("hours"));
  return singular ? m(msg("day")) : m(msg("days"));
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

export function BotTriggerForm(props: {
  readonly botName: string;
  readonly environmentLabel: string;
  readonly botEnabled: boolean;
  readonly isNew: boolean;
  readonly initialDraft: BotTriggerDraft;
  readonly liveTask: ScheduledTask | null;
  readonly timeZone: string | undefined;
  readonly offersOnce: boolean;
  readonly webhookDenial: string | undefined;
  readonly disabled: boolean;
  readonly saving?: boolean;
  readonly submitLabel?: string;
  readonly nowMs: number;
  readonly renderWebhookDetails?: (params: {
    readonly task: ScheduledTask | null;
    readonly signatureConfigured: boolean;
    readonly disabled: boolean;
  }) => ReactNode;
  readonly onApply: (draft: BotTriggerDraft) => void;
  readonly onCancel: () => void;
  readonly onRemove?: () => void;
}) {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const [working, setWorking] = useState<BotTriggerDraft>(props.initialDraft);
  const [intervalRevision, setIntervalRevision] = useState(0);
  const [assignmentOpen, setAssignmentOpen] = useState(
    () => props.initialDraft.assignment.trim().length > 0,
  );
  const [advancedWebhookOpen, setAdvancedWebhookOpen] = useState(() =>
    hasAdvancedWebhookOptions(props.initialDraft),
  );

  const runAtZone = scheduleTimeZoneLabel(props.timeZone);
  const forecast = computeBotTriggerForecast(working, {
    nowMs: props.nowMs,
    timeZone: props.timeZone,
    locale,
    offersOnce: props.offersOnce,
    webhookDenial: props.webhookDenial,
    resolve: m,
  });

  const activeTotalMinutes = intervalMinutesFromDraft(working);
  const numericAmount = Number(working.intervalAmount.trim());
  const singularUnit = Number.isInteger(numericAmount) && numericAmount === 1;
  const effectiveActive = props.botEnabled && working.enabled;

  const modeOptions: ReadonlyArray<{ readonly value: BotTriggerMode; readonly label: string }> = [
    { value: "interval", label: m(msg("Interval")) },
    { value: "fixed", label: m(msg("At a time")) },
    ...(props.offersOnce || working.mode === "once"
      ? [{ value: "once" as const, label: m(msg({ context: "one-time schedule option" })`Once`) }]
      : []),
    ...(props.webhookDenial === undefined || working.mode === "webhook"
      ? [{ value: "webhook" as const, label: m(msg("Webhook")) }]
      : []),
  ];

  const stepInterval = (delta: number) => {
    const base = Number.parseInt(working.intervalAmount.trim(), 10);
    const next = Math.max(1, (Number.isFinite(base) ? base : 0) + delta);
    setWorking((current) => ({ ...current, intervalAmount: String(next) }));
    setIntervalRevision((rev) => rev + 1);
  };

  const runAtDate = parseOnceDate(working.runAt, props.nowMs);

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
          <SegmentedControl
            compact
            options={modeOptions}
            selected={working.mode}
            onSelect={(mode) => {
              if (props.disabled) return;
              setWorking((current) => ({
                ...current,
                mode,
                runAt:
                  mode === "once" && !current.runAt
                    ? toLocalDateTimeInput(new Date(props.nowMs + 60 * 60_000))
                    : current.runAt,
              }));
            }}
          />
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
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                onPress={() => {
                  if (!props.disabled) stepInterval(-1);
                }}
                layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
                style={{ background: theme.screen, cornerRadius: 12 }}
              >
                <Icon name="minus" size={16} color={theme.foreground} />
              </Pressable>
              <View
                layout={{
                  width: 72,
                  minHeight: 40,
                  justifyContent: "center",
                  paddingLeft: 8,
                  paddingRight: 8,
                }}
                style={{ background: theme.screen, cornerRadius: 12 }}
              >
                <TextInput
                  key={`interval-amount:${intervalRevision}`}
                  defaultValue={working.intervalAmount}
                  placeholder="30"
                  onTextChanged={(change) =>
                    setWorking((current) => ({ ...current, intervalAmount: change.text }))
                  }
                  onBeforeTextChange={(edit) => (props.disabled ? edit.text : edit.proposedText)}
                  layout={{ minHeight: 32 }}
                />
              </View>
              <Pressable
                onPress={() => {
                  if (!props.disabled) stepInterval(1);
                }}
                layout={{ width: 40, height: 40, alignItems: "center", justifyContent: "center" }}
                style={{ background: theme.screen, cornerRadius: 12 }}
              >
                <Icon name="plus" size={16} color={theme.foreground} />
              </Pressable>
              <View layout={{ flex: 1 }}>
                <View
                  layout={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    height: 40,
                    paddingLeft: 12,
                    paddingRight: 12,
                  }}
                  style={{ background: theme.screen, cornerRadius: 12 }}
                >
                  <Text fontSize={16} color={theme.foreground}>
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
                          setWorking((current) => ({ ...current, intervalUnit: unit }));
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
                      }));
                      setIntervalRevision((rev) => rev + 1);
                    }}
                    layout={{
                      paddingLeft: 12,
                      paddingRight: 12,
                      paddingTop: 6,
                      paddingBottom: 6,
                    }}
                    style={{
                      background: selected ? theme.primary : theme.screen,
                      cornerRadius: 16,
                    }}
                  >
                    <Text
                      fontSize={13}
                      color={selected ? theme.primaryForeground : theme.secondary}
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
                      {weekdayLabel(day, locale)}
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
          {forecast.error ? (
            <Text fontSize={14} color={theme.danger} numberOfLines={0}>
              {forecast.error}
            </Text>
          ) : !effectiveActive ? (
            <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
              {m(msg("Paused. This trigger will be saved without starting any runs."))}
            </Text>
          ) : working.mode === "webhook" ? (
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
                    {forecast.runs.length === 1 ? m(msg("Next run")) : m(msg("Next 3 runs"))}
                    {working.mode === "fixed" && runAtZone ? ` · ${runAtZone}` : ""}
                  </Text>
                </View>
                {forecast.cadenceHint ? (
                  <Text fontSize={13} color={theme.secondary}>
                    {forecast.cadenceHint}
                  </Text>
                ) : null}
              </View>
              <View layout={{ flexDirection: "row", gap: 8 }}>
                {forecast.runs.map((run) => {
                  const slot = formatBotForecastSlot(
                    run,
                    props.nowMs,
                    locale,
                    working.mode === "fixed" ? props.timeZone : undefined,
                    m,
                  );
                  return (
                    <View
                      key={run.getTime()}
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
                  );
                })}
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
  readonly index: number;
  readonly botName: string;
  readonly environmentLabel: string;
}) {
  const m = useMessages();
  const locale = useLocale();
  const navigation = useNavigation();
  const [nowMs] = useState(Date.now);
  const { session, index, botName, environmentLabel } = props;
  const environmentId = session.environmentId;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const tasksResult = useAtomValue(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const tasksData = AsyncResult.getOrElse(tasksResult, () => null);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);

  const [initialDraft] = useState<BotTriggerDraft>(() => {
    const existing = index >= 0 ? session.draft.botTriggers?.[index] : undefined;
    return existing ?? createEmptyBotTriggerDraft(randomUUID, { nowMs });
  });

  const offersOnce =
    config?.environment.capabilities.oneTimeSchedules === true || initialDraft.mode === "once";
  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const liveTask = initialDraft.persisted
    ? (tasksData?.tasks.find((entry) => entry.id === initialDraft.id) ?? null)
    : null;

  return (
    <SettingsPage>
      <BotTriggerForm
        botName={botName || session.draft.title}
        environmentLabel={environmentLabel}
        botEnabled={session.draft.enabled}
        isNew={index < 0}
        initialDraft={initialDraft}
        liveTask={liveTask}
        timeZone={tasksData?.timeZone}
        offersOnce={offersOnce}
        webhookDenial={webhookDenial}
        disabled={!canOperate}
        nowMs={nowMs}
        renderWebhookDetails={({ task, signatureConfigured, disabled }) => (
          <WebhookScheduleDetails
            environmentId={environmentId}
            task={task}
            signatureConfigured={signatureConfigured}
            disabled={disabled}
          />
        )}
        onApply={(updated) => {
          updateScheduledTaskEditorDraft((current) => {
            const nextTriggers = commitBotTriggerList(current.botTriggers ?? [], index, updated);
            const nextErrors = current.botTriggerErrors
              ? Object.fromEntries(
                  Object.entries(current.botTriggerErrors).filter(([id]) => id !== updated.id),
                )
              : undefined;
            return {
              ...current,
              botTriggers: nextTriggers,
              botSaveFailure: null,
              botTriggerErrors:
                nextErrors && Object.keys(nextErrors).length > 0 ? nextErrors : undefined,
            };
          });
          navigation.goBack();
        }}
        onCancel={() => navigation.goBack()}
        onRemove={
          index >= 0
            ? () => {
                updateScheduledTaskEditorDraft((current) => {
                  const fallbackTitle = resolveBotTriggerTitle(
                    initialDraft,
                    current.botTriggers ?? [],
                    { nowMs, timeZone: tasksData?.timeZone, locale, resolve: m },
                  );
                  const { triggers: nextTriggers, removed: nextRemoved } = removeBotTriggerFromList(
                    current.botTriggers ?? [],
                    current.removedBotTriggerIds ?? [],
                    index,
                    fallbackTitle,
                  );
                  return {
                    ...current,
                    botTriggers: nextTriggers,
                    removedBotTriggerIds: nextRemoved,
                    botSaveFailure: null,
                  };
                });
                navigation.goBack();
              }
            : undefined
        }
      />
    </SettingsPage>
  );
}

export function ScheduledTaskTriggerScreen() {
  const m = useMessages();
  const { index, botName, environmentLabel } = useRoute()
    .params as SettingsRoutes["ScheduledTaskTrigger"];
  const session = useAtomValue(scheduledTaskEditorAtom);
  if (session === null) {
    return (
      <SettingsPage>
        <Note>{m(msg("Open a scheduled task form first."))}</Note>
      </SettingsPage>
    );
  }
  return (
    <ScheduledTaskTriggerBody
      session={session}
      index={index}
      botName={botName}
      environmentLabel={environmentLabel}
    />
  );
}
