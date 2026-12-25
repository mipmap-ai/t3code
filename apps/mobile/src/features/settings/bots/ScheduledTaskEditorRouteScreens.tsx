import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { scheduledTaskEditorSessionAtom } from "../scheduled-task-editor-state";
import type { ScheduledTaskDraft } from "../scheduledTaskDraft";
import {
  SettingsScheduledTaskEditRouteScreen as TaskEditRouteScreen,
  SettingsScheduledTaskNewRouteScreen as TaskNewRouteScreen,
} from "../SettingsScheduledTasksRouteScreen";
import { BotEditorScreen } from "./BotEditorScreen";

const isBotDraft = (draft: ScheduledTaskDraft | undefined) =>
  draft !== undefined &&
  (draft.bot !== undefined || Boolean(draft.task?.botId) || Boolean(draft.triggerBotId));

/** Saving or discarding clears the draft before the route closes, so the last answer stands. */
function useShowsBotEditor() {
  const session = useAtomValue(scheduledTaskEditorSessionAtom);
  const [shown, setShown] = useState(false);
  const cleared = session !== null && session.current === null;
  const showsBot = cleared ? shown : isBotDraft(session?.current?.draft);
  if (showsBot !== shown) setShown(showsBot);
  return showsBot;
}

export function SettingsScheduledTaskNewRouteScreen() {
  const gt = useGT();
  return useShowsBotEditor() ? (
    <BotEditorScreen title={gt`New scheduled task`} />
  ) : (
    <TaskNewRouteScreen />
  );
}

export function SettingsScheduledTaskEditRouteScreen() {
  const gt = useGT();
  return useShowsBotEditor() ? (
    <BotEditorScreen title={gt`Edit scheduled task`} />
  ) : (
    <TaskEditRouteScreen />
  );
}
