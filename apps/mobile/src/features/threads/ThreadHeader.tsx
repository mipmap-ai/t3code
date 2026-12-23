import { useGT, useMessages } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { AuthOrchestrationOperateScope, EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { serverEnvironment } from "../../state/server";
import { shellEnvironment } from "../../state/shell";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";

import { AppBar } from "../../components/ui/AppBar";
import type { AppBarAction, AppBarMenu } from "../../components/ui/AppBar.types";
import { IconButton } from "../../components/ui/IconButton";
import {
  useAdaptiveWorkspaceLayout,
  useWorkspacePaneState,
} from "../layout/AdaptiveWorkspaceLayout";
import type { ThreadInspectorMode } from "./thread-inspector-navigation";
import { useWorkspaceBackNavigation } from "../layout/workspace/useAndroidWorkspaceNavigation";
import {
  threadTerminalMenu,
  useThreadGitMenuDefinition,
  type ThreadGitControlsProps,
} from "./ThreadGitControls";

function ThreadFavoriteButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}) {
  const gt = useGT();
  const favorite = useAtomValue(
    serverEnvironment.threadFavoritesAtom(props.environmentId),
    (entries) => (entries === null ? null : entries[props.threadId] === true),
  );
  const canFavorite = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  if (favorite === null || (!canFavorite && !favorite)) return null;
  return (
    <IconButton
      accessibilityLabel={favorite ? gt`Remove from favorites` : gt`Add to favorites`}
      icon={favorite ? "star.fill" : "star"}
      selected={favorite}
      disabled={!canFavorite}
      tintColorClassName={favorite ? "accent-warning-foreground" : "accent-header-foreground"}
      onPress={() => {
        void updateSettings({
          environmentId: props.environmentId,
          input: { patch: { favoriteThreads: { [props.threadId]: favorite ? null : true } } },
        });
      }}
    />
  );
}

export function ThreadHeader(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly subtitleAccent?: boolean;
  readonly gitControls: ThreadGitControlsProps;
  readonly onReturnToThread?: () => void;
  readonly draft?: boolean;
  readonly hasThreadCwd: boolean;
  readonly cwd: string | null;
  readonly inspectorMode: ThreadInspectorMode | null;
  readonly onOpenFilesInspector: () => void;
  readonly hasSubagents?: boolean;
  readonly onOpenAgentsInspector?: () => void;
  readonly tagCount?: number;
  readonly onOpenTags?: () => void;
  readonly bookmarkCount?: number;
  readonly onOpenBookmarks?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const goBack = useWorkspaceBackNavigation();
  const { toggleAuxiliaryPane } = useAdaptiveWorkspaceLayout();
  const { panes } = useWorkspacePaneState();
  const gitMenu = useThreadGitMenuDefinition(props.gitControls);
  const terminalMenu = threadTerminalMenu(props.gitControls, m);
  const environmentId = EnvironmentId.make(String(props.gitControls.environmentId));
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  const filesVisible = props.inspectorMode === "files" && panes.auxiliaryPaneVisible;
  const agentsVisible = props.inspectorMode === "agents" && panes.auxiliaryPaneVisible;
  const actions: AppBarAction[] = [];
  if (props.onOpenTags) {
    actions.push({
      accessibilityLabel: gt`Thread tags`,
      icon: "tag",
      selected: (props.tagCount ?? 0) > 0,
      separateBackground: false,
      onPress: props.onOpenTags,
    });
  }
  if (props.onOpenBookmarks) {
    const hasBookmarks = (props.bookmarkCount ?? 0) > 0;
    actions.push({
      accessibilityLabel: hasBookmarks
        ? `${gt`Bookmarks`} (${props.bookmarkCount})`
        : gt`Bookmarks`,
      icon: hasBookmarks ? "bookmark.fill" : "bookmark",
      selected: hasBookmarks,
      disabled: !hasBookmarks,
      separateBackground: false,
      onPress: props.onOpenBookmarks,
    });
  }
  if (props.hasSubagents && props.onOpenAgentsInspector) {
    actions.push({
      accessibilityLabel: gt`Agents`,
      icon: "person.2",
      selected: agentsVisible,
      separateBackground: false,
      onPress: agentsVisible ? toggleAuxiliaryPane : props.onOpenAgentsInspector,
    });
  }
  if (props.hasThreadCwd) {
    actions.push({
      accessibilityLabel: filesVisible ? gt`Close files` : gt`Open files`,
      icon: "folder",
      selected: filesVisible,
      disabled: !props.gitControls.canOpenFiles,
      separateBackground: false,
      onPress: filesVisible ? toggleAuxiliaryPane : props.onOpenFilesInspector,
    });
  }
  if (props.cwd && serverConfig?.availableEditors.includes("devin")) {
    actions.push({
      accessibilityLabel: gt`Open in ${{ editor: "Devin" }}`,
      icon: "desktopcomputer",
      subtitle: serverConfig.environment.label,
      overflowOnly: true,
      disabled: !canOperate,
      onPress: async () => {
        if (!props.cwd || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
          return;
        const result = await openInEditor({
          environmentId,
          input: { cwd: props.cwd, editor: "devin" },
        });
        if (AsyncResult.isFailure(result)) {
          Dialog.alert(gt`Open in ${{ editor: "Devin" }}`, String(Cause.squash(result.cause)));
        }
      },
    });
  }
  // Android gives the terminal button's place to the favorite star; its entries stay in overflow.
  const isAndroid = Platform.OS === "android";
  if (isAndroid) {
    const groups = (terminalMenu?.items ?? []).filter(
      (group) => group.id !== "scripts" || props.gitControls.projectScripts.length > 0,
    );
    for (const group of groups) {
      for (const item of "items" in group ? group.items : []) {
        if ("items" in item) continue;
        actions.push({
          accessibilityLabel: item.title,
          icon: "terminal",
          subtitle: item.subtitle,
          disabled: item.disabled,
          overflowOnly: true,
          onPress: item.onPress,
        });
      }
    }
  }
  const menus = [gitMenu, isAndroid ? null : terminalMenu].filter(
    (menu): menu is AppBarMenu => menu !== null,
  );

  return (
    <AppBar
      title={props.title}
      subtitle={props.subtitle}
      subtitleAccent={props.subtitleAccent}
      onBackToList={goBack}
      backInsteadOfFloatingSidebar
      backInSplitView={
        props.onReturnToThread
          ? {
              accessibilityLabel: gt`Return to chat`,
              icon: "chevron.left",
              onPress: props.onReturnToThread,
            }
          : undefined
      }
      actions={actions}
      menus={menus}
      trailing={
        isAndroid && !props.draft ? (
          <ThreadFavoriteButton
            environmentId={environmentId}
            threadId={String(props.gitControls.threadId)}
          />
        ) : undefined
      }
      hideBottomBorder
    />
  );
}
