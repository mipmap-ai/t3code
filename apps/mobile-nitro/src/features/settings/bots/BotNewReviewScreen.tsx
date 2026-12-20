import { botMutationView } from "@t3tools/client-runtime/bot-mutations";
import { computeBotTriggerDraftPreview } from "@t3tools/client-runtime/bot-trigger-preview";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg, part, plural } from "gt-i18n";
import { useState, useSyncExternalStore } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { showAlert } from "../../../ui/uikit.ts";
import { buildModelOptions, findModelOption } from "../../modelPicker/modelOptions.ts";
import { Note, SettingsPage } from "../controls.tsx";
import { BotValueRow } from "./BotConfigureParts.tsx";
import { botChangeRunNotice, botChangeToneColor } from "./BotChangeScreen.tsx";
import {
  applyNewBotProgress,
  botChangeSettled,
  botTriggerPreviewCopy,
  newBotCreatedRevision,
  newBotIssues,
  newBotRequest,
  newBotTriggerForHost,
  newBotTriggersFor,
  newBotTriggerTitles,
  pendingNewBotHosts,
  sharedTimeZone,
} from "./botChanges.logic.ts";
import { discardBotChange, readBotChange, submitBotChange } from "./botChanges.ts";
import { newBotIssueText } from "./BotNewScreen.tsx";
import {
  dropNewBotDraft,
  linkPlanToDraft,
  plansForDraft,
  updateNewBotDraft,
  useNewBotDraft,
  useNewBotHosts,
} from "./botNewState.ts";
import type { BotsNavigation } from "./botNavigation.ts";

/**
 * Exactly what Create sends: each destination's own settings and each trigger with a scheduler
 * preview in that destination's time zone. No event is sent and nothing runs from here.
 */
export function BotNewReviewScreen() {
  const m = useMessages();
  const locale = useLocale();
  const theme = useTheme();
  const navigation = useNavigation<BotsNavigation>();
  const { draftKey } = useRoute().params as SettingsRoutes["BotNewReview"];
  const draft = useNewBotDraft(draftKey);
  const { candidates, contexts, destinations } = useNewBotHosts();
  const nowMs = Date.parse(
    `${useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot)}:00.000Z`,
  );
  const [saving, setSaving] = useState(false);

  if (draft === null) {
    return (
      <SettingsPage>
        <Note>{m(msg("There are no changes to review."))}</Note>
      </SettingsPage>
    );
  }
  const labelOf = (environmentId: EnvironmentId) =>
    candidates.find((entry) => entry.environmentId === environmentId)?.label ?? environmentId;
  const pending = pendingNewBotHosts(draft);
  const issues = newBotIssues(draft, contexts, { nowMs, resolve: m });
  const zones = pending.map((host) => contexts.get(host.environmentId)?.timeZone);
  const zone = sharedTimeZone(zones);
  const titles = newBotTriggerTitles(draft, { nowMs, timeZone: zone, locale, resolve: m });
  const mixedZones =
    pending.length > 1 && zone === undefined && draft.triggers.some((t) => t.mode === "fixed");

  const create = async () => {
    const built = newBotRequest(draft, titles, contexts);
    if (built === null || saving) return;
    // An earlier attempt still sending could make the same Bot or trigger twice.
    const unsettled = plansForDraft(draftKey).some((planId) => {
      const older = readBotChange(planId);
      return older !== null && !botChangeSettled(botMutationView(older.progress, destinations));
    });
    if (unsettled) {
      void showAlert(
        m(msg("Review")),
        m(msg("An earlier save still has steps waiting. Retry or finish those first.")),
      );
      return;
    }
    setSaving(true);
    const run = await submitBotChange({
      request: built.request,
      origins: built.origins,
      label: draft.name.trim(),
      destinations,
    });
    setSaving(false);
    if (run.kind === "issues") {
      void showAlert(
        m(msg("Review")),
        run.issues.map((issue) => newBotIssueText({ kind: "plan", issue }, labelOf, m)).join("\n"),
      );
      return;
    }
    if (run.kind === "busy") return;
    if (run.kind === "storage" && run.change === null) {
      void showAlert(m(msg("Not sent")), botChangeRunNotice(run, m));
      return;
    }
    const { change } = run;
    if (change === null) return;
    // The correction is written, so earlier attempts with nothing left to send can go.
    for (const planId of plansForDraft(draftKey)) {
      const older = readBotChange(planId);
      if (older !== null && botChangeSettled(botMutationView(older.progress, destinations)))
        void discardBotChange(planId);
    }
    if (run.kind === "ran" && run.view.complete) dropNewBotDraft(draftKey);
    else {
      linkPlanToDraft(change.planId, draftKey);
      updateNewBotDraft(draftKey, (current) => applyNewBotProgress(current, change));
    }
    navigation.pop(2);
    navigation.push("BotChange", { planId: change.planId });
  };

  return (
    <SettingsPage>
      <Note>
        {m(
          msg(
            "Check each environment’s settings and when its triggers would run. Previews use each environment’s own schedule rules. Nothing runs from here.",
          ),
        )}
      </Note>
      {draft.created.length > 0 ? (
        <Note>
          {m(
            msg`Already created on ${{
              hosts: draft.created.map((entry) => labelOf(entry.environmentId)).join(", "),
            }}; not sent again.`,
          )}
        </Note>
      ) : null}
      {mixedZones ? (
        <Note>
          {m(
            msg`These environments are in different time zones: ${{
              zones: pending
                .map(
                  (host) =>
                    `${labelOf(host.environmentId)} (${
                      scheduleTimeZoneLabel(contexts.get(host.environmentId)?.timeZone) ??
                      m(msg("unknown"))
                    })`,
                )
                .join(", "),
            }}. Fixed times run in each environment’s own zone.`,
          )}
        </Note>
      ) : null}

      <GroupedSection title={m(msg("Shared"))}>
        <BotValueRow title={m(msg("Name"))} value={draft.name.trim()} />
        <BotValueRow title={m(msg("Standing instructions"))} value={draft.instructions.trim()} />
        <BotValueRow
          title={m(msg("Availability"))}
          value={draft.enabled ? m(msg("Enabled")) : m(msg("Paused"))}
        />
      </GroupedSection>

      {pending.map((host) => {
        const candidate = candidates.find((entry) => entry.environmentId === host.environmentId);
        const context = contexts.get(host.environmentId);
        const project = candidate?.projects.find((entry) => entry.id === host.projectId);
        const options = buildModelOptions(
          candidate?.config ?? null,
          host.modelSelection,
          host.projectId,
        );
        const model =
          findModelOption(candidate?.config ?? null, options, host.modelSelection)?.label ??
          host.modelSelection?.model ??
          "–";
        const owed = newBotTriggersFor(draft, host.environmentId);
        const isCreated = newBotCreatedRevision(draft, host.environmentId) !== undefined;
        return (
          <GroupedSection key={host.environmentId} title={labelOf(host.environmentId)}>
            {isCreated ? (
              <BotValueRow
                title={m(msg("Bot"))}
                value={m(msg("Already created · only missing triggers are added"))}
              />
            ) : (
              <>
                <BotValueRow title={m(msg("Project"))} value={project?.title ?? "–"} />
                <BotValueRow title={m(msg("Model"))} value={model} />
              </>
            )}
            <BotValueRow
              title={m(msg("Run mode"))}
              value={
                host.cloudMode === "local"
                  ? m(msg("Local"))
                  : host.cloudMode === "pinned"
                    ? m(msg("Cloud · this environment only"))
                    : m(msg("Cloud · any eligible environment"))
              }
            />
            {owed.map((trigger) => {
              const preview = computeBotTriggerDraftPreview(
                newBotTriggerForHost(draft, trigger, host.environmentId),
                {
                  nowMs,
                  bot: {
                    enabled: draft.enabled,
                    ...(host.cloudMode === "local" ? {} : { cloudMode: host.cloudMode }),
                  },
                  hostTimeZone: context?.timeZone,
                  webhookPolicyBlock: context?.webhookDenial,
                  count: 3,
                },
              );
              const copy = botTriggerPreviewCopy(preview, {
                nowMs,
                locale,
                hostTimeZone: context?.timeZone,
                resolve: m,
              });
              return (
                <View
                  key={trigger.id}
                  layout={{
                    gap: 4,
                    paddingLeft: 18,
                    paddingRight: 18,
                    paddingTop: 10,
                    paddingBottom: 10,
                  }}
                >
                  <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
                    {titles.get(trigger.id) ?? m(msg("Trigger"))}
                  </Text>
                  <Text
                    fontSize={14}
                    color={botChangeToneColor(theme, copy.tone)}
                    numberOfLines={0}
                  >
                    {copy.state}
                  </Text>
                  {copy.slots.length > 0 ? (
                    <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                      {copy.slots.join(" · ")}
                    </Text>
                  ) : null}
                  <Text fontSize={13} color={theme.muted} numberOfLines={0}>
                    {[copy.dispatch, ...copy.notes].join(" ")}
                  </Text>
                </View>
              );
            })}
            {owed.length === 0 ? (
              <BotValueRow title={m(msg("Triggers"))} value={m(msg("On demand only"))} />
            ) : null}
          </GroupedSection>
        );
      })}

      {[...new Set(issues.map((issue) => newBotIssueText(issue, labelOf, m)))].map((text) => (
        <Note key={text} tone="danger">
          {text}
        </Note>
      ))}
      <View layout={{ paddingLeft: 4, paddingRight: 4 }}>
        <Button
          label={
            saving
              ? m(msg("Saving…"))
              : pending.every(
                    (host) => newBotCreatedRevision(draft, host.environmentId) !== undefined,
                  )
                ? m(
                    msg`${plural(
                      { count: pending.length },
                      {
                        one: part`Add triggers on ${{ count: pending.length }} environment`,
                        other: part`Add triggers on ${{ count: pending.length }} environments`,
                      },
                    )}`,
                  )
                : m(
                    msg`${plural(
                      { count: pending.length },
                      {
                        one: part`Create on ${{ count: pending.length }} environment`,
                        other: part`Create on ${{ count: pending.length }} environments`,
                      },
                    )}`,
                  )
          }
          tone="primary"
          fullWidth
          disabled={saving || issues.length > 0}
          onPress={() => void create()}
        />
      </View>
    </SettingsPage>
  );
}
