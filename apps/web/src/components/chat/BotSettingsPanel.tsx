import { useAtomValue } from "@effect/atom-react";
import {
  applyBotQuickSettings,
  botQuickSettingsDirtyFields,
  botQuickSettingsDraft,
  botQuickSettingsKey,
  botQuickSettingsSaveBlock,
  botQuickSettingsStore,
  type BotQuickSettingsEdits,
} from "@t3tools/client-runtime/bot-quick-settings";
import { readBotFeatures } from "@t3tools/client-runtime/bot-editor";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { managedRuntimeModeDenial } from "@t3tools/contracts/managedPolicy";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { Settings2Icon, XIcon } from "lucide-react";
import { useState, useSyncExternalStore, type ReactNode } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import type { BotSettingsSurface } from "../../rightPanelStore";
import { useEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingResetButton, SETTINGS_PICKER_TRIGGER_CLASSNAME } from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { ProviderModelPicker } from "./ProviderModelPicker";

// Same labels as the full Bot editor, so both read alike.
const APPROVAL_LABELS: Record<RuntimeMode, string> = {
  "approval-required": msg("Approval required"),
  "auto-accept-edits": msg("Auto-accept edits"),
  auto: msg("Auto"),
  "full-access": msg("Full access"),
};

/** A Bot's main settings in the chat's side panel; the draft outlives the tab and the panel. */
export function BotSettingsPanel(props: {
  readonly surface: BotSettingsSurface;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const environmentId = EnvironmentId.make(props.surface.environmentId);
  const environment = useEnvironment(environmentId);
  const connected =
    environment?.connection.phase === "connected" && environment.serverConfig !== null;
  const tasksQuery = useEnvironmentQuery(
    connected ? serverEnvironment.scheduledTasksLive({ environmentId, input: {} }) : null,
    messages,
  );
  const bot = tasksQuery.data?.bots?.find((entry) => entry.id === props.surface.botId) ?? null;
  const notice = !connected
    ? environment
      ? gt`Reconnect ${{ label: environment.label }} to view its Bots.`
      : gt`This environment is no longer available.`
    : tasksQuery.error && !bot
      ? tasksQuery.error
      : tasksQuery.data && !bot
        ? gt`This Bot was deleted or is not available in this environment.`
        : null;

  return (
    <section aria-label={gt`Bot settings`} className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex h-11 shrink-0 items-center gap-1 border-b px-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium">{gt`Bot settings`}</h2>
          {environment ? (
            <p className="truncate text-xs text-muted-foreground">
              {(bot?.name ?? props.surface.name) + " · " + environment.label}
            </p>
          ) : null}
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={gt`All Bot settings`}
          title={gt`All Bot settings`}
          onClick={() =>
            void navigate({
              to: "/settings/bots",
              search: { environmentId, botId: props.surface.botId },
            })
          }
        >
          <Settings2Icon />
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label={gt`Close`} onClick={props.onClose}>
          <XIcon />
        </Button>
      </header>
      {bot ? (
        <BotSettingsForm
          key={bot.id}
          environmentId={environmentId}
          bot={bot}
          offersFallback={readBotFeatures(tasksQuery.data).fallbackModel === true}
        />
      ) : (
        <p role="status" className="p-4 text-sm text-muted-foreground">
          {notice ?? gt`Loading Bots…`}
        </p>
      )}
    </section>
  );
}

function Field(props: {
  readonly id?: string;
  readonly label: string;
  readonly edited: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={props.id}>
        {props.edited ? gt`${{ label: props.label }} · edited` : props.label}
      </Label>
      {props.children}
    </div>
  );
}

function BotSettingsForm(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: UltraBot;
  readonly offersFallback: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environmentId, bot } = props;
  const key = botQuickSettingsKey(environmentId, bot.id);
  const entry = useSyncExternalStore(botQuickSettingsStore.subscribe, () =>
    botQuickSettingsStore.get(key),
  );
  const environment = useEnvironment(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const canOperate = useAtomValue(serverEnvironment.botCommand.permissionAtom(environmentId));
  const command = useAtomCommand(serverEnvironment.botCommand, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  // The edits a save sent: they stay until the live Bot shows them, so the form never flickers back.
  const [sentEdits, setSentEdits] = useState<BotQuickSettingsEdits | null>(null);
  const [error, setError] = useState<string | null>(null);

  const draft = botQuickSettingsDraft(bot, entry.edits);
  const dirty = botQuickSettingsDirtyFields(bot, entry.edits);
  const awaitingSave = sentEdits !== null && sentEdits === entry.edits && dirty.length > 0;
  const unsaved = awaitingSave ? [] : dirty;
  const saveBlock = botQuickSettingsSaveBlock(draft);
  const locked = saving || awaitingSave || !canOperate;
  const edit = <F extends keyof BotQuickSettingsEdits>(
    field: F,
    value: Exclude<BotQuickSettingsEdits[F], undefined>,
  ) => {
    setError(null);
    botQuickSettingsStore.edit(key, field, value);
  };

  const instanceEntries = providerInstanceEntriesFor(providers, settings, bot.projectId);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    draft.modelSelection.instanceId,
    draft.modelSelection.model,
  );
  // With no fallback chosen, the picker opens on the Bot's own model.
  const shownFallback = draft.fallbackModelSelection ?? draft.modelSelection;
  const runtimeModes = (Object.keys(APPROVAL_LABELS) as RuntimeMode[]).filter(
    (mode) =>
      managedRuntimeModeDenial(environment?.serverConfig?.managedPolicy, mode) === undefined ||
      mode === draft.runtimeMode,
  );

  const save = async () => {
    if (locked || unsaved.length === 0 || saveBlock !== null) return;
    const edits = entry.edits;
    setSaving(true);
    setError(null);
    const result = await command({
      environmentId,
      input: { type: "save", create: false, bot: applyBotQuickSettings(bot, edits) },
    });
    setSaving(false);
    if (result._tag === "Success") {
      setSentEdits(edits);
      return;
    }
    setError(
      isAtomCommandInterrupted(result)
        ? gt`Save was interrupted.`
        : String(squashAtomCommandFailure(result)),
    );
  };

  const status = saving
    ? gt`Saving…`
    : unsaved.length > 0
      ? gt`Edited · not saved (${{ count: unsaved.length }})`
      : sentEdits !== null
        ? gt`Saved`
        : gt`No unsaved changes`;

  return (
    <form
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div
        className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4"
        ref={(element) => {
          // Back where it was before the tab closed or the window changed shape.
          if (element && element.dataset.restored !== "true") {
            element.dataset.restored = "true";
            element.scrollTop = botQuickSettingsStore.get(key).scrollY;
          }
        }}
        onScroll={(event) => botQuickSettingsStore.setScrollY(key, event.currentTarget.scrollTop)}
      >
        {canOperate ? null : (
          <p className="text-sm text-muted-foreground">
            {gt`You do not have permission to edit Bots on this environment.`}
          </p>
        )}
        <Field id="bot-settings-name" label={gt`Name`} edited={dirty.includes("name")}>
          <Input
            id="bot-settings-name"
            size="sm"
            value={draft.name}
            disabled={locked}
            onChange={(event) => edit("name", event.target.value)}
          />
        </Field>
        <Field
          id="bot-settings-instructions"
          label={gt`Standing instructions`}
          edited={dirty.includes("instructions")}
        >
          <Textarea
            id="bot-settings-instructions"
            className="min-h-28"
            value={draft.instructions}
            disabled={locked}
            onChange={(event) => edit("instructions", event.target.value)}
          />
        </Field>
        <Field label={gt`Model`} edited={dirty.includes("modelSelection")}>
          <ProviderModelPicker
            environmentId={environmentId}
            disabled={locked}
            activeInstanceId={draft.modelSelection.instanceId}
            model={draft.modelSelection.model}
            lockedProvider={null}
            instanceEntries={instanceEntries}
            modelOptionsByInstance={modelOptionsByInstance}
            isComposerOwned={false}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            onInstanceModelChange={(instanceId, model) => {
              if (
                instanceId === draft.modelSelection.instanceId &&
                model === draft.modelSelection.model
              ) {
                return;
              }
              edit("modelSelection", createModelSelection(instanceId, model));
            }}
          />
        </Field>
        {props.offersFallback || draft.fallbackModelSelection !== null ? (
          <Field label={gt`Fallback model`} edited={dirty.includes("fallbackModelSelection")}>
            <div className="flex items-center gap-1.5">
              <ProviderModelPicker
                environmentId={environmentId}
                disabled={locked}
                activeInstanceId={shownFallback.instanceId}
                model={shownFallback.model}
                lockedProvider={null}
                instanceEntries={instanceEntries}
                modelOptionsByInstance={getCustomModelOptionsByInstance(
                  settings,
                  providers,
                  shownFallback.instanceId,
                  shownFallback.model,
                )}
                isComposerOwned={false}
                triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                triggerAriaLabel={gt`Fallback model`}
                {...(draft.fallbackModelSelection === null
                  ? { triggerLabel: gt({ context: "no fallback model" })`None` }
                  : {})}
                onInstanceModelChange={(instanceId, model) =>
                  edit(
                    "fallbackModelSelection",
                    pickModelSelection(draft.fallbackModelSelection, instanceId, model),
                  )
                }
              />
              {draft.fallbackModelSelection ? (
                <SettingResetButton
                  ariaLabel={gt`Clear fallback model`}
                  tooltip={gt`Clear fallback model`}
                  disabled={locked}
                  onClick={() => edit("fallbackModelSelection", null)}
                />
              ) : null}
            </div>
          </Field>
        ) : null}
        <Field
          id="bot-settings-approval"
          label={gt`Approval mode`}
          edited={dirty.includes("runtimeMode")}
        >
          <Select
            value={draft.runtimeMode}
            disabled={locked}
            onValueChange={(value) => {
              if (value) edit("runtimeMode", value as RuntimeMode);
            }}
          >
            <SelectTrigger size="sm" id="bot-settings-approval">
              <SelectValue>{messages(APPROVAL_LABELS[draft.runtimeMode])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {runtimeModes.map((mode) => (
                <SelectItem value={mode} key={mode}>
                  {messages(APPROVAL_LABELS[mode])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
        {saveBlock !== null && unsaved.length > 0 ? (
          <p className="text-sm text-destructive-foreground">
            {saveBlock === "name-required"
              ? gt`Give the Bot a name to save.`
              : gt`Add standing instructions to save.`}
          </p>
        ) : null}
        {error ? <p className="text-sm text-destructive-foreground">{error}</p> : null}
      </div>
      <div
        data-dirty={unsaved.length > 0 || undefined}
        className="flex shrink-0 items-center gap-2 border-t px-3 py-2.5 data-dirty:bg-warning/8"
      >
        <span
          role="status"
          className="min-w-0 flex-1 truncate text-xs text-muted-foreground in-data-dirty:text-warning-foreground"
        >
          {status}
        </span>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={locked || unsaved.length === 0}
          onClick={() => {
            setError(null);
            botQuickSettingsStore.discard(key);
          }}
        >
          {gt`Discard`}
        </Button>
        <Button
          type="submit"
          size="sm"
          disabled={locked || unsaved.length === 0 || saveBlock !== null}
        >
          {gt`Save`}
        </Button>
      </div>
    </form>
  );
}
