import { useGT } from "gt-react-native";
import { useActiveNewTask } from "../../../state/active-new-task";
import { useWindowDimensions } from "react-native";
import { useNavigation } from "@react-navigation/native";
import { openSettings } from "../../settings/settings-navigation";
import { nativeSidebarColumnWidth } from "../../../lib/layout";
import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useSidebarBar, shortcutIcons } from "./SidebarShortcuts";
import { Toolbar } from "../../../components/ui/Toolbar";
import { useControlTheme } from "../../../components/ui/useControlTheme";
import { useWorkspaceTabs } from "./WorkspaceTabsContext";
import { useSelectWorkspaceTab } from "./useSelectWorkspaceTab";
import { useFloatingWorkspaceTabs, useSidebarWorkspaceTabs } from "./useSystemWorkspaceTabBar";
import { useWorkspaceCompose } from "./useWorkspaceCompose";

const PULL_REQUEST_ICON = require("../../../../assets/icons/pull-request.png");
const ISSUE_ICON = require("../../../../assets/icons/issue.png");

export function WorkspaceTabToolbarButtons() {
  const gt = useGT();
  const navigation = useNavigation();
  const { layout } = useAdaptiveWorkspaceLayout();
  const { width } = useWindowDimensions();
  const workspace = useWorkspaceTabs()!;
  const selectTab = useSelectWorkspaceTab();
  const bar = useSidebarBar(
    (layout.usesSplitView ? nativeSidebarColumnWidth(layout) : width) - 76,
    workspace.settingsOpen ? "settings" : workspace.state.selectedTab,
  );
  const selected = bar.active;
  const selectedTint = useControlTheme().colors["--color-primary"];
  return (
    <>
      {bar.visible.map((tab) => (
        <Toolbar.Button
          key={tab}
          identifier={`workspace-tab-${tab}`}
          accessibilityLabel={bar.label(tab)}
          icon={
            tab === "pullRequests"
              ? { type: "image", source: PULL_REQUEST_ICON, tinted: true }
              : tab === "issues"
                ? { type: "image", source: ISSUE_ICON, tinted: true }
                : shortcutIcons[tab]
          }
          tintColor={selected === tab ? selectedTint : undefined}
          onPress={() => selectTab(tab)}
        />
      ))}
      {bar.overflow.length ? (
        <Toolbar.Menu
          identifier="workspace-tab-more"
          icon="ellipsis"
          title={gt`More`}
          accessibilityLabel={gt`More`}
        >
          {bar.overflow.map((tab) => (
            <Toolbar.MenuAction key={tab} icon={shortcutIcons[tab]} onPress={() => selectTab(tab)}>
              <Toolbar.Label>{bar.label(tab)}</Toolbar.Label>
            </Toolbar.MenuAction>
          ))}
          <Toolbar.MenuAction
            icon="slider.horizontal.3"
            onPress={() => openSettings(navigation, "SettingsAppearance")}
          >
            <Toolbar.Label>{gt`Customize sidebar`}</Toolbar.Label>
          </Toolbar.MenuAction>
        </Toolbar.Menu>
      ) : null}
    </>
  );
}

export function useSectionHeaderCompose() {
  const sidebarTabs = useSidebarWorkspaceTabs();
  const floatingTabs = useFloatingWorkspaceTabs();
  const compose = useWorkspaceCompose();
  const activeNewTask = useActiveNewTask();
  return compose !== null && sidebarTabs !== "picker" && !floatingTabs && activeNewTask === null
    ? compose
    : null;
}

export function WorkspaceSectionToolbar({
  showCompose = true,
}: {
  readonly showCompose?: boolean;
}) {
  const sidebarTabs = useSidebarWorkspaceTabs();
  const compose = useSectionHeaderCompose();
  return (
    <>
      {showCompose && compose !== null ? (
        <Toolbar placement="right">
          <Toolbar.Button
            identifier="workspace-compose"
            accessibilityLabel={compose.label}
            icon="square.and.pencil"
            onPress={compose.onPress}
            separateBackground
          />
        </Toolbar>
      ) : null}
      {sidebarTabs === "toolbar" ? (
        <Toolbar placement="bottom">
          <WorkspaceTabToolbarButtons />
        </Toolbar>
      ) : null}
    </>
  );
}
