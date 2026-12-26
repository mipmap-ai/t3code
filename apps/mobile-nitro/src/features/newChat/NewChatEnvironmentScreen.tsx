import { useDraftAttachments } from "../../state/composerAttachments.ts";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { startWorktreeBaseCheck } from "@t3tools/client-runtime/state/vcs";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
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
import { alert } from "../../ui/uikit.ts";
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
import { autoEnvironmentEligible, setNewChatAutoEnvironment } from "./autoEnvironment.ts";
import { useNewChatContext } from "./newChatContext.ts";

function EnvironmentRow(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly pinned: boolean;
  readonly neverAuto: boolean;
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
                {props.neverAuto ? [status, m(msg("Never auto"))].join(" · ") : status}
              </Text>
            </View>
          </View>
          {props.selected ? <Icon name="checkmark" size={16} color={theme.foreground} /> : null}
        </Pressable>
        <Pressable
          onPress={() => setEnvironmentPinned(props.environmentId, !props.pinned)}
          accessibilityTitle={
            props.pinned
              ? m(msg`Unpin ${{ title: props.title }}`)
              : m(msg`Pin ${{ title: props.title }}`)
          }
          layout={{ width: 40, minHeight: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="pin" size={14} color={props.pinned ? theme.foreground : theme.iconMuted} />
        </Pressable>
        <Pressable
          onPress={() => setExpanded(!expanded)}
          accessibilityTitle={
            expanded
              ? m(msg`Collapse details for ${{ environment: props.title }}`)
              : m(msg`Expand details for ${{ environment: props.title }}`)
          }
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

function AutoEnvironmentRow(props: { readonly selected: boolean; readonly onPress: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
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
      <Icon name="bolt.circle" size={20} color={theme.iconMuted} />
      <View layout={{ flex: 1, gap: 4 }}>
        <Text
          fontSize={16}
          fontWeight="medium"
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="label"
        >
          {m(msg("Auto"))}
        </Text>
        <Text fontSize={12} color={theme.muted} numberOfLines={2}>
          {m(msg("Runs on the least busy machine when you send"))}
        </Text>
      </View>
      {props.selected ? <Icon name="checkmark" size={16} color={theme.foreground} /> : null}
    </Pressable>
  );
}

/**
 * The open copy of a project on another machine, by the repository key Auto uses. A title only
 * chooses between copies, or stands in when either side's repository is unknown.
 */
function projectCopyOn(
  environmentId: EnvironmentId,
  project: EnvironmentProject | null,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  const keyOf = (entry: EnvironmentProject | null) =>
    entry?.repositoryIdentity ? repositoryGroupingKeyOf(entry.repositoryIdentity) : null;
  const key = keyOf(project);
  const isCopy = (entry: EnvironmentProject) => key !== null && keyOf(entry) === key;
  const open = projects.filter(
    (entry) => entry.environmentId === environmentId && entry.archivedAt == null,
  );
  const sameTitle = open.filter((entry) => entry.title === project?.title);
  return (
    sameTitle.find(isCopy) ??
    open.find(isCopy) ??
    sameTitle.find((entry) => key === null || keyOf(entry) === null)
  );
}

function EnvironmentPicker(props: { readonly draft: NewChatDraft }) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const context = useNewChatContext(props.draft);
  const { targets, allProjects, environmentId, project, workspaceMode } = context;
  const attachments = useDraftAttachments(`${environmentId}:${props.draft.threadId}`);
  const canChooseAuto = autoEnvironmentEligible(
    { draft: props.draft, ...context },
    attachments.length,
  );
  const autoSelected = canChooseAuto && props.draft.autoEnvironment === true;
  const chooseAuto = () => {
    setNewChatAutoEnvironment(true);
    navigation.goBack();
  };
  const select = (chosen: EnvironmentId) => {
    setNewChatAutoEnvironment(false);
    if (chosen !== environmentId) {
      const match = projectCopyOn(chosen, project, allProjects);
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
        void startWorktreeBaseCheck(
          props.draft.threadId,
          appAtomRegistry,
          vcsEnvironment.readRefs,
          {
            environmentId: chosen,
            cwd: match.workspaceRoot,
            name: base,
          },
        ).then((answer) => {
          const draft = appAtomRegistry.get(newChatDraftAtom);
          if (
            answer?.branch === base ||
            draft?.environmentId !== chosen ||
            draft.projectId !== match.id ||
            draft.baseBranch !== base
          )
            return;
          if (answer !== null) {
            updateNewChat({ baseBranch: null });
            return;
          }
          const machine =
            targets.find((target) => target.environmentId === chosen)?.label ??
            m(msg("Environment"));
          alert(
            m(msg("Could not check base branch")),
            m(
              msg`The thread can only start on ${{ machine }} if it has the branch "${{ branch: base }}".`,
            ),
          );
        });
      }
    }
    navigation.goBack();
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
        neverAuto={context.autoExcludedEnvironments.includes(target.environmentId)}
        selected={!autoSelected && target.environmentId === environmentId}
        onPress={() => select(target.environmentId)}
      />
    ));
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Environment")) }} />
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {canChooseAuto ? (
          <View layout={{ paddingBottom: 20 }}>
            <GroupedSection key="auto">
              <AutoEnvironmentRow selected={autoSelected} onPress={chooseAuto} />
            </GroupedSection>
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
