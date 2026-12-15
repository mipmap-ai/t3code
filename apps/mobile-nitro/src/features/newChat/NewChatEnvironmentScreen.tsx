import {
  clearComposerDraft,
  readComposerDraft,
  setComposerDraftText,
} from "../../state/composerDrafts.ts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  hasSharedRepository,
  pickBalancedProject,
  resolveBalancedModelSelection,
} from "@t3tools/client-runtime/load-balancing";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import { projectEnvironment } from "../../state/projects.ts";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { serverEnvironment } from "../../state/server.ts";
import { composerSettingsAtom } from "../../state/threads.ts";
import { readDraftAttachments, useDraftAttachments } from "../../state/composerAttachments.ts";
import { defaultNewThreadModel } from "../../state/newChat.ts";
import { useAtomValue } from "@effect/atom-react";
import { readRefExists } from "@t3tools/client-runtime/state/vcs";
import { type EnvironmentId, resolveEnvironmentMachineKind } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { type NewChatDraft, newChatDraftAtom, updateNewChat } from "../../state/newChat.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { vcsEnvironment } from "../../state/vcs.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../home/ThreadListRow.tsx";
import {
  ConnectionDiagnosisDetails,
  reconnectEnvironment,
  setEnvironmentPinned,
} from "../settings/EnvironmentRows.tsx";
import {
  connectionDiagnosis,
  connectionState,
  environmentStatusText,
  phaseColor,
} from "../settings/environmentStatus.ts";
import { useNewChatContext } from "./newChatContext.ts";

function EnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly pinned: boolean;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const presentation = useAtomValue(environmentPresentations.presentationAtom(props.environmentId));
  const state = connectionState(useAtomValue(environmentCatalog.stateAtom(props.environmentId)));
  const diagnosis = connectionDiagnosis(presentation, state, m);
  const connection = presentation?.connection;
  const status =
    diagnosis?.headline ??
    (connection === undefined
      ? m(msg("Offline"))
      : // An unsupported client's error is its explanation; other errors show in the details.
        environmentStatusText(
          connection.phase === "unsupported" ? connection : { ...connection, error: null },
          m,
        ));
  return (
    <View>
      <View layout={{ flexDirection: "row", alignItems: "center" }}>
        <Pressable
          onPress={props.onPress}
          layout={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 11,
            minHeight: 64,
            paddingLeft: 14,
            paddingRight: 16,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          <Icon
            name={
              ENVIRONMENT_MACHINE_SYMBOLS[
                resolveEnvironmentMachineKind(presentation?.serverConfig ?? null)
              ]
            }
            size={20}
            color={theme.iconMuted}
          />
          <View layout={{ flex: 1, gap: 4 }}>
            <Text
              fontSize={16}
              fontWeight="medium"
              color={theme.foreground}
              numberOfLines={1}
              iosRenderer="label"
            >
              {props.title}
            </Text>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <View
                layout={{ width: 6, height: 6 }}
                style={{
                  background: phaseColor(theme, connection?.phase ?? "offline"),
                  cornerRadius: 3,
                }}
              />
              <Text fontSize={12} color={theme.muted} numberOfLines={2} layout={{ flexShrink: 1 }}>
                {status}
              </Text>
            </View>
          </View>
          {props.selected ? <Icon name="checkmark" size={16} color={theme.foreground} /> : null}
        </Pressable>
        <Pressable
          onPress={() => setEnvironmentPinned(props.environmentId, !props.pinned)}
          layout={{ width: 40, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon
            name="pin"
            size={14}
            color={props.pinned ? theme.foreground : theme.iconMuted}
            opacity={props.pinned ? 1 : 0.45}
          />
        </Pressable>
        <Pressable
          onPress={() => setExpanded(!expanded)}
          layout={{ width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name={expanded ? "chevron.up" : "chevron.down"} size={13} color={theme.iconMuted} />
        </Pressable>
      </View>
      {expanded ? (
        <View layout={{ gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 16 }}>
          {diagnosis === null ? (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {status}
            </Text>
          ) : (
            <ConnectionDiagnosisDetails hostLabel={props.title} diagnosis={diagnosis} />
          )}
          {state.retryAt ? (
            <Text fontSize={14} color={theme.muted} numberOfLines={0}>
              {m(msg`Next reconnect at ${{ time: new Date(state.retryAt).toLocaleTimeString() }}`)}
            </Text>
          ) : null}
          {connection?.phase === "connected" ? null : (
            <Button
              label={m(msg("Reconnect now"))}
              onPress={() => reconnectEnvironment(props.environmentId)}
            />
          )}
        </View>
      ) : null}
    </View>
  );
}

function EnvironmentPicker(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const { targets, allProjects, environmentId, project, workspaceMode, isScratchDraft } =
    useNewChatContext(props.draft);
  const sourceKey = `${environmentId}:${props.draft.threadId}`;
  const attachments = useDraftAttachments(sourceKey);
  const canChooseAuto =
    environmentId !== null &&
    !props.draft.pullRequestReference &&
    attachments.length === 0 &&
    !readComposerDraft(sourceKey).records.length &&
    (isScratchDraft
      ? targets.filter(
          (target) =>
            target.connected &&
            appAtomRegistry.get(serverEnvironment.configValueAtom(target.environmentId))
              ?.scratchWorkspaceRoot,
        ).length > 1 && !isTriagePrompt(readComposerDraft(sourceKey).text)
      : hasSharedRepository(project, allProjects));
  const [autoState, setAutoState] = useState<"idle" | "busy" | "failed">("idle");
  const select = (chosen: EnvironmentId, automatic?: EnvironmentProject) => {
    if (chosen !== environmentId) {
      // The same project on the other machine, matched by title as apps/mobile falls back to.
      const match =
        automatic ??
        allProjects.find(
          (entry) => entry.environmentId === chosen && entry.title === project?.title,
        );
      // A base picked for a new worktree goes along; one the destination lacks falls back below.
      const base =
        match !== undefined && match.workspaceRoot !== "" && workspaceMode === "worktree"
          ? props.draft.baseBranch
          : null;
      updateNewChat({
        environmentId: chosen,
        projectId: match?.id ?? null,
        baseBranch: base,
        repositories: null,
      });
      if (match !== undefined && base !== null) {
        void readRefExists(appAtomRegistry, vcsEnvironment.readRefs, {
          environmentId: chosen,
          cwd: match.workspaceRoot,
          name: base,
        }).then((exists) => {
          const draft = appAtomRegistry.get(newChatDraftAtom);
          if (
            exists === false &&
            draft?.environmentId === chosen &&
            draft.projectId === match.id &&
            draft.baseBranch === base
          )
            updateNewChat({ baseBranch: null });
        });
      }
    }
    navigation.goBack();
  };
  const pickAuto = async () => {
    if (!project || !environmentId || autoState === "busy") return;
    const config = (id: EnvironmentId) =>
      appAtomRegistry.get(serverEnvironment.configValueAtom(id));
    const selection =
      appAtomRegistry.get(composerSettingsAtom({ environmentId, threadId: props.draft.threadId }))
        .modelSelection ?? defaultNewThreadModel(config(environmentId), project);
    if (
      !selection ||
      readComposerDraft(sourceKey).records.length ||
      readDraftAttachments(`${environmentId}:${props.draft.threadId}`).length
    ) {
      setAutoState("failed");
      return;
    }
    setAutoState("busy");
    const target = await pickBalancedProject({
      now: Date.now,
      project,
      projects: allProjects,
      ...(isScratchDraft
        ? {
            openScratch: async (environmentId: EnvironmentId) => {
              const result = await runAtomCommand(
                appAtomRegistry,
                projectEnvironment.openScratch,
                { environmentId, input: {} },
                { reportFailure: false },
              );
              return result._tag === "Success" ? result.value : null;
            },
          }
        : {}),
      selection,
      config,
      connected: new Set(targets.filter((t) => t.connected).map((t) => t.environmentId)),
      read: async (environmentId, signal) => {
        const result = await executeAtomQuery(
          appAtomRegistry,
          serverEnvironment.hostResources({ environmentId, input: {} }),
          { refresh: true, reportFailure: false, signal },
        );
        return result._tag === "Success" ? result.value : null;
      },
    });
    if (!navigation.isFocused() || appAtomRegistry.get(newChatDraftAtom) !== props.draft) {
      setAutoState("idle");
      return;
    }
    if (!target) {
      setAutoState("failed");
      return;
    }
    if (target.environmentId !== environmentId) {
      const ref = { environmentId, threadId: props.draft.threadId };
      const source = `${environmentId}:${ref.threadId}`;
      const destination = `${target.environmentId}:${ref.threadId}`;
      const draft = readComposerDraft(source);
      const other = readComposerDraft(destination);
      if (
        draft.records.length ||
        other.records.length ||
        other.text ||
        readDraftAttachments(destination).length ||
        readDraftAttachments(source).length
      ) {
        setAutoState("failed");
        return;
      }
      setComposerDraftText(destination, draft.text);
      clearComposerDraft(source);
      const resolvedSelection = resolveBalancedModelSelection({
        selection,
        sourceProviders: config(environmentId)?.providers ?? [],
        targetProviders: config(target.environmentId)?.providers ?? [],
        targetSettings: config(target.environmentId)?.settings,
        targetProjectId: target.id,
      });
      appAtomRegistry.set(composerSettingsAtom({ ...ref, environmentId: target.environmentId }), {
        ...appAtomRegistry.get(composerSettingsAtom(ref)),
        modelSelection: resolvedSelection,
      });
    }
    select(target.environmentId, target);
  };
  const pinnedTargets = targets.filter((target) => target.pinned);
  const otherTargets = targets.filter((target) => !target.pinned);
  const renderRows = (items: typeof targets) =>
    items.map((target) => (
      <EnvironmentRow
        key={target.environmentId}
        environmentId={target.environmentId}
        title={target.label}
        pinned={target.pinned}
        selected={target.environmentId === environmentId}
        onPress={() => {
          if (autoState !== "busy") select(target.environmentId);
        }}
      />
    ));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Environment")) }} />
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {canChooseAuto ? (
          <View layout={{ paddingBottom: 16 }}>
            <Button
              tone="secondary"
              disabled={autoState === "busy"}
              label={
                autoState === "busy"
                  ? m(msg("Checking…"))
                  : autoState === "failed"
                    ? m(msg("Unavailable"))
                    : m(msg("Auto"))
              }
              onPress={() => void pickAuto()}
            />
          </View>
        ) : null}
        {pinnedTargets.length > 0 ? (
          <View layout={{ gap: 20 }}>
            <GroupedSection
              key="pinned"
              title={m(msg({ context: "section heading for pinned environments" })`Pinned`)}
            >
              {renderRows(pinnedTargets)}
            </GroupedSection>
            {otherTargets.length > 0 ? (
              <GroupedSection
                key="other"
                title={m(
                  msg({ context: "section heading for unpinned environments" })`Other environments`,
                )}
              >
                {renderRows(otherTargets)}
              </GroupedSection>
            ) : null}
          </View>
        ) : (
          <GroupedSection key="environments">{renderRows(targets)}</GroupedSection>
        )}
      </ScrollPage>
    </View>
  );
}

/** apps/mobile's NewTaskEnvironment picker: each enabled environment with its connection status. */
export function NewChatEnvironmentScreen() {
  const draft = useAtomValue(newChatDraftAtom);
  return draft === null ? null : <EnvironmentPicker draft={draft} />;
}
