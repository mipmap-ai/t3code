import {
  botHostKey,
  editBotField,
  revertBotField,
  sharedBotValues,
  type BotFieldScope,
  type SharedBotField,
  type SharedBotModel,
  type SharedBotValues,
} from "@t3tools/client-runtime/bot-configuration";
import { isSameNameBotGroup } from "@t3tools/client-runtime/bot-manage-groups";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput as TextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ScreenScrollView as ScrollView } from "../../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import {
  botConfigureLocked,
  botFieldChoices,
  botFieldClearable,
  botFieldLabels,
  botFieldPeers,
  botFieldScopeIssues,
  botFieldScopes,
  botModelChoices,
  botModelOptionValues,
  botScopeIssueText,
  changeBotConfigureDraft,
  defaultBotFieldScope,
  fitBotModelOptions,
  formatBotFieldValue,
  parseBotLimit,
  previewBotFieldEdit,
  botTextCandidate,
  summarizeBotField,
} from "./botConfigure";
import { updateBotConfigure, useBotConfiguration } from "./botConfigureSession";

export type SettingsBotConfigureFieldParams = {
  readonly logicalBotId: string;
  readonly field: SharedBotField;
};

const TEXT_FIELDS = new Set<SharedBotField>(["name", "description", "instructions"]);

/** The option labels a host's provider gives a model, for the option pickers. */
function optionDescriptors(
  providers: ReadonlyMap<string, readonly ServerProvider[]>,
  host: { environmentId: string; bot: { modelSelection: { instanceId: string } } } | undefined,
  model: string,
) {
  if (!host) return [];
  const provider = providers
    .get(host.environmentId)
    ?.find((entry) => entry.instanceId === host.bot.modelSelection.instanceId);
  return (
    provider?.models.find((entry) => entry.slug === model)?.capabilities?.optionDescriptors ?? []
  );
}

/** One shared field: what each environment holds, the new value, and which hosts it reaches. */
export function BotConfigureFieldScreen(props: StaticScreenProps<SettingsBotConfigureFieldParams>) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { logicalBotId, field } = props.route.params;
  const { fleet, hosts, providers, hostLabel, catalogs, session } =
    useBotConfiguration(logicalBotId);
  const draft = session?.draft;
  const selected = draft?.selected ?? [];
  const summary = summarizeBotField(hosts, selected, field);
  const edit = draft?.edits[field];
  const seeded =
    edit !== undefined ? { value: edit.value } : summary.same ? { value: summary.value } : null;

  const [picked, setPicked] = useState<{ readonly value: unknown } | null>(seeded);
  const [text, setText] = useState(() =>
    seeded === null
      ? ""
      : field === "limitMinutes"
        ? seeded.value === undefined
          ? ""
          : String(seeded.value)
        : TEXT_FIELDS.has(field)
          ? String(seeded.value ?? "")
          : "",
  );
  const [touched, setTouched] = useState(false);
  const [scope, setScope] = useState<BotFieldScope>(
    () => edit?.scope ?? defaultBotFieldScope(hosts, selected, field),
  );

  const usesText = TEXT_FIELDS.has(field) || field === "limitMinutes";
  const limit = field === "limitMinutes" ? parseBotLimit(text) : undefined;
  const entered = touched || seeded !== null;
  const candidate = usesText ? botTextCandidate(field, text, entered) : picked;
  // Clearing is an explicit choice: a mixed field stays untouched until typed in or cleared.
  const canClear = botFieldClearable(field) && (!entered || text !== "");
  const clear = () => {
    setTouched(true);
    setText("");
  };
  const scopes = botFieldScopes(hosts, selected, field, !isSameNameBotGroup(logicalBotId));
  const activeScope = scopes.includes(scope) ? scope : scopes[0]!;
  const preview =
    draft && candidate
      ? previewBotFieldEdit(
          draft,
          hosts,
          field,
          candidate.value as SharedBotValues[typeof field],
          activeScope,
        )
      : null;

  const models = field === "modelSelection" ? botModelChoices(hosts, selected, providers) : [];
  const pickedModel =
    field === "modelSelection" ? (picked?.value as SharedBotModel | undefined) : undefined;
  const offered = pickedModel
    ? botModelOptionValues(hosts, selected, pickedModel.model)
    : new Map();
  const firstSelected = hosts.find((host) => selected.includes(botHostKey(host)));
  const descriptors = pickedModel
    ? optionDescriptors(providers, firstSelected, pickedModel.model)
    : [];
  const modelMissing = pickedModel
    ? (models.find((choice) => choice.model === pickedModel.model)?.missingOn.length ?? 1) > 0
    : false;

  const names = (keys: readonly string[]) => keys.map(hostLabel).join(", ");
  const outsidePeers = [
    ...new Set(
      hosts
        .filter((host) => selected.includes(botHostKey(host)))
        .flatMap((host) => botFieldPeers(hosts, host, field))
        .map(botHostKey)
        .filter((key) => !selected.includes(key)),
    ),
  ];
  const once = {
    label: selected.length > 1 ? gt`Apply once` : gt`Change only this environment`,
    description: gt`The setting becomes independent on each selected environment.`,
  };
  const keepLinksText = gt`Existing links between the selected environments stay. No new links are added.`;
  const scopeCopy: Record<BotFieldScope, { label: string; description: string }> = {
    once,
    keepLinks: selected.length > 1 ? { ...once, description: keepLinksText } : once,
    linked: {
      label: gt`Keep selected environments linked`,
      description: gt`Share this setting across ${{ hosts: names(selected) }}.`,
    },
    withLinked: {
      label: gt`Include linked environments`,
      description: gt`Also update ${{ hosts: names(outsidePeers) }}, which share this setting.`,
    },
  };

  const impact: string[] = [];
  if (preview) {
    if (preview.writes === 0) impact.push(gt`The selected environments already have this.`);
    if (preview.outsideChanged.length > 0)
      impact.push(
        gt`Also changes ${{ hosts: names(preview.outsideChanged) }}, outside your selection.`,
      );
    if (preview.outsideUnlinked.length > 0)
      impact.push(
        gt`${{ hosts: names(preview.outsideUnlinked) }} outside your selection keeps its current value, and its link to this setting ends.`,
      );
    if (preview.writes > 0 && preview.outsideChanged.length + preview.outsideUnlinked.length === 0)
      impact.push(
        activeScope === "linked"
          ? gt`Future edits can update these environments together.`
          : selected.length === 1
            ? gt`Only this environment changes.`
            : activeScope === "keepLinks"
              ? gt`Only the selected environments change.`
              : gt`Each selected environment keeps this setting on its own.`,
      );
  }
  const scopeIssues =
    draft && candidate
      ? botFieldScopeIssues(
          draft,
          hosts,
          catalogs,
          field,
          candidate.value as SharedBotValues[typeof field],
          activeScope,
        )
      : [];
  const invalid =
    (field === "limitMinutes" && limit === "invalid") || preview?.invalid !== undefined;
  const canUse =
    draft !== undefined &&
    candidate !== null &&
    preview !== null &&
    preview.writes > 0 &&
    !invalid &&
    !modelMissing &&
    scopeIssues.length === 0;

  const locked = session !== null && botConfigureLocked(session);
  const use = () => {
    if (!canUse || locked) return;
    updateBotConfigure(logicalBotId, (current) =>
      changeBotConfigureDraft(current, (entry) =>
        editBotField(entry, field, candidate.value as SharedBotValues[typeof field], activeScope),
      ),
    );
    navigation.goBack();
  };
  const revert = () => {
    if (locked) return;
    updateBotConfigure(logicalBotId, (current) =>
      changeBotConfigureDraft(current, (entry) => revertBotField(entry, field)),
    );
    navigation.goBack();
  };

  const label = m(botFieldLabels[field]);
  const choices = botFieldChoices(field);

  return (
    <SettingsScreen title={label}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        automaticallyAdjustKeyboardInsets
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {draft === undefined || locked ? (
          <SettingsSection>
            <Text className="px-4 py-4 text-base text-foreground-muted">
              {locked
                ? session?.progress?.complete
                  ? gt`These changes are saved. Go back to configure again.`
                  : gt`Finish the save in Review before making more changes.`
                : gt`No configuration is open for this Bot.`}
            </Text>
          </SettingsSection>
        ) : (
          <>
            <SettingsSection title={gt`Current values`}>
              {hosts.map((host, index) => {
                const key = botHostKey(host);
                const peers = botFieldPeers(hosts, host, field).map(botHostKey);
                const relation =
                  peers.length > 0 ? gt`Linked with ${{ hosts: names(peers) }}` : gt`Independent`;
                const shown = formatBotFieldValue(field, sharedBotValues(host.bot)[field], m);
                return (
                  <View
                    key={key}
                    className={
                      index > 0
                        ? "gap-0.5 border-t border-border-subtle px-4 py-3"
                        : "gap-0.5 px-4 py-3"
                    }
                  >
                    <Text textRole="footnote" className="text-foreground-muted">
                      {selected.includes(key)
                        ? hostLabel(key)
                        : gt`${{ host: hostLabel(key) }} · Not selected`}
                    </Text>
                    <Text textRole="body" className="text-foreground" numberOfLines={6}>
                      {shown}
                    </Text>
                    <Text textRole="footnote" className="text-foreground-muted">
                      {relation}
                    </Text>
                  </View>
                );
              })}
            </SettingsSection>

            {usesText ? (
              <SettingsSection
                title={gt`New value`}
                footer={
                  field === "limitMinutes"
                    ? invalid
                      ? gt`Enter a whole number of minutes, or leave blank for unlimited.`
                      : !entered
                        ? gt`The selected environments differ. Enter minutes or choose Unlimited to use on all of them.`
                        : gt`Leave blank for unlimited.`
                    : !entered
                      ? field === "description"
                        ? gt`The selected environments differ. Type a value or clear it to use on all of them.`
                        : gt`The selected environments differ. Type a value to use on all of them.`
                      : preview?.invalid
                        ? gt`${{ field: label }} needs a value.`
                        : undefined
                }
              >
                <View className="px-4 py-3">
                  <TextInput
                    accessibilityLabel={label}
                    placeholder={
                      field === "limitMinutes"
                        ? gt`Unlimited`
                        : summary.same
                          ? label
                          : gt`Mixed values`
                    }
                    value={text}
                    onChangeText={(next) => {
                      setTouched(true);
                      setText(next);
                    }}
                    multiline={field === "instructions" || field === "description"}
                    keyboardType={field === "limitMinutes" ? "number-pad" : "default"}
                    textAlignVertical={field === "instructions" ? "top" : "auto"}
                    className={field === "instructions" ? "min-h-32" : undefined}
                  />
                  {canClear ? (
                    <View className="mt-3 flex-row">
                      <Button
                        tone="secondary"
                        size="compact"
                        label={field === "limitMinutes" ? gt`Unlimited` : gt`Clear description`}
                        onPress={clear}
                      />
                    </View>
                  ) : null}
                </View>
              </SettingsSection>
            ) : null}

            {choices ? (
              <SettingsSection
                title={gt`New value`}
                footer={summary.same ? undefined : gt`The selected environments differ.`}
              >
                {choices.map((choice, index) => (
                  <ListChoiceRow
                    key={String(choice)}
                    label={formatBotFieldValue(field, choice, m)}
                    selected={picked !== null && picked.value === choice}
                    separated={index > 0}
                    onPress={() => setPicked({ value: choice })}
                  />
                ))}
              </SettingsSection>
            ) : null}

            {field === "modelSelection" ? (
              <>
                <SettingsSection
                  title={gt`Model`}
                  footer={
                    models.length === 0
                      ? gt`The selected environments have not reported their models yet.`
                      : gt`Each environment keeps its own provider account.`
                  }
                >
                  {models.map((choice, index) => (
                    <ListChoiceRow
                      key={choice.model}
                      label={choice.label}
                      description={
                        choice.missingOn.length > 0
                          ? gt`Not offered on ${{ hosts: names(choice.missingOn) }}`
                          : choice.label === choice.model
                            ? undefined
                            : choice.model
                      }
                      disabled={choice.missingOn.length > 0}
                      selected={pickedModel?.model === choice.model}
                      separated={index > 0}
                      onPress={() =>
                        setPicked({
                          value: fitBotModelOptions(
                            { model: choice.model, options: pickedModel?.options ?? [] },
                            botModelOptionValues(hosts, selected, choice.model),
                          ),
                        })
                      }
                    />
                  ))}
                </SettingsSection>
                {pickedModel
                  ? [...offered].map(([optionId, values]) => {
                      const descriptor = descriptors.find((entry) => entry.id === optionId);
                      const current = pickedModel.options?.find((option) => option.id === optionId);
                      const setOption = (value: string | boolean | undefined) => {
                        const rest = (pickedModel.options ?? []).filter(
                          (option) => option.id !== optionId,
                        );
                        const options =
                          value === undefined ? rest : [...rest, { id: optionId, value }];
                        setPicked({
                          value:
                            options.length > 0
                              ? { model: pickedModel.model, options }
                              : { model: pickedModel.model },
                        });
                      };
                      return (
                        <SettingsSection key={optionId} title={descriptor?.label ?? optionId}>
                          <ListChoiceRow
                            label={gt`Provider default`}
                            selected={current === undefined}
                            onPress={() => setOption(undefined)}
                          />
                          {values.map((value: string | boolean) => (
                            <ListChoiceRow
                              key={String(value)}
                              label={
                                typeof value === "boolean"
                                  ? value
                                    ? gt`On`
                                    : gt`Off`
                                  : descriptor?.type === "select"
                                    ? (descriptor.options.find((option) => option.id === value)
                                        ?.label ?? value)
                                    : value
                              }
                              selected={current?.value === value}
                              separated
                              onPress={() => setOption(value)}
                            />
                          ))}
                        </SettingsSection>
                      );
                    })
                  : null}
              </>
            ) : null}

            <SettingsSection title={gt`Apply to`} footer={impact.join(" ") || undefined}>
              {scopes.map((entry, index) => (
                <ListChoiceRow
                  key={entry}
                  label={scopeCopy[entry].label}
                  description={scopeCopy[entry].description}
                  selected={activeScope === entry}
                  separated={index > 0}
                  onPress={() => setScope(entry)}
                />
              ))}
            </SettingsSection>

            {scopeIssues.length > 0 ? (
              <SettingsSection title={gt`Cannot change this setting here yet`}>
                <View className="gap-2 px-4 py-3">
                  {scopeIssues.map((issue) => (
                    <Text
                      key={JSON.stringify(issue)}
                      textRole="footnote"
                      className="text-warning-foreground"
                    >
                      {botScopeIssueText(issue, fleet.hostLabel, m)}
                    </Text>
                  ))}
                </View>
              </SettingsSection>
            ) : null}

            <View className="flex-row flex-wrap gap-2">
              <Button tone="primary" label={gt`Use changes`} disabled={!canUse} onPress={use} />
              {edit ? (
                <Button tone="secondary" label={gt`Undo this change`} onPress={revert} />
              ) : null}
            </View>
          </>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}
