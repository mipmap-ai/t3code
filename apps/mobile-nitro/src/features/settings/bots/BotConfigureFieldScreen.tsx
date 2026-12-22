import {
  botHostKey,
  editBotField,
  revertBotField,
  sharedBotValues,
  type BotFieldScope,
  type BotReviewIssue,
  type SharedBotField,
  type SharedBotModel,
  type SharedBotValues,
} from "@t3tools/client-runtime/bot-configuration";
import { isSameNameBotGroup } from "@t3tools/client-runtime/bot-manage-groups";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { TextInput, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import type { SettingsRoutes } from "../../../routes.ts";
import { Button } from "../../../ui/Button.tsx";
import { GroupedSection } from "../../../ui/Grouped.tsx";
import { Icon } from "../../../ui/Icon.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { ActionRow, ChoiceRow, Note, SettingsPage } from "../controls.tsx";
import {
  BOT_CHOICE_FIELDS,
  BOT_CLEAR_VALUES,
  botChoiceText,
  botFieldImpact,
  botFieldLabel,
  botFieldScopes,
  botFieldSummary,
  botFieldTargets,
  botFieldValueText,
  botImpactLines,
  botReviewIssueText,
  botScopeDescription,
  botScopeIssueText,
  botScopeTitle,
  botTextInput,
  commonBotModels,
  defaultBotFieldScope,
  fitBotModelOptions,
  isBotClearableText,
} from "./botConfigure.logic.ts";
import { BotMenuRow, BotValueRow } from "./BotConfigureParts.tsx";
import { stageBotConfigureDraft, useBotConfigureSession } from "./botConfigureSession.ts";
import { useBotConfiguration } from "./botConfigureState.ts";
import type { BotsNavigation } from "./botNavigation.ts";

const TEXT_FIELDS = new Set<SharedBotField>(["name", "description", "instructions"]);
const BLOCKING = new Set<BotReviewIssue["kind"]>([
  "required",
  "invalid",
  "model-unverified",
  "model-unavailable",
  "option-unavailable",
]);
const DEFAULT_OPTION = "default";

/** One shared field: what each installation holds, the new value, and how far it reaches. */
export function BotConfigureFieldScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<BotsNavigation>();
  const { logicalBotId, field } = useRoute().params as SettingsRoutes["BotConfigureField"];
  const { hosts, labelOf, labelOfEnvironment, list, modelLabel, optionLabels, scopeIssues } =
    useBotConfiguration(logicalBotId);
  const session = useBotConfigureSession(logicalBotId);
  const draft = session?.draft;
  const selected = draft?.selected ?? [];
  const summary = botFieldSummary(hosts, selected, field);
  const existing = draft?.edits[field];
  const [input, setInput] = useState<{ readonly value: unknown } | null>(() =>
    existing !== undefined
      ? { value: existing.value }
      : summary.differs
        ? null
        : { value: summary.value },
  );
  const scopes = botFieldScopes(hosts, selected, field, !isSameNameBotGroup(logicalBotId));
  const [chosenScope, setScope] = useState<BotFieldScope>(
    () => existing?.scope ?? defaultBotFieldScope(hosts, selected, field),
  );
  const scope = scopes.includes(chosenScope) ? chosenScope : scopes[0]!;
  // Bumped to reset the uncontrolled text box after an explicit clear.
  const [textGeneration, setTextGeneration] = useState(0);

  if (draft === undefined || session === null) {
    return (
      <SettingsPage>
        <Note>{m(msg("Open Configure again to edit this setting."))}</Note>
      </SettingsPage>
    );
  }
  const locked = session.saving || session.progress !== null;
  const firstSelected = hosts.find((host) => selected.includes(botHostKey(host)));
  const text = (value: unknown, host = firstSelected) =>
    botFieldValueText(field, value, m, (model) => modelLabel(host, model));
  const value = input?.value as SharedBotValues[typeof field];
  const impact = input === null ? null : botFieldImpact(draft, hosts, field, value, scope);
  const blocking = impact?.issues.filter((issue) => BLOCKING.has(issue.kind)) ?? [];
  const warnings = impact?.issues.filter((issue) => !BLOCKING.has(issue.kind)) ?? [];
  const hidden =
    input === null ? [] : scopeIssues({ ...draft, edits: { [field]: { value, scope } } });
  const canStage =
    !locked && impact !== null && impact.changes && blocking.length === 0 && hidden.length === 0;
  const selectedNames = list(selected.map(labelOf));
  const outsideNames = list(summary.outsideLinked.map(labelOf));
  const targets = botFieldTargets(hosts, selected, field, scope);
  const textual = TEXT_FIELDS.has(field) || field === "limitMinutes";
  const clearable = isBotClearableText(field);
  const clearValue = isBotClearableText(field) ? BOT_CLEAR_VALUES[field] : undefined;

  const stage = () => {
    if (!canStage) return;
    if (stageBotConfigureDraft(logicalBotId, editBotField(draft, field, value, scope), null))
      navigation.goBack();
  };
  const revert = () => {
    if (stageBotConfigureDraft(logicalBotId, revertBotField(draft, field), null))
      navigation.goBack();
  };

  return (
    <SettingsPage>
      {locked ? (
        <Note tone="danger">
          {m(msg("A save is in progress or was interrupted. Finish it before editing again."))}
        </Note>
      ) : null}

      <GroupedSection title={m(msg("Current values"))}>
        {hosts.map((host) => {
          const key = botHostKey(host);
          const group = host.links[field];
          const peers = hosts
            .filter(
              (other) => other !== host && group !== undefined && other.links[field] === group,
            )
            .map((other) => labelOf(botHostKey(other)));
          return (
            <BotValueRow
              key={key}
              title={labelOf(key)}
              value={text(sharedBotValues(host.bot)[field], host)}
              note={
                peers.length > 0
                  ? m(msg`Linked with ${{ hosts: list(peers) }}`)
                  : m(msg({ context: "Bot field is not linked" })`Independent`)
              }
              leading={
                selected.includes(key) ? (
                  <Icon name="checkmark" size={17} color={theme.primaryText} />
                ) : (
                  <View layout={{ width: 17 }} />
                )
              }
            />
          );
        })}
      </GroupedSection>

      <GroupedSection
        title={m(msg`New value for ${{ hosts: selectedNames }}`)}
        {...(summary.differs && input === null
          ? {
              footer: m(msg("The selected environments differ. Choose one value for all of them.")),
            }
          : {})}
      >
        {textual ? (
          <View
            key={`${field}:${textGeneration}`}
            layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 6, paddingBottom: 6 }}
          >
            <TextInput
              defaultValue={
                input === null
                  ? ""
                  : field === "limitMinutes"
                    ? input.value === undefined
                      ? ""
                      : String(input.value)
                    : String(input.value ?? "")
              }
              placeholder={
                summary.differs && input === null
                  ? m(msg({ context: "Bot field differs across environments" })`Mixed values`)
                  : field === "limitMinutes"
                    ? m(msg("No limit"))
                    : botFieldLabel(field, m)
              }
              multiline={field === "description" || field === "instructions"}
              {...(field === "limitMinutes"
                ? {
                    onBeforeTextChange: (edit: { proposedText: string; text: string }) =>
                      /^\d*$/.test(edit.proposedText) ? edit.proposedText : edit.text,
                  }
                : {})}
              onTextChanged={(change) =>
                setInput(botTextInput(field, change.text, summary.differs))
              }
              layout={
                field === "description" || field === "instructions"
                  ? { minHeight: field === "instructions" ? 160 : 96 }
                  : { height: 44 }
              }
            />
          </View>
        ) : null}
        {clearable ? (
          <ChoiceRow
            title={field === "limitMinutes" ? m(msg("No limit")) : m(msg("Clear description"))}
            selected={input !== null && input.value === clearValue}
            disabled={locked}
            onPress={() => {
              setInput({ value: clearValue });
              setTextGeneration((generation) => generation + 1);
            }}
          />
        ) : null}
        {textual ? null : field === "autoSettle" ? (
          ([undefined, true, false] as const).map((choice) => (
            <ChoiceRow
              key={String(choice)}
              title={text(choice)}
              {...(choice === undefined
                ? { description: m(msg("Follows the conversation setting.")) }
                : {})}
              selected={input !== null && input.value === choice}
              disabled={locked}
              onPress={() => setInput({ value: choice })}
            />
          ))
        ) : field === "modelSelection" ? (
          <ModelChoices
            targets={targets}
            value={input === null ? null : (input.value as SharedBotModel)}
            disabled={locked}
            onChange={(model) => setInput({ value: model })}
            hosts={hosts}
            labelOf={labelOf}
            list={list}
            modelLabel={modelLabel}
            optionLabels={optionLabels}
          />
        ) : (
          BOT_CHOICE_FIELDS[field as keyof typeof BOT_CHOICE_FIELDS].map((choice) => (
            <ChoiceRow
              key={choice}
              title={botChoiceText(field as keyof typeof BOT_CHOICE_FIELDS, choice, m)}
              selected={
                input !== null &&
                (field === "notifications" ? (input.value ?? "attention") : input.value) === choice
              }
              disabled={locked}
              onPress={() => setInput({ value: choice })}
            />
          ))
        )}
      </GroupedSection>

      <GroupedSection
        title={m(msg("Apply to"))}
        {...(impact === null
          ? {}
          : { footer: botImpactLines(impact, scope, labelOf, list, m).join("\n") })}
      >
        {scopes.map((entry) => (
          <ChoiceRow
            key={entry}
            title={botScopeTitle(entry, selected.length, m)}
            description={botScopeDescription(
              entry,
              { selected: selectedNames, outside: outsideNames, count: selected.length },
              m,
            )}
            selected={entry === scope}
            disabled={locked}
            onPress={() => setScope(entry)}
          />
        ))}
      </GroupedSection>

      {hidden.map((issue) => (
        <Note key={JSON.stringify(issue)} tone="danger">
          {botScopeIssueText(issue, labelOfEnvironment, m)}
        </Note>
      ))}
      {[...blocking, ...warnings].map((issue) => (
        <Note
          key={JSON.stringify(issue)}
          {...(BLOCKING.has(issue.kind) ? { tone: "danger" as const } : {})}
        >
          {botReviewIssueText(issue, labelOf, m)}
        </Note>
      ))}

      <GroupedSection>
        <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
          <Button
            label={m(msg("Use changes"))}
            tone="primary"
            fullWidth
            disabled={!canStage}
            onPress={stage}
          />
        </View>
        {existing === undefined || locked ? null : (
          <ActionRow
            icon="arrow.uturn.backward"
            title={m(msg("Undo this change"))}
            onPress={revert}
          />
        )}
      </GroupedSection>
    </SettingsPage>
  );
}

function ModelChoices(props: {
  readonly targets: readonly string[];
  readonly value: SharedBotModel | null;
  readonly disabled: boolean;
  readonly onChange: (model: SharedBotModel) => void;
  readonly hosts: ReturnType<typeof useBotConfiguration>["hosts"];
  readonly labelOf: (key: string) => string;
  readonly list: (labels: readonly string[]) => string;
  readonly modelLabel: ReturnType<typeof useBotConfiguration>["modelLabel"];
  readonly optionLabels: ReturnType<typeof useBotConfiguration>["optionLabels"];
}) {
  const m = useMessages();
  const { models, unreported } = commonBotModels(props.hosts, props.targets);
  const labelHost = props.hosts.find((host) => props.targets.includes(botHostKey(host)));
  if (unreported.length > 0) {
    return (
      <Note>
        {m(
          msg`Waiting for ${{ hosts: props.list(unreported.map(props.labelOf)) }} to report its models.`,
        )}
      </Note>
    );
  }
  if (models.length === 0) {
    return <Note>{m(msg("No model is available on every environment this edit writes."))}</Note>;
  }
  const chosen = models.find(({ model }) => model === props.value?.model);
  return (
    <>
      {models.map(({ model }) => (
        <ChoiceRow
          key={model}
          title={props.modelLabel(labelHost, { model })}
          selected={props.value?.model === model}
          disabled={props.disabled}
          onPress={() =>
            props.onChange(
              fitBotModelOptions({ model, options: props.value?.options ?? [] }, models),
            )
          }
        />
      ))}
      {chosen === undefined || props.value === null
        ? null
        : chosen.options.map((option) => {
            const labels = props.optionLabels(labelHost, chosen.model, option.id);
            const current = props.value?.options?.find(({ id }) => id === option.id);
            const defaultTitle = m(
              msg({ context: "provider option left at its default" })`Default`,
            );
            return (
              <BotMenuRow
                key={option.id}
                title={labels.title}
                value={current === undefined ? defaultTitle : labels.value(current.value)}
                disabled={props.disabled}
                items={[
                  {
                    id: DEFAULT_OPTION,
                    title: defaultTitle,
                    group: option.id,
                    on: current === undefined,
                  },
                  ...option.values.map((entry) => ({
                    id: JSON.stringify(entry),
                    title: labels.value(entry),
                    group: option.id,
                    on: current?.value === entry,
                  })),
                ]}
                onSelect={(id) => {
                  const rest = (props.value?.options ?? []).filter(
                    ({ id: other }) => other !== option.id,
                  );
                  const options =
                    id === DEFAULT_OPTION
                      ? rest
                      : [...rest, { id: option.id, value: JSON.parse(id) as string | boolean }];
                  props.onChange(
                    options.length > 0 ? { model: chosen.model, options } : { model: chosen.model },
                  );
                }}
              />
            );
          })}
    </>
  );
}
