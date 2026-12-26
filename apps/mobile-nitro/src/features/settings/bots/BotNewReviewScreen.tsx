import { botMutationView } from "@t3tools/client-runtime/bot-mutations";
import { computeBotTriggerDraftPreview } from "@t3tools/client-runtime/bot-trigger-preview";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { scheduleTimeZoneLabel } from "@t3tools/client-runtime/scheduled-task-time-zone";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg, part, plural } from "gt-i18n";
import { useSyncExternalStore } from "react";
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
  saveDraftOnce,
  sharedTimeZone,
} from "./botChanges.logic.ts";
import { readBotChange, submitBotChange } from "./botChanges.ts";
import { newBotIssueText } from "./BotNewScreen.tsx";
import {
  dropNewBotDraft,
  linkPlanToDraft,
  newBotDraftSaves,
  plansForDraft,
  readNewBotDraft,
  updateNewBotDraft,
  useNewBotDraft,
  useNewBotDraftSaving,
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
  const saving = useNewBotDraftSaving(draftKey);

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
    const unsentEarlier = () =>
      void showAlert(
        m(msg("Review")),
        m(msg("An earlier save still has steps waiting. Retry or finish those first.")),
      );
    // Held per draft from the tap until the plan is linked, so a second tap or a reopened Review
    // reads this plan instead of planning fresh trigger IDs.
    const run = await saveDraftOnce(
      newBotDraftSaves,
      draftKey,
      async () => {
        // Send only the draft this screen shows; a save that moved it on renders first.
        if (readNewBotDraft(draftKey) !== draft) return null;
        const built = newBotRequest(draft, titles, contexts);
        if (built === null) return null;
        const earlier = plansForDraft(draftKey).flatMap((planId) => {
          const older = readBotChange(planId);
          return older === null ? [] : [older];
        });
        // An earlier attempt still sending could make the same Bot or trigger twice.
        if (
          earlier.some((older) => !botChangeSettled(botMutationView(older.progress, destinations)))
        )
          return { kind: "busy" } as const;
        return submitBotChange({
          request: built.request,
          origins: built.origins,
          label: draft.name.trim(),
          destinations,
          supersedes: earlier,
        });
      },
      (outcome) => {
        if (outcome === null || (outcome.kind !== "ran" && outcome.kind !== "storage")) return;
        const { change } = outcome;
        if (change === null) return;
        if (outcome.kind === "ran" && outcome.view.complete) dropNewBotDraft(draftKey);
        else {
          linkPlanToDraft(change.planId, draftKey);
          updateNewBotDraft(draftKey, (current) => applyNewBotProgress(current, change));
        }
      },
    );
    if (run === null) return;
    if (run.kind === "issues") {
      void showAlert(
        m(msg("Review")),
        run.issues.map((issue) => newBotIssueText({ kind: "plan", issue }, labelOf, m)).join("\n"),
      );
      return;
    }
    if (run.kind === "busy") {
      unsentEarlier();
      return;
    }
    if (run.kind === "storage" && run.change === null) {
      void showAlert(m(msg("Not sent")), botChangeRunNotice(run, m));
      return;
    }
    const { change } = run;
    // The user may have left, or reopened Review on top, by the time the save answers.
    if (change === null || !navigation.isFocused()) return;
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
                {host.fallbackModelSelection ? (
                  <BotValueRow
                    title={m(msg("Fallback model"))}
                    value={
                      findModelOption(
                        candidate?.config ?? null,
                        buildModelOptions(
                          candidate?.config ?? null,
                          host.fallbackModelSelection,
                          host.projectId,
                        ),
                        host.fallbackModelSelection,
                      )?.label ?? host.fallbackModelSelection.model
                    }
                  />
                ) : null}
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
              const timed = trigger.mode !== "event" && trigger.mode !== "webhook";
              const preview = computeBotTriggerDraftPreview(
                newBotTriggerForHost(draft, trigger, host.environmentId),
                {
                  nowMs,
                  bot: {
                    enabled: draft.enabled || timed,
                    ...(host.cloudMode === "local" ? {} : { cloudMode: host.cloudMode }),
                  },
                  hostTimeZone: context?.timeZone,
                  webhookPolicyBlock: context?.webhookDenial,
                  count: 3,
                },
              );
              const copy = botTriggerPreviewCopy(preview, {
                mode: trigger.mode,
                nowMs,
                locale,
                hostTimeZone: context?.timeZone,
                resolve: m,
              });
              const pausedPreview = !draft.enabled && copy.slots.length > 0;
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
                    color={botChangeToneColor(theme, pausedPreview ? "muted" : copy.tone)}
                    numberOfLines={0}
                  >
                    {pausedPreview ? m(msg("Paused · estimated times if enabled now")) : copy.state}
                  </Text>
                  {copy.slots.length > 0 ? (
                    <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                      {[preview.timeZone?.id ?? context?.timeZone, ...copy.slots]
                        .filter(Boolean)
                        .join(" · ")}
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
