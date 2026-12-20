import {
  botHostKey,
  missingBotReviewHosts,
  type BotConfigurationReview,
  type SharedBotField,
} from "@t3tools/client-runtime/bot-configuration";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, part, plural } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { serverEnvironment } from "../../../state/server.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { ActionRow, ConfirmRow, Note, SettingsPage } from "../controls.tsx";
import {
  botFieldLabel,
  botFieldValueText,
  botRepairFooterText,
  botRepairStatusText,
  botRepairWait,
  botReviewIssueText,
  botSavePause,
  botSaveStates,
  botSaveStateText,
  botScopeIssueText,
  botUnseenNotice,
  deferredBotHostKeys,
  isBotReviewOutdated,
} from "./botConfigure.logic.ts";
import { BotValueRow, botConfigureIds } from "./BotConfigureParts.tsx";
import {
  botConfigureReviewAction,
  botConfigureSessionKey,
  discardBotConfigureSession,
  reviewBotConfigureAgain,
  runBotConfigureSave,
  useBotConfigureSession,
  type BotConfigureSend,
} from "./botConfigureSession.ts";
import { useBotConfiguration } from "./botConfigureState.ts";
import type { BotsNavigation } from "./botNavigation.ts";

const send: BotConfigureSend = async (patch) => {
  const result = await runAtomCommand(appAtomRegistry, serverEnvironment.patchBotConfig, {
    environmentId: patch.environmentId,
    input: patch.input,
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
};

/** Labels of every installation sharing `group` on `field` once the review is applied. */
function linkPeers(
  review: BotConfigurationReview,
  key: string,
  field: SharedBotField,
  group: string,
): string[] {
  const reviewed = new Map(review.hosts.map((host) => [host.key, host]));
  return [...review.baseLinks].flatMap(([other, links]) => {
    if (other === key) return [];
    const change = reviewed.get(other)?.links.find((link) => link.field === field);
    const after = change === undefined ? links[field] : (change.to ?? undefined);
    return after === group ? [other] : [];
  });
}

/**
 * Every installation the save writes, value by value and link by link, including those outside
 * the selection. Save sends exactly this plan; Retry resends only what has not been answered.
 */
export function BotConfigureReviewScreen() {
  const m = useMessages();
  const navigation = useNavigation<BotsNavigation>();
  const { logicalBotId } = useRoute().params as SettingsRoutes["BotConfigureReview"];
  const { hosts, labelOf, labelOfEnvironment, list, modelLabel, scopeIssues } =
    useBotConfiguration(logicalBotId);
  const session = useBotConfigureSession(logicalBotId);

  if (session?.frozen == null) {
    return (
      <SettingsPage>
        <Note>{m(msg("There are no changes to review."))}</Note>
      </SettingsPage>
    );
  }
  const { frozen, progress, saving, failure, draft } = session;
  const review = frozen.review;
  const outdated = progress === null && !saving && isBotReviewOutdated(frozen, draft, hosts);
  const action = botConfigureReviewAction({ ...session, frozen }, outdated);
  const hidden = scopeIssues(draft);
  // The Settings scope narrowed or the Bot went away after review; its writes wait until it is back.
  const unseen = missingBotReviewHosts(review, progress, hosts);
  const notice = botUnseenNotice(progress, unseen);
  const states = progress === null ? null : botSaveStates(review, progress);
  const pause = botSavePause(progress);
  const needsReview = pause === "review";
  const hostOf = (key: string) => hosts.find((host) => botHostKey(host) === key);
  const deferredKeys = deferredBotHostKeys(review, progress);
  const canSend =
    review.ready &&
    review.hosts.length > 0 &&
    !outdated &&
    hidden.length === 0 &&
    unseen.length === 0 &&
    !saving;

  const save = async () => {
    const outcome = await runBotConfigureSave(
      logicalBotId,
      hosts,
      send,
      botConfigureIds,
      (error) =>
        error instanceof Error && error.message.trim() !== ""
          ? error.message
          : m(msg("Could not save Bot settings.")),
      hidden.length > 0,
    );
    // The user may have left, or another page may be on top, by the time the save answers.
    if (outcome === "complete" && navigation.isFocused()) navigation.goBack();
  };
  const refresh = (rebase: boolean) => {
    reviewBotConfigureAgain(logicalBotId, hosts, botConfigureIds, rebase);
  };
  const repairWait = (key: string) => botRepairWait(key, hosts, progress);

  const outsideKeys = review.hosts.filter((host) => host.outsideSelection).map((host) => host.key);

  return (
    <SettingsPage>
      <Note>
        {review.hosts.length === 0
          ? m(msg("Nothing would change. Your staged values already match."))
          : m(
              msg`${plural(
                { count: review.hosts.length },
                {
                  one: part`${{ count: review.hosts.length }} environment changes.`,
                  other: part`${{ count: review.hosts.length }} environments change.`,
                },
              )} Check each value and link before saving.`,
            )}
      </Note>
      {outsideKeys.length > 0 ? (
        <Note tone="danger">
          {m(
            msg`This also changes ${{ hosts: list(outsideKeys.map(labelOf)) }}, outside your selection.`,
          )}
        </Note>
      ) : null}
      {review.issues.map((issue) => (
        <Note key={JSON.stringify(issue)} tone="danger">
          {botReviewIssueText(issue, labelOf, m)}
        </Note>
      ))}
      {hidden.map((issue) => (
        <Note key={JSON.stringify(issue)} tone="danger">
          {botScopeIssueText(issue, labelOfEnvironment, m)}
        </Note>
      ))}
      {notice === null ? null : notice.kind === "unsent" ? (
        <Note tone="danger">
          {m(
            msg`${{ hosts: list(notice.hosts.map(labelOf)) }} is not in this view, so nothing is sent. Show it in Settings to save, or review again and remove it from this edit.`,
          )}
        </Note>
      ) : notice.kind === "review" ? (
        <Note tone="danger">
          {m(
            msg`${{ hosts: list(notice.hosts.map(labelOf)) }} is not in this view. Show it in Settings before you review again, or discard the remaining changes.`,
          )}
        </Note>
      ) : (
        // A fresh review here would drop the requests already sent, so only Retry or Discard remain.
        <>
          {notice.saved.length === 0 ? null : (
            <Note tone="danger">
              {m(
                msg`${{ hosts: list(notice.saved.map(labelOf)) }} stays saved, but it must be back in this view so its links can be checked before anything else is sent. Show it in Settings, then tap Retry, or discard the remaining changes.`,
              )}
            </Note>
          )}
          {notice.owed.length === 0 ? null : (
            <Note tone="danger">
              {m(
                msg`Changes that were saved stay saved, and requests that got no answer may already have applied. Nothing more is sent until ${{ hosts: list(notice.owed.map(labelOf)) }} is back in this view: show it in Settings, then tap Retry to resend the same requests, or discard the remaining changes.`,
              )}
            </Note>
          )}
        </>
      )}
      {outdated ? (
        <Note tone="danger">
          {m(
            msg(
              "Settings changed on an environment since this review. Refresh it to see what would be saved now.",
            ),
          )}
        </Note>
      ) : null}

      {review.hosts.map((host) => {
        const state = states?.get(host.key);
        const live = hostOf(host.key);
        return (
          <GroupedSection
            key={host.key}
            title={
              host.outsideSelection
                ? m(msg`${{ host: labelOf(host.key) }} · outside your selection`)
                : labelOf(host.key)
            }
            {...(deferredKeys.has(host.key)
              ? { footer: botRepairFooterText(repairWait(host.key), progress !== null, m) }
              : host.linkOnly
                ? { footer: m(msg("Link only. The value stays the same.")) }
                : {})}
          >
            {host.values.map(({ field, from, to }) => (
              <BotValueRow
                key={`value:${field}`}
                title={botFieldLabel(field, m)}
                value={`${botFieldValueText(field, from, m, (model) => modelLabel(live, model))} → ${botFieldValueText(field, to, m, (model) => modelLabel(live, model))}`}
              />
            ))}
            {host.links.map(({ field, to }) => {
              const peers = to === null ? [] : linkPeers(review, host.key, field, to);
              return (
                <BotValueRow
                  key={`link:${field}`}
                  title={botFieldLabel(field, m)}
                  value={
                    to === null || peers.length === 0
                      ? m(msg("Link ends"))
                      : m(msg`Linked with ${{ hosts: list(peers.map(labelOf)) }}`)
                  }
                />
              );
            })}
            {state === undefined ? null : (
              <BotValueRow
                key="state"
                title={m(msg({ context: "Bot configuration save state heading" })`Status`)}
                value={
                  deferredKeys.has(host.key) &&
                  (state.kind === "link-pending" || state.kind === "waiting")
                    ? botRepairStatusText(repairWait(host.key), m)
                    : botSaveStateText(state, m)
                }
              />
            )}
          </GroupedSection>
        );
      })}

      {failure === null ? null : <Note tone="danger">{failure}</Note>}
      {needsReview ? (
        <Note tone="danger">
          {m(
            msg(
              "An environment changed elsewhere, so nothing more was sent. Review again to see its current values.",
            ),
          )}
        </Note>
      ) : pause === "waiting" ? (
        <Note>
          {m(
            msg`Everything else is saved. The link on ${{ hosts: list([...deferredKeys].map(labelOf)) }} has not ended yet; each environment above says what it needs.`,
          )}
        </Note>
      ) : pause === "interrupted" ? (
        <Note>
          {m(
            msg("Save interrupted. Only the unsaved steps will be retried; your changes are kept."),
          )}
        </Note>
      ) : null}

      <GroupedSection>
        <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
          {action === "saving" ? (
            <Button
              label={m(msg("Saving…"))}
              tone="primary"
              fullWidth
              disabled
              onPress={() => {}}
            />
          ) : action === "review-again" ? (
            <Button
              label={m(msg("Review again"))}
              tone="primary"
              fullWidth
              onPress={() => refresh(true)}
            />
          ) : action === "refresh" ? (
            <Button
              label={m(msg("Refresh review"))}
              tone="primary"
              fullWidth
              onPress={() => refresh(false)}
            />
          ) : (
            <Button
              label={
                action === "retry"
                  ? m(msg({ context: "retry an interrupted Bot settings save" })`Retry`)
                  : m(msg("Save changes"))
              }
              tone="primary"
              fullWidth
              disabled={!canSend}
              onPress={() => void save()}
            />
          )}
        </View>
        {progress === null && !saving ? (
          <ActionRow
            icon="pencil"
            title={m(msg("Keep editing"))}
            onPress={() => navigation.goBack()}
          />
        ) : null}
        {saving ? null : (
          <ConfirmRow
            // A confirmation armed before the session changed must not discard the new one.
            key={botConfigureSessionKey(session)}
            icon="xmark"
            title={
              progress === null ? m(msg("Discard changes")) : m(msg("Discard remaining changes"))
            }
            confirmTitle={
              progress === null
                ? m(msg("Discard all staged changes?"))
                : m(
                    msg(
                      "Discard the remaining changes? Changes that were saved stay saved, and requests that got no answer may already have applied. Nothing else will be sent.",
                    ),
                  )
            }
            destructive
            onConfirm={() => {
              if (discardBotConfigureSession(logicalBotId, session) && navigation.isFocused())
                navigation.goBack();
            }}
          />
        )}
      </GroupedSection>
    </SettingsPage>
  );
}
