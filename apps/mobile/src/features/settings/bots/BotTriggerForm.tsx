import { useAtomValue } from "@effect/atom-react";
import {
  botHostWarning,
  incompleteTrigger,
  needsBotHostUpdate,
  readBotCloudMode,
} from "@t3tools/client-runtime/bot-editor";
import {
  buildBotTriggerUpsertInput,
  createEmptyBotTriggerDraft,
  resolveBotTriggerTitle,
  resolveBotTriggerWebhookSignatureConflict,
  taskToBotTriggerDraft,
  validateBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import { getMessages, msg, T, useGT, useLocale, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { withImplicitFastModeSelection } from "../../../lib/providerOptions";
import { uuidv4 as randomUUID } from "../../../lib/uuid";
import { useEnvironmentServerConfig } from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { botTriggerDraftSignature, normalizeFriendlyBotTrigger } from "../botFormHelpers";
import { BotTriggerEditor } from "../components/BotTriggerEditor";
import type { ScheduledTaskDraft as Draft } from "../scheduledTaskDraft";
import type { SettingsTarget } from "../settings-environment-filter";
import { WebhookScheduleDetails } from "../SettingsScheduledTasksRouteScreen";
import {
  botTriggerWriteBlockedText,
  botTriggerWritePath,
  guardedTriggerUpsert,
  staleBotTriggerText,
} from "./botGuardedTriggers";
import { useBotMutationSend } from "./botMutationSession";
import { sendExactHostTriggerStep } from "./sendExactHostTriggerStep";

function currentTimeMs(): number {
  return Date.now();
}

export function BotTriggerForm({
  environmentId,
  environmentLabel,
  availableTargets,
  draft,
  saving,
  setSaving,
  onDirtyChange,
  onSaved,
  onCancel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly availableTargets: readonly SettingsTarget[];
  readonly draft: Draft;
  readonly saving: boolean;
  readonly setSaving: (saving: boolean) => void;
  readonly onDirtyChange: (dirty: boolean) => void;
  readonly onSaved: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const tasks = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId, input: {} }),
  );
  const config = useEnvironmentServerConfig(environmentId);
  // Existing webhook tasks keep the option so they can still switch to a timer.
  const webhookDenial = managedCapabilityDenial(config?.managedPolicy, "webhookTasks", m);
  const canOperate = useAtomValue(
    serverEnvironment.upsertScheduledTask.permissionAtom(environmentId),
  );
  const upsert = useAtomCommand(serverEnvironment.upsertScheduledTask, {
    label: "scheduled task upsert",
    reportFailure: false,
  });
  // Hosts that serve `bots.mutate` refuse a trigger write when the host copy moved since opening.
  const canMutateBots = useAtomValue(serverEnvironment.mutateBot.permissionAtom(environmentId));
  const sendBotMutation = useBotMutationSend();
  const submissionPending = useRef(false);
  const taskMissing =
    draft.task !== null &&
    tasks.data !== null &&
    !tasks.data.tasks.some((task) => task.id === draft.task?.id);
  const environmentUnavailable = !availableTargets.some(
    (target) => target.environmentId === environmentId,
  );
  const offersOnce =
    config?.environment.capabilities.oneTimeSchedules === true ||
    draft.task?.schedule.type === "once";
  const offersThreadModes = config?.environment.capabilities.scheduledTaskThreadModes === true;
  const triggerBotId = draft.task?.botId ?? draft.triggerBotId;
  const botBlocked = needsBotHostUpdate(config?.environment);
  const owner = tasks.data?.bots?.find((bot) => bot.id === triggerBotId);
  const [initial] = useState<BotTriggerDraft>(() =>
    draft.task
      ? taskToBotTriggerDraft(draft.task)
      : createEmptyBotTriggerDraft(randomUUID, {
          nowMs: Date.parse(`${minuteTick.getSnapshot()}:00.000Z`),
        }),
  );

  const saveTrigger = async (triggerDraft: BotTriggerDraft) => {
    if (
      !triggerBotId ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope) ||
      submissionPending.current ||
      saving ||
      taskMissing ||
      environmentUnavailable ||
      botBlocked
    )
      return;
    const ownerBot = owner;
    const projectId = ownerBot?.projectId ?? draft.projectId;
    const modelSelection =
      ownerBot?.modelSelection ??
      (draft.modelSelection
        ? withImplicitFastModeSelection(draft.modelSelection, config?.providers ?? [])
        : null);
    if (!projectId || !modelSelection) {
      Dialog.alert(m(msg("Trigger")), m(incompleteTrigger));
      return;
    }
    const liveTask = tasks.data?.tasks.find((entry) => entry.id === triggerDraft.id);
    const triggerToBuild = normalizeFriendlyBotTrigger(triggerDraft);
    const validationError = validateBotTriggerDraft(triggerToBuild, {
      offersOnce,
      webhookDenial,
      requiresSignature: (ownerBot?.runtimeMode ?? draft.runtimeMode) === "full-access",
      nowMs: currentTimeMs(),
      resolve: m,
    });
    if (validationError) {
      Dialog.alert(m(msg("Trigger")), validationError);
      return;
    }
    const existingBotTasks = (tasks.data?.tasks ?? [])
      .filter((entry) => entry.botId === triggerBotId)
      .map(taskToBotTriggerDraft);
    const siblings = existingBotTasks.some((entry) => entry.id === triggerToBuild.id)
      ? existingBotTasks.map((entry) => (entry.id === triggerToBuild.id ? triggerToBuild : entry))
      : [...existingBotTasks, triggerToBuild];
    const resolvedTitle = resolveBotTriggerTitle(triggerToBuild, siblings, {
      nowMs: currentTimeMs(),
      timeZone: tasks.data?.timeZone,
      locale,
      resolve: m,
    });
    const signatureResolution = resolveBotTriggerWebhookSignatureConflict(triggerToBuild, liveTask);
    if (signatureResolution.kind === "conflict") {
      Dialog.alert(
        m(msg("Trigger")),
        gt`Another device enabled webhook signature verification for "${{ title: resolvedTitle }}". Reopen it to review before saving.`,
      );
      return;
    }
    const fallbackRuntimeMode = ownerBot?.runtimeMode ?? draft.runtimeMode;
    const effectiveRuntimeMode =
      clampManagedRuntimeMode(config?.managedPolicy, fallbackRuntimeMode) ?? fallbackRuntimeMode;
    const syntheticBot: UltraBot = ownerBot ?? {
      id: triggerBotId,
      name: draft.title || m(msg("Bots")),
      instructions: "",
      description: "",
      enabled: true,
      projectId,
      modelSelection,
      runtimeMode: effectiveRuntimeMode,
      interactionMode: draft.task?.interactionMode ?? "default",
      threadMode: draft.threadMode,
      scheduling: "disabled",
      limitMinutes: null,
    };
    const triggerInput = buildBotTriggerUpsertInput({
      bot: syntheticBot,
      draft: triggerToBuild,
      title: resolvedTitle,
      creationSource: draft.task?.creationSource ?? "mobile",
      offersThreadModes,
      runtimeMode: effectiveRuntimeMode,
      liveTask,
    });
    if (!triggerInput) {
      Dialog.alert(m(msg("Trigger")), m(incompleteTrigger));
      return;
    }
    const writePath = botTriggerWritePath(tasks.data, canMutateBots);
    if (writePath === "waiting" || writePath === "denied") {
      Dialog.alert(m(msg("Trigger")), botTriggerWriteBlockedText(writePath, m));
      return;
    }
    // The revision this editor opened with, never the host's live copy.
    const guardedStep =
      writePath === "guarded"
        ? guardedTriggerUpsert(
            triggerInput,
            draft.task?.revision === undefined
              ? undefined
              : { [draft.task.id]: draft.task.revision },
          )
        : null;
    if (writePath === "guarded" && guardedStep === null) {
      Dialog.alert(m(msg("Trigger")), staleBotTriggerText(m));
      return;
    }
    submissionPending.current = true;
    setSaving(true);
    if (guardedStep !== null) {
      const outcome = await sendExactHostTriggerStep(gt, m, {
        environmentId,
        step: guardedStep,
        cloudAny: syntheticBot.cloudMode === "any",
        canMutate: canMutateBots,
        mutationVersion: tasks.data?.botFeatures?.mutationVersion ?? null,
        send: sendBotMutation,
      });
      setSaving(false);
      if (!outcome.ok) {
        submissionPending.current = false;
        Dialog.alert(gt`Could not save task`, outcome.error);
        return;
      }
      onSaved();
      return;
    }
    const result = await upsert({ environmentId, input: triggerInput });
    setSaving(false);
    if (result._tag === "Failure") {
      submissionPending.current = false;
      if (!isAtomCommandInterrupted(result)) {
        void getMessages().then((resolveMessage) => {
          Dialog.alert(gt`Could not save task`, atomCommandFailureMessage(result, resolveMessage));
        });
      }
      return;
    }
    onSaved();
  };

  const liveTask = tasks.data
    ? (tasks.data.tasks.find((entry) => entry.id === draft.task?.id) ?? null)
    : draft.task;
  return (
    <View className="gap-5">
      {taskMissing ? (
        <Text className="px-1 text-base text-danger-foreground">
          <T>This task no longer exists.</T>
        </Text>
      ) : null}
      {botBlocked ? (
        <Text className="px-1 text-base text-danger-foreground">{m(botHostWarning)}</Text>
      ) : null}
      {environmentUnavailable ? (
        <Text className="px-1 text-base text-danger-foreground">
          <T>This environment is disconnected. Reconnect before saving.</T>
        </Text>
      ) : null}
      <BotTriggerEditor
        key={initial.id}
        botName={owner?.name ?? draft.title}
        environmentLabel={environmentLabel}
        botEnabled={owner?.enabled ?? true}
        isCloudBot={readBotCloudMode(owner) !== undefined}
        isNew={draft.task === null}
        initialDraft={initial}
        liveTask={liveTask}
        timeZone={tasks.data?.timeZone}
        offersOnce={offersOnce}
        webhookDenial={webhookDenial}
        disabled={!canOperate || saving || taskMissing || environmentUnavailable || botBlocked}
        saving={saving}
        submitLabel={saving ? gt`Saving…` : gt`Save trigger`}
        renderWebhookDetails={({ task, signatureConfigured, disabled }) => (
          <WebhookScheduleDetails
            environmentId={environmentId}
            task={task}
            signatureConfigured={signatureConfigured}
            disabled={disabled}
          />
        )}
        onChangeDraft={(next) =>
          onDirtyChange(botTriggerDraftSignature(next) !== botTriggerDraftSignature(initial))
        }
        onApply={(updated) => void saveTrigger(updated)}
        onCancel={onCancel}
      />
    </View>
  );
}
