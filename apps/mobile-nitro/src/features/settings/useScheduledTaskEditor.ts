import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { showAlert } from "../../ui/uikit.ts";
import {
  clearScheduledTaskEditorSession,
  readScheduledTaskEditorSession,
  rebaseScheduledTaskEditorSession,
  scheduledTaskEditorHasChanges,
  scheduledTaskEditorSessionsAtom,
  setScheduledTaskEditorSession,
  type ScheduledTaskDraft,
  type ScheduledTaskEditorSession,
} from "./scheduledTaskDraft.ts";

/** One editor's draft session, shared by the scheduled task and Bot editors. */
export function useScheduledTaskEditorSession(props: {
  readonly sessionKey: string;
  readonly initialEnvironmentId: EnvironmentId;
  readonly task: ScheduledTask | null;
  readonly createInitialDraft: () => ScheduledTaskDraft;
}): {
  readonly activeSession: ScheduledTaskEditorSession | null;
  readonly initialDraft: ScheduledTaskDraft;
} {
  const { sessionKey } = props;
  const activeSession = useAtomValue(
    scheduledTaskEditorSessionsAtom,
    (sessions) => sessions.get(sessionKey) ?? null,
  );
  const [initialDraft] = useState(props.createInitialDraft);
  // Picker and trigger screens share the draft. Keep the session alive across temporary
  // unmounts/restores; clear it only on explicit save, discard, or clean back navigation.
  useEffect(() => {
    const existing = readScheduledTaskEditorSession(sessionKey);
    if (existing !== null) return;
    setScheduledTaskEditorSession({
      key: sessionKey,
      initialEnvironmentId: props.initialEnvironmentId,
      initialDraft,
      environmentId: props.initialEnvironmentId,
      draft: initialDraft,
      base: initialDraft,
    });
  }, [props.initialEnvironmentId, initialDraft, sessionKey]);
  // A live update of the task is merged into the open draft instead of replacing it. A Bot's
  // trigger keeps the version it opened on, which its guarded save names.
  useEffect(() => {
    const existing = readScheduledTaskEditorSession(sessionKey);
    if (existing === null || props.task === null || props.task.botId) return;
    if (existing.draft.task !== props.task) {
      setScheduledTaskEditorSession(rebaseScheduledTaskEditorSession(existing, props.task));
    }
  }, [props.task, sessionKey]);
  return { activeSession, initialDraft };
}

/** Asks before unsaved changes are lost. Returns the way to close the editor after a save. */
export function useScheduledTaskEditorGuard(props: {
  readonly sessionKey: string;
  readonly activeSession: ScheduledTaskEditorSession | null;
  readonly saving: boolean;
  /** Changes the session does not hold. */
  readonly otherChanges?: boolean;
}): () => void {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { saving, sessionKey } = props;
  const allowRemoveRef = useRef(false);
  const confirmingDiscardRef = useRef(false);
  const hasChanges =
    scheduledTaskEditorHasChanges(props.activeSession) || props.otherChanges === true;

  useEffect(() => {
    const guardBack = hasChanges || saving;
    navigation.setOptions({
      onAndroidBackPress: guardBack ? () => navigation.goBack() : undefined,
    });
    return () => {
      navigation.setOptions({ onAndroidBackPress: undefined });
    };
  }, [hasChanges, navigation, saving]);

  useEffect(() => {
    return navigation.addListener("beforeRemove", (event) => {
      if (allowRemoveRef.current) {
        clearScheduledTaskEditorSession(sessionKey);
        return;
      }
      if (saving) {
        event.preventDefault();
        void showAlert(
          m(msg("Saving task")),
          m(msg("Wait for the task to finish saving before leaving.")),
        );
        return;
      }
      if (!hasChanges) {
        clearScheduledTaskEditorSession(sessionKey);
        return;
      }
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
          clearScheduledTaskEditorSession(sessionKey);
          navigation.dispatch(event.data.action);
        }
      });
    });
  }, [hasChanges, m, navigation, saving, sessionKey]);

  return () => {
    allowRemoveRef.current = true;
    clearScheduledTaskEditorSession(sessionKey);
    navigation.goBack();
  };
}
