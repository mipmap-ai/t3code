import type { MenuAction } from "@react-native-menu/menu";
import {
  applyBotQuickSettings,
  botQuickSettingsDirtyFields,
  botQuickSettingsDraft,
  botQuickSettingsKey,
  botQuickSettingsSaveBlock,
  botQuickSettingsStore,
  type BotQuickSettingsEdits,
} from "@t3tools/client-runtime/bot-quick-settings";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { managedRuntimeModeDenial } from "@t3tools/contracts/managedPolicy";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { useGT, useMessages } from "gt-react-native";
import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { ScrollView, TextInput, View, type ScrollViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Button } from "../../components/ui/Button";
import { Menu } from "../../components/ui/Menu";
import { SheetPane } from "../../components/ui/SheetPane";
import { buildModelOptions } from "../../lib/modelOptions";
import { useNativeColumnLayoutMetrics } from "../../native/native-layout-metrics";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  botSettingsStatusNotice,
  nextBotSettingsRequestId,
} from "../settings/botSettingsNavigation";
import { useBotSettingsTargetResolution } from "../settings/BotSettingsTargetOpener";
import type { BotSettingsPaneTarget } from "./botSettingsPaneContext";
import { RUNTIME_MODE_CHOICES } from "./thread-settings-options";

const NO_FALLBACK_ID = "no-fallback-model";

export function BotSettingsPane(props: {
  readonly target: BotSettingsPaneTarget;
  readonly onOpenFullEditor: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  // A stable key so the lookup runs once per Bot, not once per open.
  const [requestKey] = useState(nextBotSettingsRequestId);
  const { resolution, retry, botFeatures } = useBotSettingsTargetResolution(
    { kind: "target", ...props.target, requestKey },
    false,
  );
  const notice = botSettingsStatusNotice(resolution, m);
  const ready = resolution.kind === "ready" ? resolution : null;
  return (
    <SheetPane surface="screen">
      <AppBar
        title={gt`Bot settings`}
        subtitle={ready ? `${ready.bot.name} · ${ready.environmentLabel}` : null}
        actions={[
          {
            accessibilityLabel: gt`All Bot settings`,
            icon: "slider.horizontal.3",
            onPress: props.onOpenFullEditor,
          },
        ]}
      />
      {ready ? (
        <BotSettingsForm
          // A fresh form per Bot; the draft itself lives in the store.
          key={botQuickSettingsKey(ready.environmentId, ready.bot.id)}
          environmentId={ready.environmentId}
          bot={ready.bot}
          offersFallback={botFeatures.fallbackModel === true}
        />
      ) : notice ? (
        <View className="gap-3 px-5 py-4">
          <Text textRole="body" className="font-t3-medium text-foreground">
            {notice.title}
          </Text>
          {notice.description ? (
            <Text
              textRole="body"
              className={
                notice.tone === "danger" ? "text-danger-foreground" : "text-foreground-muted"
              }
            >
              {notice.description}
            </Text>
          ) : null}
          {resolution.kind === "unavailable" && resolution.reason === "load-error" ? (
            <Button size="compact" tone="secondary" label={gt`Try again`} onPress={retry} />
          ) : null}
        </View>
      ) : null}
    </SheetPane>
  );
}

function Field(props: {
  readonly label: string;
  readonly edited: boolean;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  return (
    <View className="gap-1.5">
      <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
        {props.edited ? gt`${{ label: props.label }} · edited` : props.label}
      </Text>
      {props.children}
    </View>
  );
}

function ChoiceField(props: {
  readonly label: string;
  readonly value: string;
  readonly edited: boolean;
  readonly disabled: boolean;
  readonly actions: MenuAction[];
  readonly onSelect: (id: string) => void;
}) {
  const gt = useGT();
  const control = (
    <View className="min-h-11 flex-row items-center gap-2 rounded-xl border border-border px-3">
      <Text textRole="body" className="min-w-0 flex-1 text-foreground" numberOfLines={1}>
        {props.value}
      </Text>
      {props.disabled ? null : (
        <SymbolView
          name="chevron.down"
          size={14}
          tintColorClassName="accent-chevron"
          type="monochrome"
        />
      )}
    </View>
  );
  return (
    <Field label={props.label} edited={props.edited}>
      {props.disabled || props.actions.length === 0 ? (
        control
      ) : (
        <Menu
          accessible
          accessibilityRole="button"
          accessibilityLabel={gt`${{ label: props.label }}, ${{ value: props.value }}`}
          actions={props.actions}
          onPressAction={({ nativeEvent }) => props.onSelect(nativeEvent.event)}
        >
          <View accessible={false} importantForAccessibility="no-hide-descendants">
            {control}
          </View>
        </Menu>
      )}
    </Field>
  );
}

function BotSettingsForm(props: {
  readonly environmentId: EnvironmentId;
  readonly bot: UltraBot;
  readonly offersFallback: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, bot } = props;
  const key = botQuickSettingsKey(environmentId, bot.id);
  const entry = useSyncExternalStore(botQuickSettingsStore.subscribe, () =>
    botQuickSettingsStore.get(key),
  );
  const config = useEnvironmentServerConfig(environmentId);
  const command = useAtomCommand(serverEnvironment.botCommand, {
    label: "Bot",
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  // The edits a save sent: they stay until the live Bot shows them, so the form never flickers back.
  const [sentEdits, setSentEdits] = useState<BotQuickSettingsEdits | null>(null);
  const [error, setError] = useState<string | null>(null);
  const draft = botQuickSettingsDraft(bot, entry.edits);
  const dirty = botQuickSettingsDirtyFields(bot, entry.edits);
  const awaitingSave = sentEdits !== null && sentEdits === entry.edits && dirty.length > 0;
  const unsaved = awaitingSave ? [] : dirty;
  const saveBlock = botQuickSettingsSaveBlock(draft);
  const busy = saving || awaitingSave;
  const edit = <F extends keyof BotQuickSettingsEdits>(
    field: F,
    value: Exclude<BotQuickSettingsEdits[F], undefined>,
  ) => {
    setError(null);
    botQuickSettingsStore.edit(key, field, value);
  };

  const insets = useSafeAreaInsets();
  const bottomSafeArea = useNativeColumnLayoutMetrics()?.safeArea.bottom ?? insets.bottom;
  const scrollRef = useRef<ScrollViewInstance>(null);
  const restoredScroll = useRef(false);

  const modelOptions = buildModelOptions(config, bot.modelSelection, undefined, bot.projectId);
  const selectedModel = modelOptions.find(
    (option) =>
      option.selection.instanceId === draft.modelSelection.instanceId &&
      option.selection.model === draft.modelSelection.model,
  );
  const fallback = draft.fallbackModelSelection;
  const fallbackOptions = buildModelOptions(config, fallback, undefined, bot.projectId);
  const selectedFallback = fallbackOptions.find(
    (option) =>
      option.selection.instanceId === fallback?.instanceId &&
      option.selection.model === fallback.model,
  );
  const noFallback = gt({ context: "no fallback model" })`None`;
  const runtimeChoices = RUNTIME_MODE_CHOICES.filter(
    (choice) =>
      managedRuntimeModeDenial(config?.managedPolicy, choice.mode) === undefined ||
      choice.mode === draft.runtimeMode,
  );
  const runtimeLabel = RUNTIME_MODE_CHOICES.find((choice) => choice.mode === draft.runtimeMode);

  const save = async () => {
    if (busy || unsaved.length === 0 || saveBlock !== null) return;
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
    <View className="flex-1">
      <ScrollView
        ref={scrollRef}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        className="flex-1"
        contentContainerClassName="gap-4 px-5 py-4"
        scrollEventThrottle={64}
        onScroll={(event) =>
          botQuickSettingsStore.setScrollY(key, event.nativeEvent.contentOffset.y)
        }
        onContentSizeChange={() => {
          // Back where it was before the pane closed or the window changed shape.
          if (restoredScroll.current) return;
          restoredScroll.current = true;
          if (entry.scrollY > 0) scrollRef.current?.scrollTo({ y: entry.scrollY, animated: false });
        }}
      >
        <Field label={gt`Name`} edited={dirty.includes("name")}>
          <TextInput
            accessibilityLabel={gt`Name`}
            value={draft.name}
            readOnly={busy}
            onChangeText={(value) => edit("name", value)}
            className="min-h-11 rounded-xl border border-border px-3 font-sans text-base text-foreground"
          />
        </Field>
        <Field label={gt`Standing instructions`} edited={dirty.includes("instructions")}>
          <TextInput
            accessibilityLabel={gt`Standing instructions`}
            value={draft.instructions}
            readOnly={busy}
            multiline
            textAlignVertical="top"
            onChangeText={(value) => edit("instructions", value)}
            className="min-h-28 rounded-xl border border-border px-3 py-2.5 font-sans text-base text-foreground"
          />
        </Field>
        <ChoiceField
          label={gt`Model`}
          value={selectedModel?.label ?? draft.modelSelection.model}
          edited={dirty.includes("modelSelection")}
          disabled={busy}
          actions={modelOptions
            .filter((option) => !option.isHidden || option === selectedModel)
            .map((option) => ({
              id: option.key,
              title: option.label,
              subtitle: option.providerLabel,
              state: option === selectedModel ? "on" : "off",
            }))}
          onSelect={(id) => {
            const option = modelOptions.find((candidate) => candidate.key === id);
            if (option && option !== selectedModel) edit("modelSelection", option.selection);
          }}
        />
        {props.offersFallback || fallback !== null ? (
          <ChoiceField
            label={gt`Fallback model`}
            value={selectedFallback?.label ?? fallback?.model ?? noFallback}
            edited={dirty.includes("fallbackModelSelection")}
            disabled={busy}
            actions={[
              { id: NO_FALLBACK_ID, title: noFallback, state: fallback === null ? "on" : "off" },
              ...fallbackOptions
                .filter((option) => !option.isHidden || option === selectedFallback)
                .map((option): MenuAction => ({
                  id: option.key,
                  title: option.label,
                  subtitle: option.providerLabel,
                  state: option === selectedFallback ? "on" : "off",
                })),
            ]}
            onSelect={(id) => {
              if (id === NO_FALLBACK_ID) return edit("fallbackModelSelection", null);
              const option = fallbackOptions.find((candidate) => candidate.key === id);
              if (option && option !== selectedFallback)
                edit("fallbackModelSelection", option.selection);
            }}
          />
        ) : null}
        <ChoiceField
          label={gt`Approval mode`}
          value={runtimeLabel ? m(runtimeLabel.label) : draft.runtimeMode}
          edited={dirty.includes("runtimeMode")}
          disabled={busy}
          actions={runtimeChoices.map((choice) => ({
            id: choice.mode,
            title: m(choice.label),
            subtitle: m(choice.description),
            state: choice.mode === draft.runtimeMode ? "on" : "off",
          }))}
          onSelect={(id) => edit("runtimeMode", id as RuntimeMode)}
        />
        {saveBlock !== null && unsaved.length > 0 ? (
          <Text textRole="footnote" className="text-danger-foreground">
            {saveBlock === "name-required"
              ? gt`Give the Bot a name to save.`
              : gt`Add standing instructions to save.`}
          </Text>
        ) : null}
        {error ? (
          <Text textRole="footnote" className="text-danger-foreground">
            {error}
          </Text>
        ) : null}
      </ScrollView>
      <View
        className={
          unsaved.length > 0
            ? "gap-2 border-t border-border bg-warning/10 px-4 pt-2.5"
            : "gap-2 border-t border-border px-4 pt-2.5"
        }
        style={{ paddingBottom: 10 + bottomSafeArea }}
      >
        <Text
          textRole="footnote"
          accessibilityLiveRegion="polite"
          className={unsaved.length > 0 ? "text-warning-foreground" : "text-foreground-muted"}
        >
          {status}
        </Text>
        <View className="flex-row gap-2">
          <View className="flex-1">
            <Button
              size="compact"
              tone="secondary"
              fullWidth
              label={gt`Discard`}
              disabled={busy || unsaved.length === 0}
              onPress={() => {
                setError(null);
                botQuickSettingsStore.discard(key);
              }}
            />
          </View>
          <View className="flex-1">
            <Button
              size="compact"
              tone="primary"
              fullWidth
              label={gt`Save`}
              loading={saving}
              disabled={busy || unsaved.length === 0 || saveBlock !== null}
              onPress={() => void save()}
            />
          </View>
        </View>
      </View>
    </View>
  );
}
