import { useIsFocused, useNavigation, usePreventRemove } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { ComposerEditorSelection } from "../../../components/ComposerEditor";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { useSuppressAndroidHomeFab } from "../../home/FabScrollContext";
import { useVoiceInputController } from "../../voice-input/useVoiceInputController";
import { ScheduledTaskPromptField } from "../components/ScheduledTaskPromptField";
import { SettingsScreen } from "../components/SettingsScreen";
import { useScheduledTaskEditor } from "../scheduled-task-editor";
import {
  discardScheduledTaskEditor,
  markScheduledTaskEditorSaved,
} from "../scheduled-task-editor-state";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";
import { BotEditorForm, type EditingBotTrigger } from "./BotEditorForm";
import { BotTriggerForm } from "./BotTriggerForm";

export function BotEditorScreen({ title: taskTitle }: { readonly title: string }) {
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
  useSuppressAndroidHomeFab(isFocused && editor !== null);
  const title =
    editingTrigger !== null
      ? editingTrigger.isNew
        ? gt`New trigger`
        : gt`Edit trigger`
      : draft === undefined
        ? taskTitle
        : draft.bot !== undefined
          ? draft.bot
            ? gt`Edit Bot`
            : gt`New Bot`
          : draft.task?.botId
            ? gt`Edit trigger`
            : gt`Add trigger`;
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
  const environmentLabel =
    availableTargets.find((target) => target.environmentId === editor?.environmentId)?.label ??
    editor?.environmentLabel ??
    "";
  const onSaved = () => {
    saved.current = true;
    setStandaloneTriggerDirty(false);
    markScheduledTaskEditorSaved();
    if (navigation.isFocused()) navigation.goBack();
  };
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
          editor.draft.bot !== undefined ? (
            <BotEditorForm
              key={editor.environmentId}
              environmentId={editor.environmentId}
              environmentLabel={environmentLabel}
              availableTargets={availableTargets}
              draft={editor.draft}
              saving={saving}
              setSaving={setSaving}
              dictationPending={voiceInput.blocksSubmission}
              editingTrigger={editingTrigger}
              setEditingTrigger={setEditingTrigger}
              onNestedTriggerDirtyChange={setNestedTriggerDirty}
              onRequestCloseNestedTrigger={requestCloseNestedTrigger}
              promptField={
                <ScheduledTaskPromptField
                  label={gt`Standing instructions`}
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
              onSaved={onSaved}
              onCancel={() => navigation.goBack()}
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
            <BotTriggerForm
              key={editor.environmentId}
              environmentId={editor.environmentId}
              environmentLabel={environmentLabel}
              availableTargets={availableTargets}
              draft={editor.draft}
              saving={saving}
              setSaving={setSaving}
              onDirtyChange={setStandaloneTriggerDirty}
              onSaved={onSaved}
              onCancel={() => navigation.goBack()}
            />
          )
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
