import { botCloudModeLabels } from "@t3tools/client-runtime/bot-editor";
import {
  computeBotTriggerForecast,
  createEmptyBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { ScheduledTaskId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useLocale, useMessages } from "../../../i18n/messages.ts";
import { randomUUID } from "../../../platform/native.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { Icon } from "../../../ui/Icon.tsx";
import { Pressable } from "../../../ui/Pressable.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { showAlert } from "../../../ui/uikit.ts";
import { openModelPickerForDraft } from "../../modelPicker/ModelPicker.tsx";
import { buildModelOptions, findModelOption } from "../../modelPicker/modelOptions.ts";
import { BotTriggerForm } from "../BotTriggerScreen.tsx";
import {
  botTriggerConflictMessage,
  botTriggerEditTarget,
  commitBotTriggerEdit,
  normalizeFriendlyBotTrigger,
  removeBotTriggerEdit,
} from "../botFormHelpers.ts";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock, ToggleRow } from "../controls.tsx";
import { BotMenuRow, BotValueRow } from "./BotConfigureParts.tsx";
import {
  newBotIssues,
  newBotTriggerEditable,
  newBotTriggerHosts,
  newBotTriggerSigned,
  newBotTriggerTitles,
  newBotTriggersFor,
  pendingNewBotHosts,
  removeNewBotTrigger,
  setNewBotTriggerSecret,
  setNewBotTriggerSigned,
  sharedTimeZone,
  splitNewBotTrigger,
  toggleNewBotHost,
  uncreatedNewBotHosts,
  type NewBotCloudMode,
  type NewBotDraft,
  type NewBotHostDraft,
  type NewBotHostStatus,
  type NewBotIssue,
} from "./botChanges.logic.ts";
import { BotSecretRow } from "./BotSecretRow.tsx";
import {
  defaultNewBotHost,
  dropNewBotDraft,
  isNewBotDraftEmpty,
  isNewBotDraftSaving,
  isNewBotDraftSubmitted,
  readNewBotDraft,
  updateNewBotDraft,
  useNewBotDraft,
  useNewBotHosts,
  type NewBotCandidate,
} from "./botNewState.ts";
import { openNewBot, type BotsNavigation } from "./botNavigation.ts";

const nowMinuteMs = (minute: string) => Date.parse(`${minute}:00.000Z`);

function statusText(status: NewBotHostStatus, resolve: MessageResolver): string {
  switch (status) {
    case "ready":
      return resolve(msg("Available"));
    case "offline":
      return resolve(msg("Offline"));
    case "loading":
      return resolve(msg("Loading…"));
    case "outdated":
      return resolve(msg("Update this environment to use Bots"));
    case "unsupported":
      return resolve(msg("Update this environment to create from here"));
    case "denied":
      return resolve(msg("View only"));
  }
}

export function newBotIssueText(
  issue: NewBotIssue,
  labelOf: (environmentId: EnvironmentId) => string,
  resolve: MessageResolver,
): string {
  switch (issue.kind) {
    case "name":
      return resolve(msg("Add a name."));
    case "instructions":
      return resolve(msg("Add standing instructions."));
    case "hosts":
      return resolve(msg("Choose at least one environment."));
    case "project":
      return resolve(msg`Choose a project on ${{ host: labelOf(issue.environmentId) }}.`);
    case "model":
      return resolve(msg`Choose a model on ${{ host: labelOf(issue.environmentId) }}.`);
    case "cloud":
      return resolve(
        msg`${{ host: labelOf(issue.environmentId) }} is not set up for Cloud Bots. Choose Local there.`,
      );
    case "unavailable":
      return resolve(
        msg`${{ host: labelOf(issue.environmentId) }} cannot take a new Bot right now.`,
      );
    case "trigger":
      return resolve(msg`${{ host: labelOf(issue.environmentId) }}: ${{ reason: issue.message }}`);
    case "secret":
      return resolve(msg`Enter the signing secret for ${{ host: labelOf(issue.environmentId) }}.`);
    case "secret_mismatch":
      return resolve(
        msg(
          "Environments that share a cloud trigger need the same signing secret. Enter it again on each.",
        ),
      );
    case "plan":
      return issue.issue.type === "mirror_mismatch"
        ? resolve(msg("Cloud triggers must match on every environment that shares them."))
        : resolve(msg("This change could not be prepared. Review the triggers and try again."));
  }
}

const CLOUD_MODES: readonly NewBotCloudMode[] = ["local", "pinned", "any"];

function cloudModeText(mode: NewBotCloudMode, resolve: MessageResolver): string {
  return mode === "local" ? resolve(msg("Local")) : resolve(botCloudModeLabels[mode]);
}

function HostSettings(props: {
  readonly draftKey: string;
  readonly host: NewBotHostDraft;
  readonly candidate: NewBotCandidate;
}) {
  const m = useMessages();
  const { host, candidate } = props;
  const update = (patch: Partial<NewBotHostDraft>) =>
    updateNewBotDraft(props.draftKey, (draft) => ({
      ...draft,
      hosts: draft.hosts.map((entry) =>
        entry.environmentId === host.environmentId ? { ...entry, ...patch } : entry,
      ),
    }));
  const project = candidate.projects.find((entry) => entry.id === host.projectId);
  const options = buildModelOptions(candidate.config, host.modelSelection, host.projectId);
  const model =
    findModelOption(candidate.config, options, host.modelSelection)?.label ??
    host.modelSelection?.model ??
    m(msg("Choose model"));
  const cloud = candidate.host?.catalog?.botFeatures?.cloud === true;
  const fallback = host.fallbackModelSelection ?? null;
  const fallbackLabel =
    fallback === null
      ? m(msg({ context: "no fallback model" })`None`)
      : (findModelOption(
          candidate.config,
          buildModelOptions(candidate.config, fallback, host.projectId),
          fallback,
        )?.label ?? fallback.model);
  return (
    <GroupedSection
      title={candidate.label}
      footer={m(msg("This environment’s own project, model and run mode. Nothing here is copied."))}
    >
      <BotMenuRow
        title={m(msg("Project"))}
        value={project?.title ?? m(msg("Choose project"))}
        disabled={candidate.projects.length === 0}
        items={candidate.projects.map((entry) => ({
          id: entry.id,
          title: entry.title,
          group: "project",
          on: entry.id === host.projectId,
        }))}
        onSelect={(id) =>
          update({ projectId: candidate.projects.find((p) => p.id === id)?.id ?? null })
        }
      />
      <BotValueRow
        title={m(msg("Model"))}
        value={model}
        chevron
        onPress={() =>
          openModelPickerForDraft({
            environmentId: host.environmentId,
            projectId: host.projectId,
            selection: host.modelSelection,
            runtimeMode: host.runtimeMode,
            onSelectModel: (modelSelection) => update({ modelSelection }),
            onUpdateRuntimeMode: (runtimeMode) => update({ runtimeMode }),
          })
        }
      />
      {candidate.host?.catalog?.botFeatures?.fallbackModel ? (
        <BotValueRow
          title={m(msg("Fallback model"))}
          value={fallbackLabel}
          chevron
          onPress={() =>
            openModelPickerForDraft({
              environmentId: host.environmentId,
              projectId: host.projectId,
              selection: fallback,
              runtimeMode: host.runtimeMode,
              onSelectModel: (fallbackModelSelection) => update({ fallbackModelSelection }),
              onUpdateRuntimeMode: (runtimeMode) => update({ runtimeMode }),
            })
          }
        />
      ) : null}
      {fallback !== null ? (
        <ActionRow
          icon="xmark"
          title={m(msg("Clear fallback model"))}
          onPress={() => update({ fallbackModelSelection: undefined })}
        />
      ) : null}
      {cloud ? (
        <BotMenuRow
          title={m(msg("Run mode"))}
          value={cloudModeText(host.cloudMode, m)}
          items={CLOUD_MODES.map((mode) => ({
            id: mode,
            title: cloudModeText(mode, m),
            group: "cloud-mode",
            on: host.cloudMode === mode,
          }))}
          onSelect={(id) => update({ cloudMode: id as NewBotCloudMode })}
        />
      ) : null}
    </GroupedSection>
  );
}

/**
 * Signature checking for one webhook trigger and a secret per destination, each typed on its own.
 * A trigger any destination already saved keeps its signature setting.
 */
function TriggerSigning(props: {
  readonly draft: NewBotDraft;
  readonly triggerId: ScheduledTaskId;
  readonly title: string;
  readonly labelOf: (environmentId: EnvironmentId) => string;
}) {
  const m = useMessages();
  const { draft, triggerId } = props;
  const trigger = draft.triggers.find((entry) => entry.id === triggerId);
  if (trigger === undefined) return null;
  const signed = newBotTriggerSigned(draft, trigger);
  const owed = pendingNewBotHosts(draft).filter((host) =>
    newBotTriggersFor(draft, host.environmentId).some((entry) => entry.id === triggerId),
  );
  return (
    <GroupedSection
      title={m(msg`Signature · ${{ title: props.title }}`)}
      footer={
        signed
          ? m(
              msg(
                "Each environment gets only the secret entered for it. Secrets are kept in memory until saved and never copied.",
              ),
            )
          : m(msg("Without a signature, the webhook URL alone authorizes a run."))
      }
    >
      <ToggleRow
        title={m(msg("Check request signatures"))}
        description={`${trigger.signatureHeader} · ${trigger.signatureEncoding}`}
        value={signed}
        disabled={!newBotTriggerEditable(draft, triggerId)}
        onChange={(next) =>
          updateNewBotDraft(draft.key, (current) =>
            setNewBotTriggerSigned(current, triggerId, next),
          )
        }
      />
      {signed
        ? owed.map((host) => (
            <BotSecretRow
              key={host.environmentId}
              title={props.labelOf(host.environmentId)}
              entered={(draft.secrets[triggerId]?.[host.environmentId] ?? "") !== ""}
              onEntered={(secret) =>
                updateNewBotDraft(draft.key, (current) =>
                  setNewBotTriggerSecret(current, triggerId, host.environmentId, secret),
                )
              }
            />
          ))
        : null}
    </GroupedSection>
  );
}

/**
 * New Bot across environments: name and instructions once, explicit destinations, each with its
 * own settings, and triggers. Nothing is sent from here; Review shows exactly what will be.
 */
export function BotNewScreen() {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const navigation = useNavigation<BotsNavigation>();
  const { draftKey } = useRoute().params as SettingsRoutes["BotNew"];
  const draft = useNewBotDraft(draftKey);
  const { candidates, contexts } = useNewBotHosts();
  const minute = useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot);
  const nowMs = nowMinuteMs(minute);
  const leavingRef = useRef(false);

  useEffect(
    () =>
      navigation.addListener("beforeRemove", (event) => {
        const current = readNewBotDraft(draftKey);
        // A submitted or saving draft stays for corrections until its change finishes or is discarded.
        if (
          leavingRef.current ||
          current === null ||
          isNewBotDraftSubmitted(draftKey) ||
          isNewBotDraftSaving(draftKey)
        )
          return;
        if (isNewBotDraftEmpty(current)) {
          dropNewBotDraft(draftKey);
          return;
        }
        event.preventDefault();
        void showAlert(m(msg("Discard this Bot?")), m(msg("Your unsaved changes will be lost.")), [
          { title: m(msg("Keep editing")), style: "cancel" },
          { title: m(msg("Discard changes")), style: "destructive" },
        ]).then((choice) => {
          if (choice !== 1) return;
          leavingRef.current = true;
          dropNewBotDraft(draftKey);
          navigation.dispatch(event.data.action);
        });
      }),
    [draftKey, m, navigation],
  );

  if (draft === null) {
    return (
      <SettingsPage>
        <Note>{m(msg("This draft was saved or discarded."))}</Note>
      </SettingsPage>
    );
  }
  const created = new Set(draft.created.map((entry) => entry.environmentId));
  const chosen = new Set(draft.hosts.map((host) => host.environmentId));
  const labelOf = (environmentId: EnvironmentId) =>
    candidates.find((entry) => entry.environmentId === environmentId)?.label ?? environmentId;
  const pending = pendingNewBotHosts(draft);
  const available = candidates.filter(
    (candidate) =>
      candidate.status === "ready" &&
      !chosen.has(candidate.environmentId) &&
      !created.has(candidate.environmentId),
  );
  const blocking = newBotIssues(draft, contexts, { nowMs, resolve: m }).filter(
    (issue) => issue.kind === "name" || issue.kind === "instructions" || issue.kind === "hosts",
  );
  const zone = sharedTimeZone(pending.map((host) => contexts.get(host.environmentId)?.timeZone));
  const titles = newBotTriggerTitles(draft, { nowMs, timeZone: zone, locale, resolve: m });
  const toggleHost = (candidate: NewBotCandidate) =>
    updateNewBotDraft(draftKey, (current) =>
      toggleNewBotHost(current, defaultNewBotHost(candidate)),
    );
  const chooseAvailable = () =>
    updateNewBotDraft(draftKey, (current) =>
      available.reduce(
        (next, candidate) =>
          next.hosts.some((host) => host.environmentId === candidate.environmentId)
            ? next
            : toggleNewBotHost(next, defaultNewBotHost(candidate)),
        current,
      ),
    );
  const update = (patch: Partial<NewBotDraft>) =>
    updateNewBotDraft(draftKey, (current) => ({ ...current, ...patch }));
  const legacyOnly = candidates.filter(
    (candidate) => candidate.status === "unsupported" && candidate.legacy,
  );

  return (
    <SettingsPage>
      {draft.created.length > 0 ? (
        <Note>
          {m(
            msg`Already created on ${{
              hosts: draft.created.map((entry) => labelOf(entry.environmentId)).join(", "),
            }}. Saving again only adds what is still missing.`,
          )}
        </Note>
      ) : null}
      <GroupedSection title={m(msg("Name"))}>
        <FieldRow
          placeholder={m(msg("Give your Bot a name"))}
          defaultValue={draft.name}
          onChange={(name) => update({ name })}
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Standing instructions"))}>
        <FieldRow
          placeholder={m(msg("What should this Bot do every time it wakes up?"))}
          defaultValue={draft.instructions}
          multiline
          onChange={(instructions) => update({ instructions })}
        />
      </GroupedSection>

      <GroupedSection
        title={m(msg("Install on"))}
        footer={m(
          msg(
            "Each environment gets its own copy with its own project, model and triggers. Nothing else is copied, including secrets.",
          ),
        )}
      >
        {candidates.map((candidate) => {
          const isCreated = created.has(candidate.environmentId);
          const on = isCreated || chosen.has(candidate.environmentId);
          const disabled = isCreated || (candidate.status !== "ready" && !on);
          const row = (
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                minHeight: 52,
                paddingLeft: 18,
                paddingRight: 18,
                paddingTop: 8,
                paddingBottom: 8,
              }}
            >
              <Icon
                name={on ? "checkmark.circle.fill" : "circle"}
                size={20}
                color={disabled ? theme.tertiary : on ? theme.primaryText : theme.secondary}
              />
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={17} color={disabled ? theme.tertiary : theme.foreground}>
                  {candidate.label}
                </Text>
                <Text fontSize={13} color={theme.muted} numberOfLines={0}>
                  {isCreated ? m(msg("Created")) : statusText(candidate.status, m)}
                </Text>
              </View>
            </View>
          );
          return disabled ? (
            <View key={candidate.environmentId}>{row}</View>
          ) : (
            <Pressable key={candidate.environmentId} onPress={() => toggleHost(candidate)}>
              {row}
            </Pressable>
          );
        })}
        {available.length > 1 ? (
          <ActionRow
            icon="checkmark.circle"
            title={m(msg("Choose all available"))}
            onPress={chooseAvailable}
          />
        ) : null}
        {candidates.length === 0 ? (
          <Note>{m(msg("Connect an environment to view and create Bots."))}</Note>
        ) : null}
      </GroupedSection>
      {legacyOnly.map((candidate) => (
        <ActionRow
          key={candidate.environmentId}
          icon="plus"
          title={m(msg`Create on ${{ host: candidate.label }} only`)}
          onPress={() => openNewBot(navigation, candidate.environmentId)}
        />
      ))}

      {uncreatedNewBotHosts(draft).map((host) => {
        const candidate = candidates.find((entry) => entry.environmentId === host.environmentId);
        return candidate === undefined ? null : (
          <HostSettings
            key={host.environmentId}
            draftKey={draftKey}
            host={host}
            candidate={candidate}
          />
        );
      })}

      <GroupedSection>
        <ToggleRow
          title={m(msg("Enable after creating"))}
          description={m(msg("A paused Bot runs no triggers until you enable it."))}
          value={draft.enabled}
          onChange={(enabled) => update({ enabled })}
        />
      </GroupedSection>

      <GroupedSection
        title={m(msg("Triggers"))}
        footer={
          draft.triggers.length === 0
            ? m(msg("On demand only. Add a trigger to run this Bot automatically."))
            : m(
                msg(
                  "Every chosen environment gets each trigger. Environments set to any eligible host share one trigger ID.",
                ),
              )
        }
      >
        {draft.triggers.map((trigger) => {
          const forecast = computeBotTriggerForecast(normalizeFriendlyBotTrigger(trigger), {
            nowMs,
            timeZone: zone,
            locale,
            offersOnce: true,
            webhookDenial: undefined,
            resolve: m,
          });
          const hosts = newBotTriggerHosts(draft, trigger.id);
          const waiting = hosts.filter((id) => draft.saved[trigger.id]?.[id] === undefined);
          return (
            <BotValueRow
              key={trigger.id}
              title={titles.get(trigger.id) ?? m(msg("Trigger"))}
              value={
                newBotTriggerEditable(draft, trigger.id)
                  ? (forecast.error ?? forecast.summary)
                  : m(msg`Still to add on ${{ hosts: waiting.map(labelOf).join(", ") }}`)
              }
              chevron
              onPress={() => navigation.push("BotNewTrigger", { draftKey, triggerId: trigger.id })}
            />
          );
        })}
        <ActionRow
          icon="plus"
          title={m(msg("Add trigger"))}
          onPress={() => navigation.push("BotNewTrigger", { draftKey, triggerId: null })}
        />
      </GroupedSection>

      {draft.triggers
        .filter((trigger) => trigger.mode === "webhook")
        .map((trigger) => (
          <TriggerSigning
            key={trigger.id}
            draft={draft}
            triggerId={trigger.id}
            title={titles.get(trigger.id) ?? m(msg("Trigger"))}
            labelOf={labelOf}
          />
        ))}

      {blocking.map((issue) => (
        <Note key={issue.kind}>{newBotIssueText(issue, labelOf, m)}</Note>
      ))}
      <View layout={{ paddingLeft: 4, paddingRight: 4 }}>
        <Button
          label={m(msg("Review"))}
          tone="primary"
          fullWidth
          disabled={blocking.length > 0}
          onPress={() => navigation.push("BotNewReview", { draftKey })}
        />
      </View>
    </SettingsPage>
  );
}

/** One New Bot trigger, by stable ID within its draft; a removed or changed one is never overwritten. */
export function BotNewTriggerScreen() {
  const m = useMessages();
  const navigation = useNavigation<BotsNavigation>();
  const { draftKey, triggerId } = useRoute().params as SettingsRoutes["BotNewTrigger"];
  const draft = useNewBotDraft(draftKey);
  const { candidates, contexts } = useNewBotHosts();
  const [opened] = useState<BotTriggerDraft | null>(() => {
    if (triggerId === null) return createEmptyBotTriggerDraft(randomUUID);
    return readNewBotDraft(draftKey)?.triggers.find((entry) => entry.id === triggerId) ?? null;
  });
  const [target] = useState(() =>
    opened === null ? null : botTriggerEditTarget(opened, triggerId === null),
  );
  if (draft === null || opened === null || target === null) {
    return (
      <SettingsPage>
        <Note tone="danger">{m(msg("This trigger no longer exists."))}</Note>
      </SettingsPage>
    );
  }
  const labelOf = (environmentId: EnvironmentId) =>
    candidates.find((entry) => entry.environmentId === environmentId)?.label ?? environmentId;
  const editable = triggerId === null || newBotTriggerEditable(draft, opened.id);
  const pending = pendingNewBotHosts(draft)
    .map((host) => contexts.get(host.environmentId))
    .filter((context) => context !== undefined);
  const write = (
    change: (current: NewBotDraft) => NewBotDraft | { readonly conflict: "removed" | "changed" },
  ) => {
    const current = readNewBotDraft(draftKey);
    const result = current === null ? { conflict: "removed" as const } : change(current);
    if ("conflict" in result) {
      void showAlert(m(msg("Trigger")), botTriggerConflictMessage(result.conflict, m)).then(() =>
        navigation.goBack(),
      );
      return;
    }
    updateNewBotDraft(draftKey, () => result);
    navigation.goBack();
  };
  const saved = Object.keys(draft.saved[opened.id] ?? {}) as EnvironmentId[];
  const waiting = newBotTriggerHosts(draft, opened.id).filter((id) => !saved.includes(id));
  const splitId = ScheduledTaskId.make(randomUUID());
  const canSplit = !editable && splitNewBotTrigger(draft, opened.id, splitId) !== null;
  return (
    <SettingsPage>
      {editable ? null : (
        <GroupedSection
          footer={m(
            msg(
              "Saved copies are not changed from here, so every environment keeps the same trigger.",
            ),
          )}
        >
          <TextBlock
            lines={[
              m(msg`Saved on ${{ hosts: saved.map(labelOf).join(", ") }}.`),
              waiting.length > 0
                ? m(msg`Still to add on ${{ hosts: waiting.map(labelOf).join(", ") }}.`)
                : null,
            ]}
          />
          {canSplit ? (
            <ActionRow
              icon="pencil"
              title={m(msg("Edit a copy for the environments still waiting"))}
              onPress={() => {
                const current = readNewBotDraft(draftKey);
                const next =
                  current === null ? null : splitNewBotTrigger(current, opened.id, splitId);
                if (next === null) return;
                updateNewBotDraft(draftKey, () => next);
                navigation.goBack();
                navigation.push("BotNewTrigger", { draftKey, triggerId: splitId });
              }}
            />
          ) : null}
          {waiting.length > 0 ? (
            <ActionRow
              icon="xmark"
              title={m(msg("Don’t add it to the environments still waiting"))}
              onPress={() => write((current) => removeNewBotTrigger(current, opened.id))}
            />
          ) : null}
        </GroupedSection>
      )}
      <BotTriggerForm
        botName={draft.name || m(msg("New Bot"))}
        environmentLabel={m(msg("Each chosen environment"))}
        botEnabled={draft.enabled}
        isCloudBot={draft.hosts.some((host) => host.cloudMode !== "local")}
        isNew={triggerId === null}
        initialDraft={opened}
        liveTask={null}
        timeZone={sharedTimeZone(pending.map((context) => context.timeZone))}
        offersOnce={pending.every((context) => context.offersOnce)}
        webhookDenial={pending.find((context) => context.webhookDenial)?.webhookDenial}
        disabled={!editable}
        onApply={(updated) =>
          write((current) => {
            const committed = commitBotTriggerEdit(current.triggers, target, {
              ...updated,
              signatureSecret: "",
            });
            return "conflict" in committed
              ? committed
              : { ...current, triggers: committed.triggers };
          })
        }
        onCancel={() => navigation.goBack()}
        {...(triggerId === null || !editable
          ? {}
          : {
              onRemove: () =>
                write((current) => {
                  const removed = removeBotTriggerEdit(current.triggers, [], target, "");
                  return "conflict" in removed
                    ? removed
                    : removeNewBotTrigger({ ...current, triggers: removed.triggers }, opened.id);
                }),
            })}
      />
    </SettingsPage>
  );
}
