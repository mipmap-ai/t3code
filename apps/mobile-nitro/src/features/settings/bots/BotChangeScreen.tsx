import { useAtomValue } from "@effect/atom-react";
import {
  botMutationView,
  type BotMutationDestination,
} from "@t3tools/client-runtime/bot-mutations";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { type ColorValue, Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useMessages } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { environmentPresentations } from "../../../state/environments.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../../ui/Grouped.tsx";
import type { Theme } from "../../../ui/theme.ts";
import { useTheme } from "../../../ui/theme.ts";
import { ActionRow, ConfirmRow, Note, SettingsPage, TextBlock } from "../controls.tsx";
import { showAlert } from "../../../ui/uikit.ts";
import {
  botChangeInScope,
  botRemovalRequest,
  type BotInstallationRef,
  botChangeSettled,
  botChangeStepRows,
  botChangeSummary,
  newBotDraftFromRefused,
  refusedCreateHosts,
  type BotChangeTone,
} from "./botChanges.logic.ts";
import {
  discardBotChange,
  retryBotChange,
  submitBotChange,
  useBotChange,
  useBotChangeHosts,
  useBotChanges,
  type BotChangeRun,
} from "./botChanges.ts";
import { useBotFleet } from "./botFleetState.ts";
import {
  createNewBotDraft,
  draftForPlan,
  linkPlanToDraft,
  updateNewBotDraft,
} from "./botNewState.ts";
import type { BotsNavigation } from "./botNavigation.ts";

export function botChangeToneColor(theme: Theme, tone: BotChangeTone): ColorValue {
  switch (tone) {
    case "done":
      return theme.done;
    case "waiting":
      return theme.warning;
    case "danger":
      return theme.danger;
    case "muted":
      return theme.secondary;
  }
}

/** What a run did, in one sentence for an alert or a note. */
export function botChangeRunNotice(run: BotChangeRun, resolve: MessageResolver): string {
  switch (run.kind) {
    case "busy":
      return resolve(msg("This change is already being saved."));
    case "issues":
      return resolve(msg("This change could not be prepared. Review it and try again."));
    case "storage":
      return run.change === null
        ? resolve(msg("This device could not save the change, so nothing was sent."))
        : resolve(
            msg(
              "This device could not save its progress, so the remaining steps were not sent. Retry when storage is available.",
            ),
          );
    case "ran":
      return run.view.complete
        ? resolve(msg("Saved on every environment."))
        : run.view.needsReview
          ? resolve(msg("Some steps were not saved. Review them below."))
          : run.view.retryable || run.view.waiting
            ? resolve(msg("Some steps are still waiting. Retry when they can be sent."))
            : "";
  }
}

/**
 * Confirms, then removes exactly the given installations, each by its revision; anything newer on
 * a host conflicts instead of being deleted. Progress opens so waiting steps can be retried.
 */
export async function confirmBotRemoval(input: {
  readonly navigation: BotsNavigation;
  readonly resolve: MessageResolver;
  readonly logicalBotId: string;
  readonly name: string;
  readonly installations: readonly BotInstallationRef[];
  readonly labels: readonly string[];
  readonly destinations: readonly BotMutationDestination[];
  /** Installations of this Bot that stay, named so the scope of the removal is explicit. */
  readonly keeping: readonly string[];
}): Promise<void> {
  const { resolve } = input;
  const everywhere = input.installations.length > 1;
  const hosts = input.labels.join(", ");
  const choice = await showAlert(
    everywhere
      ? resolve(
          msg`Remove “${{ name: input.name }}” from ${{ count: input.installations.length }} environments?`,
        )
      : resolve(msg`Remove “${{ name: input.name }}” from ${{ host: hosts }}?`),
    [
      resolve(msg`It and its triggers are removed from ${{ hosts }}. This cannot be undone.`),
      input.keeping.length > 0
        ? resolve(msg`${{ hosts: input.keeping.join(", ") }} keep their copies.`)
        : null,
    ]
      .filter((line) => line !== null)
      .join(" "),
    [
      { title: resolve(msg("Cancel")), style: "cancel" },
      {
        title: everywhere ? resolve(msg("Remove from all")) : resolve(msg("Remove installation")),
        style: "destructive",
      },
    ],
  );
  if (choice !== 1) return;
  const run = await submitBotChange({
    request: botRemovalRequest(input.logicalBotId, input.installations),
    label: input.name,
    destinations: input.destinations,
  });
  const opened = run.kind === "ran" || run.kind === "storage" ? run.change : null;
  if (opened !== null) {
    input.navigation.push("BotChange", { planId: opened.planId });
    return;
  }
  if (run.kind !== "busy")
    void showAlert(resolve(msg("Not removed")), botChangeRunNotice(run, resolve));
}

function useEnvironmentLabel() {
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  return (environmentId: EnvironmentId) =>
    presentations.get(environmentId)?.entry.target.label ?? m(msg("Removed environment"));
}

/**
 * One reviewed change: every destination and step with its saved, refused or waiting state.
 * Retry resends only unanswered steps with their own operations, after fresh scope and permission
 * checks; refused steps are corrected without recreating what was saved.
 */
export function BotChangeScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<BotsNavigation>();
  const { planId } = useRoute().params as SettingsRoutes["BotChange"];
  const { change, finished, running } = useBotChange(planId);
  const { environments } = useBotFleet();
  const labelOf = useEnvironmentLabel();
  const scope = new Set(environments.map((entry) => entry.environmentId));
  const planned = change?.progress.plan.hosts ?? [];
  const hosts = useBotChangeHosts(
    planned.map((host) => host.environmentId).filter((id) => scope.has(id)),
  );
  const [notice, setNotice] = useState<string | null>(null);

  if (change === null) {
    return (
      <SettingsPage>
        <Note>{m(msg("This change was saved or discarded."))}</Note>
      </SettingsPage>
    );
  }
  const destinations = hosts.map((host) => host.destination);
  const view = botMutationView(change.progress, destinations);
  const refusedCreates = new Set(refusedCreateHosts(change.progress));
  const uncertain = view.hosts.some((host) =>
    host.steps.some((step) => step.state.kind === "uncertain"),
  );

  const retry = async () => {
    const run = await retryBotChange(planId, destinations);
    setNotice(botChangeRunNotice(run, m) || null);
  };
  const correctCreate = () => {
    let key = draftForPlan(planId);
    if (key === null) {
      const seed = newBotDraftFromRefused(change.progress, "");
      if (seed === null) return;
      const { key: _key, ...rest } = seed;
      key = createNewBotDraft(rest);
      linkPlanToDraft(planId, key);
    } else {
      // Only refused destinations are planned again; one still waiting keeps its own step.
      updateNewBotDraft(key, (draft) => ({
        ...draft,
        hosts: draft.hosts.filter(
          (host) =>
            refusedCreates.has(host.environmentId) || draft.created.includes(host.environmentId),
        ),
      }));
    }
    navigation.push("BotNew", { draftKey: key });
  };

  return (
    <SettingsPage>
      <Note>{change.label}</Note>
      {finished ? <Note>{m(msg("Saved on every environment."))}</Note> : null}
      {notice !== null && !finished ? <Note>{notice}</Note> : null}
      {change.progress.plan.hosts.map((host, index) => {
        const label = labelOf(host.environmentId);
        if (!scope.has(host.environmentId))
          return (
            <GroupedSection key={host.environmentId} title={label}>
              <TextBlock
                lines={[
                  m(
                    msg(
                      "Outside the selected environments. Widen the Settings scope to see or retry it.",
                    ),
                  ),
                ]}
              />
            </GroupedSection>
          );
        const steps = view.hosts[index]?.steps ?? [];
        const catalog = hosts.find(
          (entry) => entry.destination.environmentId === host.environmentId,
        )?.catalog;
        const titles = new Map(
          (catalog?.tasks ?? []).map((task) => [task.id as string, task.title]),
        );
        const rows = botChangeStepRows(host, steps, titles, m);
        const parentRefused = refusedCreates.has(host.environmentId);
        const triggerRefused =
          !parentRefused &&
          rows.some(
            (row) =>
              row.state.kind === "conflict" ||
              row.state.kind === "rejected" ||
              row.state.kind === "blocked",
          ) &&
          host.steps.every((step) => step.step.type !== "deleteBot");
        return (
          <GroupedSection key={host.environmentId} title={label}>
            {rows.map((row) => (
              <View
                key={row.key}
                layout={{
                  gap: 3,
                  paddingLeft: 18,
                  paddingRight: 18,
                  paddingTop: 10,
                  paddingBottom: 10,
                }}
              >
                <Text fontSize={16} color={theme.foreground} numberOfLines={0}>
                  {row.title}
                </Text>
                <Text fontSize={14} color={botChangeToneColor(theme, row.tone)} numberOfLines={0}>
                  {row.text}
                </Text>
              </View>
            ))}
            {parentRefused && !finished ? (
              <ActionRow
                icon="pencil"
                title={m(msg`Edit and create on ${{ host: label }}`)}
                onPress={correctCreate}
              />
            ) : null}
            {triggerRefused && !finished ? (
              <ActionRow
                icon="pencil"
                title={m(msg("Open this Bot’s triggers"))}
                onPress={() =>
                  navigation.push("ScheduledTask", {
                    environmentId: host.environmentId,
                    taskId: null,
                    botAction: "edit",
                    botId: host.botId,
                  })
                }
              />
            ) : null}
          </GroupedSection>
        );
      })}

      {finished ? (
        <View layout={{ paddingLeft: 4, paddingRight: 4 }}>
          <Button
            label={m(msg("Done"))}
            tone="primary"
            fullWidth
            onPress={() => {
              void discardBotChange(planId);
              navigation.goBack();
            }}
          />
        </View>
      ) : (
        <>
          {view.retryable || running ? (
            <View layout={{ paddingLeft: 4, paddingRight: 4 }}>
              <Button
                label={running ? m(msg("Saving…")) : m(msg("Retry unsent steps"))}
                tone="primary"
                fullWidth
                disabled={running}
                onPress={() => void retry()}
              />
            </View>
          ) : view.waiting ? (
            <Note>{m(msg("The remaining steps wait until their environment can take them."))}</Note>
          ) : null}
          <GroupedSection
            footer={
              uncertain
                ? m(
                    msg(
                      "Some steps were sent without an answer and may already be saved. Retry first to find out.",
                    ),
                  )
                : m(msg("Saved steps stay saved. Steps not sent yet will not be sent."))
            }
          >
            <ConfirmRow
              icon="trash"
              title={
                botChangeSettled(view)
                  ? m(msg("Dismiss"))
                  : m(msg("Forget this change on this device"))
              }
              confirmTitle={m(msg("Tap again to forget it"))}
              destructive={!botChangeSettled(view)}
              disabled={running}
              onConfirm={() => {
                void discardBotChange(planId);
                navigation.goBack();
              }}
            />
          </GroupedSection>
        </>
      )}
    </SettingsPage>
  );
}

/** Unfinished changes touching the Settings scope; each opens its progress. Nothing sends here. */
export function BotChangesSection() {
  const m = useMessages();
  const navigation = useNavigation<BotsNavigation>();
  const changes = useBotChanges();
  const { environments } = useBotFleet();
  const scope = new Set(environments.map((entry) => entry.environmentId));
  const listed = [...changes.values()]
    .filter((change) => botChangeInScope(change, scope))
    .toSorted((left, right) => right.createdAt - left.createdAt);
  if (listed.length === 0) return null;
  return (
    <GroupedSection
      title={m(msg("Unfinished changes"))}
      footer={m(msg("Saved on this device. Nothing is sent until you retry."))}
    >
      {listed.map((change) => (
        <GroupedRow
          key={change.planId}
          icon="arrow.triangle.2.circlepath"
          title={change.label}
          subtitle={botChangeSummary(botMutationView(change.progress, []), m)}
          chevron
          onPress={() => navigation.push("BotChange", { planId: change.planId })}
        />
      ))}
    </GroupedSection>
  );
}
