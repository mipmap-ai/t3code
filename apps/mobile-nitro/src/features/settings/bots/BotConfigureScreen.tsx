import {
  botHostKey,
  createBotConfigurationDraft,
  reviewBotConfiguration,
  sharedBotValues,
  type BotConfigurationDraft,
  type SharedBotField,
} from "@t3tools/client-runtime/bot-configuration";
import { msg, part, plural } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../../ui/Grouped.tsx";
import { Icon } from "../../../ui/Icon.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { ConfirmRow, Note, SettingsPage } from "../controls.tsx";
import {
  BOT_CONFIGURE_FIELDS,
  PREVIEW_IDS,
  botFieldLabel,
  botFieldSummary,
  botFieldValueText,
  freezeBotReview,
  hasBotConfigurationEdits,
  initialBotSelection,
  toggleBotSelection,
  unavailableBotSelection,
} from "./botConfigure.logic.ts";
import { BotValueRow, botConfigureIds, botHostBlockText } from "./BotConfigureParts.tsx";
import {
  setBotConfigureSession,
  useBotConfigureSaved,
  useBotConfigureSession,
} from "./botConfigureSession.ts";
import { useBotConfiguration } from "./botConfigureState.ts";
import type { BotsNavigation } from "./botNavigation.ts";

/**
 * Shared fields of one logical Bot across the installations the user picks. Values and link
 * choices are staged here, checked on Review, and only sent from there.
 */
export function BotConfigureScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<BotsNavigation>();
  const { logicalBotId, environmentId } = useRoute().params as SettingsRoutes["BotConfigure"];
  const { row, hosts, loading, labelOf, list, modelLabel } = useBotConfiguration(logicalBotId);
  const session = useBotConfigureSession(logicalBotId);
  const savedCount = useBotConfigureSaved(logicalBotId);

  if (row === undefined && session === null) {
    return (
      <SettingsPage>
        <Note {...(loading.size > 0 ? {} : { tone: "danger" as const })}>
          {loading.size > 0
            ? m(msg("Loading Bots…"))
            : m(msg("This Bot was deleted or is no longer available."))}
        </Note>
      </SettingsPage>
    );
  }

  const draft: BotConfigurationDraft =
    session?.draft ?? createBotConfigurationDraft(hosts, initialBotSelection(hosts, environmentId));
  const edited = hasBotConfigurationEdits(draft);
  const saveStarted = session !== null && (session.saving || session.progress !== null);
  const persist = (next: BotConfigurationDraft) =>
    setBotConfigureSession(logicalBotId, {
      draft: next,
      frozen: null,
      progress: null,
      saving: false,
      failure: null,
    });
  const selectedHosts = hosts.filter((host) => draft.selected.includes(botHostKey(host)));
  const visibleKeys = new Set(hosts.map(botHostKey));
  // Kept selected after a review so it blocks until the user drops it or brings it back in view.
  const outOfView = draft.selected.filter((key) => !visibleKeys.has(key));
  const unavailable = edited ? unavailableBotSelection(draft, hosts) : [];
  const firstSelected = selectedHosts[0];
  const preview = edited ? reviewBotConfiguration(draft, hosts, PREVIEW_IDS) : null;
  const affected = preview?.hosts.length ?? 0;
  const outside = preview?.hosts.filter((host) => host.outsideSelection).map((host) => host.key);

  const openField = (field: SharedBotField) => {
    if (session === null) persist(draft);
    navigation.push("BotConfigureField", { logicalBotId, field });
  };
  const openReview = () => {
    if (saveStarted) {
      navigation.push("BotConfigureReview", { logicalBotId });
      return;
    }
    setBotConfigureSession(logicalBotId, {
      draft,
      frozen: freezeBotReview(draft, hosts, botConfigureIds),
      progress: null,
      saving: false,
      failure: null,
    });
    navigation.push("BotConfigureReview", { logicalBotId });
  };

  return (
    <SettingsPage>
      {row === undefined ? (
        <Note tone="danger">
          {m(msg("This Bot is no longer available. Review or discard your changes."))}
        </Note>
      ) : null}
      {savedCount !== null && session === null ? (
        <Note>
          {m(
            msg`${plural(
              { count: savedCount },
              {
                one: part`Saved to ${{ count: savedCount }} environment.`,
                other: part`Saved to ${{ count: savedCount }} environments.`,
              },
            )}`,
          )}
        </Note>
      ) : null}
      {saveStarted ? (
        <Note tone="danger">
          {m(msg("A save is in progress or was interrupted. Finish it before editing again."))}
        </Note>
      ) : null}

      <GroupedSection
        title={m(
          msg`Editing ${{ selected: draft.selected.length }} of ${{ total: hosts.length + outOfView.length }} environments`,
        )}
        {...(unavailable.length > 0
          ? {
              footer: m(
                msg`${{ hosts: list(unavailable.map(labelOf)) }} cannot be saved from here. Show it in Settings, reconnect it, or remove it from this edit.`,
              ),
            }
          : edited
            ? { footer: m(msg("Review or discard your changes before changing environments.")) }
            : {})}
      >
        {hosts.map((host) => {
          const key = botHostKey(host);
          const selected = draft.selected.includes(key);
          const block = botHostBlockText(host, m);
          const toggled = toggleBotSelection(draft, hosts, key);
          return (
            <GroupedRow
              key={key}
              title={labelOf(key)}
              {...(block === null ? {} : { subtitle: block })}
              accessory={
                selected ? (
                  <Icon name="checkmark" size={17} color={theme.primaryText} />
                ) : (
                  <View layout={{ width: 17 }} />
                )
              }
              disabled={saveStarted || toggled === null}
              onPress={() => {
                if (toggled !== null) persist(toggled);
              }}
            />
          );
        })}
        {outOfView.map((key) => {
          const toggled = toggleBotSelection(draft, hosts, key);
          return (
            <GroupedRow
              key={key}
              title={labelOf(key)}
              subtitle={m(msg("Not in this view, or this Bot was removed"))}
              accessory={<Icon name="checkmark" size={17} color={theme.primaryText} />}
              disabled={saveStarted || toggled === null}
              onPress={() => {
                if (toggled !== null) persist(toggled);
              }}
            />
          );
        })}
      </GroupedSection>

      {selectedHosts.length === 0 ? (
        <Note>{m(msg("No environment can be edited from here right now."))}</Note>
      ) : (
        <GroupedSection title={m(msg("Shared settings"))}>
          {BOT_CONFIGURE_FIELDS.map((field) => {
            const edit = draft.edits[field];
            const summary = botFieldSummary(hosts, draft.selected, field);
            const text = (value: unknown, host = firstSelected) =>
              botFieldValueText(field, value, m, (model) => modelLabel(host, model));
            const value =
              edit !== undefined
                ? text(edit.value)
                : summary.differs
                  ? m(msg({ context: "Bot field differs across environments" })`Mixed values`)
                  : text(summary.value);
            const differences = summary.differs
              ? summary.values
                  .map(
                    ({ value: entry, keys }) =>
                      `${list(keys.map(labelOf))}: ${text(
                        entry,
                        hosts.find((host) => keys.includes(botHostKey(host))),
                      )}`,
                  )
                  .join("\n")
              : null;
            const linkNote =
              summary.link === "linked" && summary.linkedKeys.length > 1
                ? m(msg`Linked across ${{ count: summary.linkedKeys.length }} environments`)
                : summary.link === "partial"
                  ? m(msg("Different links"))
                  : selectedHosts.length > 1
                    ? m(msg({ context: "Bot field is not linked" })`Independent`)
                    : null;
            return (
              <BotValueRow
                key={field}
                title={botFieldLabel(field, m)}
                value={value}
                note={
                  edit !== undefined
                    ? m(msg("Edited · not saved"))
                    : [differences, linkNote].filter((line) => line !== null).join("\n") || null
                }
                {...(edit !== undefined ? { noteColor: theme.primaryText } : {})}
                marked={edit !== undefined}
                chevron
                disabled={saveStarted}
                onPress={() => openField(field)}
              />
            );
          })}
        </GroupedSection>
      )}

      {preview === null ? null : (
        <GroupedSection
          footer={
            outside !== undefined && outside.length > 0
              ? m(
                  msg`Also changes ${{ hosts: list(outside.map(labelOf)) }}, outside your selection.`,
                )
              : m(
                  msg`${plural(
                    { count: affected },
                    {
                      one: part`${{ count: affected }} environment affected`,
                      other: part`${{ count: affected }} environments affected`,
                    },
                  )}`,
                )
          }
        >
          <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
            <Button
              label={saveStarted ? m(msg("Continue save")) : m(msg("Review changes"))}
              tone="primary"
              fullWidth
              onPress={openReview}
            />
          </View>
          {saveStarted ? null : (
            <ConfirmRow
              icon="xmark"
              title={m(msg("Discard changes"))}
              confirmTitle={m(msg("Discard all staged changes?"))}
              destructive
              onConfirm={() => setBotConfigureSession(logicalBotId, null)}
            />
          )}
        </GroupedSection>
      )}
      <GroupedSection
        title={m(msg("On each environment"))}
        footer={m(
          msg(
            "Projects, skills, MCP tools, cloud mode, avatars and triggers stay on each environment.",
          ),
        )}
      >
        {hosts.map((host) => (
          <GroupedRow
            key={botHostKey(host)}
            icon="slider.horizontal.3"
            title={m(msg`Edit on ${{ host: labelOf(botHostKey(host)) }}`)}
            subtitle={sharedBotValues(host.bot).name}
            chevron
            onPress={() =>
              navigation.push("ScheduledTask", {
                environmentId: host.environmentId,
                taskId: null,
                botAction: "edit",
                botId: host.bot.id,
              })
            }
          />
        ))}
      </GroupedSection>
    </SettingsPage>
  );
}
