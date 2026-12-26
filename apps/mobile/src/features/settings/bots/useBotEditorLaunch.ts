import { botPreset } from "@t3tools/client-runtime/bot-editor";
import type { BotTriggerDraft } from "@t3tools/client-runtime/bot-trigger-draft";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask, UltraBot } from "@t3tools/contracts/scheduledTask";
import { useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";

import { uuidv4 as randomUUID } from "../../../lib/uuid";
import { buildBotEditEditorState } from "../botSettingsNavigation";
import { useScheduledTaskEditor } from "../scheduled-task-editor";
import { editDraft } from "../scheduledTaskDraft";

type EditorRoutes = {
  SettingsScheduledTaskNew: undefined;
  SettingsScheduledTaskEdit: undefined;
};

export interface BotEditorHost {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * Opens the existing Bot and trigger editors on one exact host, the same way the per-host list
 * does, so drafts, saves and the editor's discard guard behave exactly as before.
 */
export function useBotEditorLaunch(onOpen?: () => void) {
  const { startEditor, draftForEnvironment } = useScheduledTaskEditor();
  const navigation = useNavigation<NativeStackNavigationProp<EditorRoutes>>();
  return {
    createBot(host: BotEditorHost) {
      onOpen?.();
      startEditor({
        environmentId: host.environmentId,
        environmentLabel: host.label,
        draft: {
          ...draftForEnvironment(host.environmentId),
          ...botPreset({ kind: "new" }),
          botDraftId: randomUUID(),
          botBaseline: null,
          botTriggers: [] as readonly BotTriggerDraft[],
          removedBotTriggerIds: [],
          botSaveFailure: null,
          botTriggerErrors: undefined,
        },
      });
      navigation.navigate("SettingsScheduledTaskNew");
    },
    editBot(host: BotEditorHost, bot: UltraBot, triggers: readonly ScheduledTask[]) {
      onOpen?.();
      startEditor(
        buildBotEditEditorState({
          environmentId: host.environmentId,
          environmentLabel: host.label,
          baseDraft: draftForEnvironment(host.environmentId),
          bot,
          triggers,
        }),
      );
      navigation.navigate("SettingsScheduledTaskEdit");
    },
    addTrigger(host: BotEditorHost, bot: UltraBot) {
      onOpen?.();
      startEditor({
        environmentId: host.environmentId,
        environmentLabel: host.label,
        draft: {
          ...draftForEnvironment(host.environmentId),
          ...botPreset({ kind: "trigger", bot }),
        },
      });
      navigation.navigate("SettingsScheduledTaskNew");
    },
    editTrigger(host: BotEditorHost, task: ScheduledTask) {
      onOpen?.();
      startEditor({
        environmentId: host.environmentId,
        environmentLabel: host.label,
        draft: editDraft(task),
      });
      navigation.navigate("SettingsScheduledTaskEdit");
    },
  };
}
