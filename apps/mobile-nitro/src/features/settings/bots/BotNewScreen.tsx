import { botCloudModeLabels } from "@t3tools/client-runtime/bot-editor";
import {
  computeBotTriggerForecast,
  createEmptyBotTriggerDraft,
  type BotTriggerDraft,
} from "@t3tools/client-runtime/bot-trigger-draft";
import { minuteTick } from "@t3tools/client-runtime/clock";
import type { EnvironmentId } from "@t3tools/contracts";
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
import { ActionRow, FieldRow, Note, SettingsPage, ToggleRow } from "../controls.tsx";
import { BotMenuRow, BotValueRow } from "./BotConfigureParts.tsx";
import {
  newBotIssues,
  newBotTriggerTitles,
  pendingNewBotHosts,
  sharedTimeZone,
  type NewBotCloudMode,
  type NewBotDraft,
  type NewBotHostDraft,
  type NewBotIssue,
} from "./botChanges.logic.ts";
import {
  defaultNewBotHost,
  dropNewBotDraft,
  isNewBotDraftEmpty,
  isNewBotDraftSubmitted,
  readNewBotDraft,
  updateNewBotDraft,
  useNewBotDraft,
  useNewBotHosts,
  type NewBotCandidate,
  type NewBotHostStatus,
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
        // A submitted draft stays for corrections until its change finishes or is discarded.
        if (leavingRef.current || current === null || isNewBotDraftSubmitted(draftKey)) return;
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
  const created = new Set(draft.created);
  const chosen = new Set(draft.hosts.map((host) => host.environmentId));
  const labelOf = (environmentId: EnvironmentId) =>
    candidates.find((entry) => entry.environmentId === environmentId)?.label ?? environmentId;
  const pending = pendingNewBotHosts(draft);
  const blocking = newBotIssues(draft, contexts, { nowMs, resolve: m }).filter(
    (issue) => issue.kind === "name" || issue.kind === "instructions" || issue.kind === "hosts",
  );
  const zone = sharedTimeZone(pending.map((host) => contexts.get(host.environmentId)?.timeZone));
  const titles = newBotTriggerTitles(draft, { nowMs, timeZone: zone, locale, resolve: m });
  const toggleHost = (candidate: NewBotCandidate) =>
    updateNewBotDraft(draftKey, (current) => ({
      ...current,
      hosts: current.hosts.some((host) => host.environmentId === candidate.environmentId)
        ? current.hosts.filter((host) => host.environmentId !== candidate.environmentId)
        : [...current.hosts, defaultNewBotHost(candidate)],
    }));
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
            msg`Already created on ${{ hosts: draft.created.map(labelOf).join(", ") }}. Saving again only creates it on the other environments.`,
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

      {pending.map((host) => {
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
          return (
            <BotValueRow
              key={trigger.id}
              title={titles.get(trigger.id) ?? m(msg("Trigger"))}
              value={forecast.error ?? forecast.summary}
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
  const { contexts } = useNewBotHosts();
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
  const pending = pendingNewBotHosts(draft)
    .map((host) => contexts.get(host.environmentId))
    .filter((context) => context !== undefined);
  const write = (
    change: (
      triggers: readonly BotTriggerDraft[],
    ) =>
      | { readonly triggers: readonly BotTriggerDraft[] }
      | { readonly conflict: "removed" | "changed" },
  ) => {
    const current = readNewBotDraft(draftKey);
    const result = current === null ? { conflict: "removed" as const } : change(current.triggers);
    if ("conflict" in result) {
      void showAlert(m(msg("Trigger")), botTriggerConflictMessage(result.conflict, m)).then(() =>
        navigation.goBack(),
      );
      return;
    }
    updateNewBotDraft(draftKey, (latest) => ({ ...latest, triggers: result.triggers }));
    navigation.goBack();
  };
  return (
    <SettingsPage>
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
        disabled={false}
        onApply={(updated) => write((triggers) => commitBotTriggerEdit(triggers, target, updated))}
        onCancel={() => navigation.goBack()}
        {...(triggerId === null
          ? {}
          : {
              onRemove: () =>
                write((triggers) => {
                  const removed = removeBotTriggerEdit(triggers, [], target, "");
                  return "conflict" in removed ? removed : { triggers: removed.triggers };
                }),
            })}
      />
    </SettingsPage>
  );
}
