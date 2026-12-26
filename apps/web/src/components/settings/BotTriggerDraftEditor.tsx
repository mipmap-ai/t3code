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
import { secondTick } from "@t3tools/client-runtime/clock";
import {
  nextLocalHour,
  scheduleTimeZoneLabel,
} from "@t3tools/client-runtime/scheduled-task-time-zone";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_EVENT_COOLDOWN_SECONDS,
  MAX_WEBHOOK_DELIVERY_AGE_MINUTES,
  ULTRA_BOT_EVENT_TYPES,
  type ScheduledTask,
  type UltraBotEventType,
} from "@t3tools/contracts/scheduledTask";
import { msg, T, useGT, useLocale, useMessages } from "gt-react";
import {
  CalendarClockIcon,
  ChevronDownIcon,
  Clock3Icon,
  FileTextIcon,
  RepeatIcon,
  SlidersHorizontalIcon,
  WebhookIcon,
  ZapIcon,
} from "lucide-react";
import { type ReactNode, useState, useSyncExternalStore } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { markdownProseDirection } from "~/textDirection";
import { ManagedNotice } from "../ManagedPolicy";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { weekdayShortLabel } from "./scheduledTasksSettings.logic";
import { WebhookEndpointField, WebhookFiltersField } from "./ScheduledTasksSettings";

const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
const WEEKDAY_SHORT = [
  msg({ context: "two-letter Sunday" })`Su`,
  msg({ context: "two-letter Monday" })`Mo`,
  msg({ context: "two-letter Tuesday" })`Tu`,
  msg({ context: "two-letter Wednesday" })`We`,
  msg({ context: "two-letter Thursday" })`Th`,
  msg({ context: "two-letter Friday" })`Fr`,
  msg({ context: "two-letter Saturday" })`Sa`,
] as const;

function TriggerField({
  label,
  hint,
  htmlFor,
  children,
}: {
  readonly label: string;
  readonly hint?: string;
  readonly htmlFor?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2">
        <Label htmlFor={htmlFor}>{label}</Label>
        {hint ? <span className="text-2xs text-muted-foreground/80">{hint}</span> : null}
      </div>
      {children}
    </div>
  );
}

const NOOP_SUBSCRIBE = () => () => {};

export function BotTriggerDraftEditor({
  environmentId,
  botName,
  environmentLabel,
  botEnabled,
  isCloudBot = false,
  initialDraft,
  isNew,
  liveTask,
  timeZone,
  offersOnce,
  webhookDenial,
  fullAccess,
  disabled = false,
  submitLabel,
  onUnsavedChangesChange,
  onCancel,
  onRemove,
  onApply,
}: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly environmentLabel: string;
  readonly botEnabled: boolean;
  readonly isCloudBot?: boolean;
  readonly initialDraft: BotTriggerDraft;
  readonly isNew: boolean;
  readonly liveTask: ScheduledTask | null;
  readonly timeZone: string | undefined;
  readonly offersOnce: boolean;
  readonly webhookDenial: string | undefined;
  /** The Bot runs with full access, so its webhooks must be signed. */
  readonly fullAccess: boolean;
  readonly disabled?: boolean;
  readonly submitLabel: string;
  readonly onUnsavedChangesChange?: ((dirty: boolean) => void) | undefined;
  readonly onCancel: () => void;
  readonly onRemove?: (() => void) | undefined;
  readonly onApply: (draft: BotTriggerDraft) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const locale = useLocale();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();

  const [draft, setDraft] = useState<BotTriggerDraft>(initialDraft);
  const needsSecondPrecision = botTriggerNeedsSecondPrecision(draft, liveTask?.nextRunAt);
  const nowSecondMs = useSyncExternalStore(
    needsSecondPrecision ? secondTick.subscribe : NOOP_SUBSCRIBE,
    secondTick.getSnapshot,
    secondTick.getSnapshot,
  );
  const nowMs = needsSecondPrecision ? nowSecondMs : Date.parse(`${nowMinute}:00.000Z`);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [assignmentOpen, setAssignmentOpen] = useState(() => initialDraft.assignment.trim() !== "");
  const [webhookAdvancedOpen, setWebhookAdvancedOpen] = useState(() =>
    hasAdvancedWebhookOptions(initialDraft),
  );

  const patch = (update: Partial<BotTriggerDraft>) => {
    setDraft((current) => ({ ...current, ...update, dirty: true }));
    onUnsavedChangesChange?.(true);
  };

  const liveSignatureAddedRemotely =
    draft.persisted &&
    !draft.signatureTouched &&
    draft.mode === "webhook" &&
    !draft.signatureEnabled &&
    liveTask?.schedule.type === "webhook" &&
    liveTask.schedule.signature !== null;
  const zoneLabel = scheduleTimeZoneLabel(timeZone);
  const preview = computeBotTriggerActivePreview(draft, {
    nowMs,
    botEnabled,
    timeZone,
    count: 3,
    locale,
    timestampFormat,
    offersOnce,
    webhookDenial,
    requiresSignature: fullAccess && !liveSignatureAddedRemotely,
    persistedNextRunAt: liveTask?.nextRunAt,
    resolve: messages,
  });
  const { forecast } = preview;

  const preservedCustomInterval = hasPreservedInterval(draft) ? draft.preservedEveryMs! : null;
  const intervalMinutes = intervalMinutesFromDraft(draft);
  const amountNum = Number(draft.intervalAmount.trim());
  const isSingular = amountNum === 1;
  const delayAmountNum = Number((draft.eventDelayAmount ?? "").trim());
  const isDelaySingular = delayAmountNum === 1;
  const delayUnitLabel = (unit: BotEventDelayUnit) => {
    if (unit === "seconds") return isDelaySingular ? gt`second` : gt`seconds`;
    if (unit === "minutes") return isDelaySingular ? gt`minute` : gt`minutes`;
    return isDelaySingular ? gt`hour` : gt`hours`;
  };
  const unitLabel = (unit: BotIntervalUnit) => {
    if (unit === "minutes") return isSingular ? gt`minute` : gt`minutes`;
    if (unit === "hours") return isSingular ? gt`hour` : gt`hours`;
    return isSingular ? gt`day` : gt`days`;
  };
  const presetLabel = (amount: number, unit: BotIntervalUnit) => {
    if (unit === "minutes") return gt`${{ amount }} min`;
    if (unit === "hours") return gt`${{ amount }} hr`;
    return gt`${{ amount }} day`;
  };

  const canApply = !disabled && forecast.error === null;
  const subHeading = `${botName.trim() || gt`New Bot`} · ${environmentLabel}`;

  return (
    <>
      <DialogHeader>
        <div className="flex items-start justify-between gap-3 pe-6">
          <div className="min-w-0 space-y-1">
            <DialogTitle>{isNew ? gt`New trigger` : gt`Edit trigger`}</DialogTitle>
            <DialogDescription>{subHeading}</DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-2 pt-0.5">
            <Label htmlFor="bot-trigger-enabled">{draft.enabled ? gt`Enabled` : gt`Paused`}</Label>
            <Switch
              id="bot-trigger-enabled"
              disabled={disabled}
              checked={draft.enabled}
              onCheckedChange={(enabled) => patch({ enabled })}
            />
          </div>
        </div>
      </DialogHeader>

      <DialogPanel>
        <fieldset disabled={disabled} className="min-w-0 space-y-5">
          <TriggerField label={gt`Trigger name`} hint={gt`Optional`} htmlFor="bot-trigger-name">
            <Input
              id="bot-trigger-name"
              maxLength={65}
              placeholder={forecast.summary}
              value={draft.name}
              onChange={(event) => patch({ name: event.target.value })}
            />
          </TriggerField>

          <div className="space-y-3">
            <Label>
              <T>Trigger type</T>
            </Label>
            <ToggleGroup
              aria-label={gt`Trigger type`}
              value={[draft.mode]}
              onValueChange={(values) => {
                const next = values[0] as BotTriggerMode | undefined;
                if (
                  next !== "interval" &&
                  next !== "fixed" &&
                  next !== "once" &&
                  next !== "webhook" &&
                  next !== "event"
                )
                  return;
                const suggested = next === "once" && !draft.runAt ? nextLocalHour(nowMs) : null;
                patch({
                  mode: next,
                  ...(next !== "interval" ? { preservedEveryMs: null } : {}),
                  ...(suggested === null
                    ? {}
                    : {
                        runAt: toLocalDateTimeInput(suggested),
                        savedRunAt: suggested.toISOString(),
                      }),
                });
              }}
            >
              <Toggle value="interval">
                <RepeatIcon className="size-3.5" />
                <T>Interval</T>
              </Toggle>
              <Toggle value="fixed">
                <CalendarClockIcon className="size-3.5" />
                <T>At a time</T>
              </Toggle>
              {offersOnce || draft.mode === "once" ? (
                <Toggle value="once">
                  <Clock3Icon className="size-3.5" />
                  <T>Once</T>
                </Toggle>
              ) : null}
              <Toggle
                value="webhook"
                disabled={webhookDenial !== undefined && draft.mode !== "webhook"}
              >
                <WebhookIcon className="size-3.5" />
                <T>Webhook</T>
              </Toggle>
              <Toggle value="event">
                <ZapIcon className="size-3.5" />
                <T>Event</T>
              </Toggle>
            </ToggleGroup>

            {draft.mode === "interval" ? (
              <div className="space-y-3">
                {draft.legacySubMinuteInterval ? (
                  <p className="text-xs text-muted-foreground" role="status">
                    <T>
                      This trigger uses a legacy interval below one minute. Saving updates it to at
                      least one minute.
                    </T>
                  </p>
                ) : null}
                {preservedCustomInterval !== null ? (
                  <p className="text-xs text-muted-foreground" role="status">
                    {gt`Keeping existing interval (${{ interval: formatBotIntervalSummary(preservedCustomInterval, messages) }}). Enter a new interval below to change it.`}
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2.5">
                  <span className="text-sm text-muted-foreground">
                    <T>Run every</T>
                  </span>
                  <div className="w-28">
                    <NumberField
                      size="sm"
                      min={1}
                      step={1}
                      value={Number.isFinite(amountNum) && amountNum >= 1 ? amountNum : null}
                      onValueChange={(value) => {
                        if (value !== null && Number.isFinite(value)) {
                          patch({
                            intervalAmount: String(Math.max(1, Math.round(value))),
                            preservedEveryMs: null,
                          });
                        }
                      }}
                    >
                      <NumberFieldGroup>
                        <NumberFieldDecrement aria-label={gt`Decrease interval`} />
                        <NumberFieldInput
                          aria-label={gt`Interval amount`}
                          placeholder={preservedCustomInterval !== null ? gt`Unchanged` : undefined}
                          value={draft.intervalAmount}
                          onChange={(event) =>
                            patch({
                              intervalAmount: event.target.value,
                              preservedEveryMs: null,
                            })
                          }
                        />
                        <NumberFieldIncrement aria-label={gt`Increase interval`} />
                      </NumberFieldGroup>
                    </NumberField>
                  </div>
                  <div className="min-w-28">
                    <Select
                      value={draft.intervalUnit}
                      onValueChange={(value) => {
                        if (value === "minutes" || value === "hours" || value === "days") {
                          patch({ intervalUnit: value, preservedEveryMs: null });
                        }
                      }}
                    >
                      <SelectTrigger size="sm" aria-label={gt`Interval unit`}>
                        <SelectValue>{unitLabel(draft.intervalUnit)}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="minutes">{unitLabel("minutes")}</SelectItem>
                        <SelectItem value="hours">{unitLabel("hours")}</SelectItem>
                        <SelectItem value="days">{unitLabel("days")}</SelectItem>
                      </SelectPopup>
                    </Select>
                  </div>
                </div>
                <div
                  className="flex flex-wrap gap-1.5"
                  role="group"
                  aria-label={gt`Interval presets`}
                >
                  {BOT_INTERVAL_PRESETS.map((preset) => {
                    const presetMinutes = preset.amount * BOT_INTERVAL_UNIT_MINUTES[preset.unit];
                    const active = intervalMinutes === presetMinutes;
                    return (
                      <Button
                        key={`${preset.amount}-${preset.unit}`}
                        type="button"
                        size="xs"
                        variant={active ? "secondary" : "outline"}
                        aria-pressed={active}
                        onClick={() =>
                          patch({
                            intervalAmount: String(preset.amount),
                            intervalUnit: preset.unit,
                            preservedEveryMs: null,
                          })
                        }
                      >
                        {presetLabel(preset.amount, preset.unit)}
                      </Button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {draft.mode === "fixed" ? (
              <div className="space-y-3">
                <div className="flex flex-wrap items-end gap-4">
                  <TriggerField
                    label={zoneLabel ? gt`Time · ${{ zone: zoneLabel }}` : gt`Time`}
                    htmlFor="bot-trigger-time"
                  >
                    <Input
                      type="time"
                      id="bot-trigger-time"
                      nativeInput
                      className="w-36"
                      value={draft.timeOfDay}
                      onChange={(event) => patch({ timeOfDay: event.target.value })}
                    />
                  </TriggerField>
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-muted-foreground">
                        <T>Repeat on</T>
                      </span>
                      <div className="flex items-center gap-1">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => patch({ weekdays: [1, 2, 3, 4, 5] })}
                        >
                          <T>Weekdays</T>
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          onClick={() => patch({ weekdays: [0, 1, 2, 3, 4, 5, 6] })}
                        >
                          <T>Every day</T>
                        </Button>
                      </div>
                    </div>
                    <ToggleGroup
                      multiple
                      variant="outline"
                      size="sm"
                      aria-label={gt`Days to run`}
                      value={draft.weekdays.map(String)}
                      onValueChange={(values) => {
                        patch({ weekdays: values.map(Number) });
                      }}
                    >
                      {WEEKDAY_ORDER.map((day) => (
                        <Toggle
                          key={day}
                          value={String(day)}
                          aria-label={weekdayShortLabel(day, locale)}
                        >
                          {messages(WEEKDAY_SHORT[day])}
                        </Toggle>
                      ))}
                    </ToggleGroup>
                  </div>
                </div>
              </div>
            ) : null}

            {draft.mode === "once" ? (
              <TriggerField label={gt`Run once`} htmlFor="bot-trigger-run-at">
                <Input
                  type="datetime-local"
                  id="bot-trigger-run-at"
                  nativeInput
                  className="w-60"
                  value={draft.runAt}
                  onChange={(event) => patch({ runAt: event.target.value })}
                />
              </TriggerField>
            ) : null}

            {draft.mode === "event" ? (
              <div className="space-y-3">
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">
                    <T>Ultra event</T>
                  </label>
                  <Select
                    value={draft.eventName ?? "host.disk.low"}
                    onValueChange={(value) => {
                      if (!value) return;
                      patch({ eventName: value as UltraBotEventType });
                    }}
                  >
                    <SelectTrigger className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {ULTRA_BOT_EVENT_TYPES.map((eventType) => (
                        <SelectItem key={eventType} value={eventType}>
                          {eventType === "host.disk.low"
                            ? gt`Low disk space (host.disk.low)`
                            : eventType === "git.remote_ref.updated"
                              ? gt`Git remote ref updated (git.remote_ref.updated)`
                              : eventType}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
                {draft.eventName === "git.remote_ref.updated" ? (
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-foreground">
                      <T>Git ref</T>
                    </label>
                    <Input
                      type="text"
                      value={draft.eventRef ?? ""}
                      onChange={(event) => patch({ eventRef: event.target.value })}
                      placeholder="refs/heads/ultra"
                    />
                  </div>
                ) : null}
                <div className="space-y-1.5">
                  <TriggerField
                    label={gt`Delay after event`}
                    hint={gt`Optional`}
                    htmlFor="bot-trigger-event-delay"
                  >
                    <div className="flex flex-wrap items-center gap-2.5">
                      <div className="w-28">
                        <Input
                          id="bot-trigger-event-delay"
                          type="number"
                          nativeInput
                          min={0}
                          max={Math.floor(
                            86400 / BOT_EVENT_DELAY_UNIT_SECONDS[draft.eventDelayUnit ?? "minutes"],
                          )}
                          placeholder="0"
                          value={draft.eventDelayAmount ?? ""}
                          onChange={(event) => patch({ eventDelayAmount: event.target.value })}
                        />
                      </div>
                      <div className="min-w-28">
                        <Select
                          value={draft.eventDelayUnit ?? "minutes"}
                          onValueChange={(value) => {
                            if (value === "seconds" || value === "minutes" || value === "hours") {
                              patch({ eventDelayUnit: value });
                            }
                          }}
                        >
                          <SelectTrigger size="sm" aria-label={gt`Delay unit`}>
                            <SelectValue>
                              {delayUnitLabel(draft.eventDelayUnit ?? "minutes")}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectPopup>
                            <SelectItem value="seconds">{delayUnitLabel("seconds")}</SelectItem>
                            <SelectItem value="minutes">{delayUnitLabel("minutes")}</SelectItem>
                            <SelectItem value="hours">{delayUnitLabel("hours")}</SelectItem>
                          </SelectPopup>
                        </Select>
                      </div>
                    </div>
                  </TriggerField>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Wait this long after the event fires before running the Bot. Leave blank or 0
                      for no offset.
                    </T>
                  </p>
                </div>
                <div className="space-y-1.5">
                  <label className="text-xs font-medium text-foreground">
                    <T>Cooldown (seconds)</T>
                  </label>
                  <Input
                    type="number"
                    min={60}
                    max={86400}
                    value={draft.eventCooldownSeconds ?? String(DEFAULT_EVENT_COOLDOWN_SECONDS)}
                    onChange={(event) => patch({ eventCooldownSeconds: event.target.value })}
                    placeholder={String(DEFAULT_EVENT_COOLDOWN_SECONDS)}
                  />
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Fires once per episode with single-flight protection and this minimum cooldown
                      between runs.
                    </T>
                  </p>
                </div>
              </div>
            ) : null}

            {draft.mode === "webhook" ? (
              <div className="space-y-4">
                {webhookDenial !== undefined ? (
                  <ManagedNotice>
                    {gt`${{ webhookDenial }} Switch this trigger to a schedule, or pause it, to save.`}
                  </ManagedNotice>
                ) : null}
                {liveTask?.webhook ? (
                  <WebhookEndpointField environmentId={environmentId} task={liveTask} />
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {gt`After saving, point an external service at this webhook URL.`}
                  </p>
                )}
                {!draft.signatureEnabled && !liveSignatureAddedRemotely ? (
                  <p className="flex flex-wrap items-center gap-x-2 text-xs text-warning-foreground">
                    <span>
                      {fullAccess ? (
                        <T>Bots with full access need a signed webhook.</T>
                      ) : (
                        <T>Anyone with the webhook URL can start this Bot.</T>
                      )}
                    </span>
                    <InlineButton
                      disabled={disabled}
                      onClick={() => {
                        patch({ signatureEnabled: true, signatureTouched: true });
                        setWebhookAdvancedOpen(true);
                      }}
                    >
                      <T>Require signature</T>
                    </InlineButton>
                  </p>
                ) : null}
                {isCloudBot ? (
                  <p className="text-xs text-muted-foreground">
                    <T>Cloud webhooks require the sender to be connected to Tailscale.</T>
                  </p>
                ) : null}
                <p className="text-xs text-muted-foreground">
                  {gt`Use ${{ bodyPath: "{{body.path}}" }}, ${{ headerName: "{{headers.name}}" }}, ${{ queryName: "{{query.name}}" }}, ${{ body: "{{body}}" }} or ${{ request: "{{request}}" }} in the optional assignment below; only what it names reaches the Bot.`}
                </p>
                <div className="rounded-xl border border-border/70 bg-muted/20">
                  <Collapsible open={webhookAdvancedOpen} onOpenChange={setWebhookAdvancedOpen}>
                    <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-foreground">
                      <span className="flex items-center gap-2">
                        <SlidersHorizontalIcon className="size-3.5 text-muted-foreground" />
                        <T>Advanced webhook options</T>
                      </span>
                      <ChevronDownIcon
                        className={
                          webhookAdvancedOpen
                            ? "size-4 rotate-180 text-muted-foreground transition-transform"
                            : "size-4 text-muted-foreground transition-transform"
                        }
                      />
                    </CollapsibleTrigger>
                    <CollapsiblePanel>
                      <div className="space-y-4 border-t border-border/60 px-3 py-3">
                        <TriggerField
                          label={gt`Skip requests older than`}
                          hint={gt`minutes, optional`}
                          htmlFor="bot-trigger-max-age"
                        >
                          <Input
                            id="bot-trigger-max-age"
                            type="number"
                            nativeInput
                            min={1}
                            max={MAX_WEBHOOK_DELIVERY_AGE_MINUTES}
                            placeholder={gt`Run every request`}
                            value={draft.maxDeliveryAgeMinutes}
                            onChange={(event) =>
                              patch({ maxDeliveryAgeMinutes: event.target.value })
                            }
                          />
                        </TriggerField>
                        <WebhookFiltersField
                          filters={draft.filters}
                          onChange={(filters) => patch({ filters })}
                        />
                        <TriggerField
                          label={gt`Duplicate request key`}
                          hint={gt`template, optional`}
                          htmlFor="bot-trigger-replay-key"
                        >
                          <Input
                            id="bot-trigger-replay-key"
                            placeholder="{{headers.delivery-id}}"
                            value={draft.replayKey}
                            onChange={(event) => patch({ replayKey: event.target.value })}
                          />
                        </TriggerField>
                        <TriggerField
                          label={gt`Coalesce key`}
                          hint={gt`template, optional`}
                          htmlFor="bot-trigger-coalesce-key"
                        >
                          <Input
                            id="bot-trigger-coalesce-key"
                            placeholder="{{body.id}}"
                            value={draft.coalesceKey}
                            onChange={(event) => patch({ coalesceKey: event.target.value })}
                          />
                        </TriggerField>
                        <TriggerField
                          label={gt`Coalesce window`}
                          hint={gt`seconds, 10–3600`}
                          htmlFor="bot-trigger-coalesce-window"
                        >
                          <Input
                            id="bot-trigger-coalesce-window"
                            type="number"
                            nativeInput
                            min={10}
                            max={3600}
                            placeholder="120"
                            value={draft.coalesceWindowSeconds}
                            onChange={(event) =>
                              patch({ coalesceWindowSeconds: event.target.value })
                            }
                          />
                        </TriggerField>
                        <div className="flex items-center justify-between gap-4">
                          <div className="min-w-0 space-y-0.5">
                            <Label htmlFor="bot-trigger-signature">
                              <T>Require signature</T>
                            </Label>
                            <p className="text-xs text-muted-foreground">
                              <T>
                                Reject requests without a valid HMAC-SHA256 signature of the body.
                              </T>
                            </p>
                          </div>
                          <Switch
                            id="bot-trigger-signature"
                            checked={draft.signatureEnabled}
                            onCheckedChange={(signatureEnabled) =>
                              patch({ signatureEnabled, signatureTouched: true })
                            }
                          />
                        </div>
                        {liveSignatureAddedRemotely ? (
                          <p className="text-xs text-muted-foreground" role="status">
                            <T>
                              Another device enabled signature verification for this trigger. Its
                              current signature settings will be preserved unless you reopen it.
                            </T>
                          </p>
                        ) : null}
                        {draft.signatureEnabled ? (
                          <div className="grid gap-3 sm:grid-cols-2">
                            <TriggerField label={gt`Header`} htmlFor="bot-trigger-signature-header">
                              <Input
                                id="bot-trigger-signature-header"
                                value={draft.signatureHeader}
                                onChange={(event) =>
                                  patch({
                                    signatureHeader: event.target.value,
                                    signatureTouched: true,
                                  })
                                }
                              />
                            </TriggerField>
                            <TriggerField label={gt`Prefix`} htmlFor="bot-trigger-signature-prefix">
                              <Input
                                id="bot-trigger-signature-prefix"
                                value={draft.signaturePrefix}
                                placeholder={gt`None`}
                                onChange={(event) =>
                                  patch({
                                    signaturePrefix: event.target.value,
                                    signatureTouched: true,
                                  })
                                }
                              />
                            </TriggerField>
                            <TriggerField
                              label={gt`Encoding`}
                              htmlFor="bot-trigger-signature-encoding"
                            >
                              <Select
                                value={draft.signatureEncoding}
                                onValueChange={(value) =>
                                  patch({
                                    signatureEncoding: value === "base64" ? "base64" : "hex",
                                    signatureTouched: true,
                                  })
                                }
                              >
                                <SelectTrigger size="sm" id="bot-trigger-signature-encoding">
                                  <SelectValue>{draft.signatureEncoding}</SelectValue>
                                </SelectTrigger>
                                <SelectPopup>
                                  <SelectItem value="hex">hex</SelectItem>
                                  <SelectItem value="base64">base64</SelectItem>
                                </SelectPopup>
                              </Select>
                            </TriggerField>
                            <TriggerField label={gt`Secret`} htmlFor="bot-trigger-signature-secret">
                              <Input
                                id="bot-trigger-signature-secret"
                                type="password"
                                autoComplete="off"
                                value={draft.signatureSecret}
                                placeholder={
                                  draft.hasStoredSecret ? gt`Unchanged` : gt`Shared secret`
                                }
                                onChange={(event) =>
                                  patch({
                                    signatureSecret: event.target.value,
                                    signatureTouched: true,
                                  })
                                }
                              />
                            </TriggerField>
                          </div>
                        ) : null}
                      </div>
                    </CollapsiblePanel>
                  </Collapsible>
                </div>
              </div>
            ) : null}
          </div>

          <div aria-live="polite">
            {preview.kind === "error" ? (
              <p role="alert" className="text-sm text-destructive">
                {forecast.error}
              </p>
            ) : preview.kind === "paused" ? (
              <p className="text-xs text-muted-foreground">{preview.pausedMessage}</p>
            ) : preview.kind === "webhook" && draft.mode === "event" ? (
              <div className="rounded-xl border border-info/25 bg-info/5 px-3.5 py-3 text-xs">
                <div className="flex items-center gap-2 font-medium text-info-foreground">
                  <ZapIcon className="size-3.5 shrink-0" />
                  <T>Waiting for Ultra event</T>
                </div>
                <p className="mt-1 text-muted-foreground">{forecast.cadenceHint}</p>
              </div>
            ) : preview.kind === "webhook" ? (
              <div className="rounded-xl border border-info/25 bg-info/5 px-3.5 py-3 text-xs">
                <div className="flex items-center gap-2 font-medium text-info-foreground">
                  <WebhookIcon className="size-3.5 shrink-0" />
                  <T>Waiting for an incoming request</T>
                </div>
                <p className="mt-1 text-muted-foreground">
                  <T>Runs each time a matching HTTP request arrives at the webhook URL.</T>
                </p>
              </div>
            ) : preview.kind === "elapsed" ? (
              <p className="text-xs text-muted-foreground">{preview.elapsedMessage}</p>
            ) : (
              <div className="rounded-xl border border-info/25 bg-info/5 px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="flex items-center gap-1.5 font-medium text-info-foreground">
                    <Clock3Icon className="size-3.5 shrink-0" />
                    {preview.heading}
                    {preview.zoneLabel ? (
                      <span className="font-normal text-muted-foreground">
                        · {preview.zoneLabel}
                      </span>
                    ) : null}
                  </span>
                  <span className="text-muted-foreground">{forecast.cadenceHint}</span>
                </div>
                <div className="mt-2.5 grid grid-cols-3 gap-2">
                  {preview.slots.map((slot, index) => (
                    <div
                      key={slot.key}
                      className="min-w-0 rounded-lg border border-border/60 bg-background/70 px-2.5 py-2"
                    >
                      <div className="flex items-center gap-1.5">
                        <span
                          className={
                            index === 0
                              ? "size-1.5 shrink-0 rounded-full bg-info"
                              : "size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
                          }
                        />
                        <span className="truncate text-sm font-medium tabular-nums text-foreground">
                          {slot.time}
                        </span>
                      </div>
                      <p className="mt-0.5 truncate pl-3 text-xs text-muted-foreground">
                        {slot.day}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-border/70 bg-muted/20">
            <Collapsible open={assignmentOpen} onOpenChange={setAssignmentOpen}>
              <CollapsibleTrigger className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left text-xs font-medium text-foreground">
                <span className="flex items-center gap-2">
                  <FileTextIcon className="size-3.5 text-muted-foreground" />
                  <T>Optional assignment for this trigger</T>
                </span>
                <ChevronDownIcon
                  className={
                    assignmentOpen
                      ? "size-4 rotate-180 text-muted-foreground transition-transform"
                      : "size-4 text-muted-foreground transition-transform"
                  }
                />
              </CollapsibleTrigger>
              <CollapsiblePanel>
                <div className="border-t border-border/60 px-3 py-3">
                  <Textarea
                    id="bot-trigger-assignment"
                    aria-label={gt`Optional assignment for this trigger`}
                    className="max-h-48 overflow-y-auto"
                    placeholder={gt`Extra instructions for this wake-up only`}
                    dir={markdownProseDirection(draft.assignment)}
                    value={draft.assignment}
                    onChange={(event) => patch({ assignment: event.target.value })}
                  />
                </div>
              </CollapsiblePanel>
            </Collapsible>
          </div>
        </fieldset>
      </DialogPanel>

      <DialogFooter className="justify-between">
        <div>
          {!isNew && onRemove ? (
            <Button
              type="button"
              size="sm"
              variant={confirmRemove ? "destructive" : "ghost"}
              disabled={disabled}
              onClick={() => {
                if (!confirmRemove) {
                  setConfirmRemove(true);
                  onUnsavedChangesChange?.(true);
                  return;
                }
                onRemove();
              }}
            >
              {confirmRemove ? <T>Confirm removal</T> : <T>Remove trigger</T>}
            </Button>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={onCancel}>
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!canApply}
            onClick={() => {
              if (canApply) onApply(draft);
            }}
          >
            {submitLabel}
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}
