import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { RotateCcwIcon } from "lucide-react";

import {
  type FeatureControlKey,
  hasModifiedFeatureControls,
  resetFeatureControls,
  setFeatureEnabled,
  useFeatureControls,
} from "../../featureControls";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { type SettingsSearchItemId, useSearchableSetting } from "./settingsSearch";

interface ToggleControlRowProps {
  readonly searchId: SettingsSearchItemId;
  readonly featureKey: FeatureControlKey;
  readonly checked: boolean;
  readonly description: string;
  readonly ariaLabel: string;
  readonly resetAriaLabel: string;
}

function FeatureToggleRow({
  searchId,
  featureKey,
  checked,
  description,
  ariaLabel,
  resetAriaLabel,
}: ToggleControlRowProps) {
  const setting = useSearchableSetting();
  return (
    <SettingsRow
      {...setting(searchId)}
      devicePreference
      description={description}
      resetAction={
        !checked ? (
          <SettingResetButton
            ariaLabel={resetAriaLabel}
            onClick={() => setFeatureEnabled(featureKey, true)}
          />
        ) : null
      }
      control={
        <Switch
          checked={checked}
          onCheckedChange={(nextChecked) => setFeatureEnabled(featureKey, Boolean(nextChecked))}
          aria-label={ariaLabel}
          data-testid={`feature-control-${featureKey}`}
        />
      }
    />
  );
}

export function FeatureControlsSettingsPanel() {
  const gt = useGT();
  const controls = useFeatureControls();
  const hasChanges = hasModifiedFeatureControls(controls);

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="local-features"
        title={gt`Optional local features`}
        description={gt`Turn optional desktop and web features on or off on this device. Turning a feature off hides its entry points and pauses its local shortcuts or effects without deleting saved data.`}
        headerAction={
          hasChanges ? (
            <Button
              size="xs"
              variant="ghost"
              data-testid="feature-controls-restore-defaults"
              onClick={() => resetFeatureControls()}
            >
              <RotateCcwIcon className="size-3.5" />
              <T>Restore defaults</T>
            </Button>
          ) : null
        }
      >
        <FeatureToggleRow
          searchId="feature-turn-bookmarks"
          featureKey="turnBookmarks"
          checked={controls.turnBookmarks}
          ariaLabel={gt`Turn bookmarks`}
          resetAriaLabel={gt`Reset Turn bookmarks to default`}
          description={gt`Show the thread header bookmark control, assistant turn bookmark buttons, minimap bookmark highlights, and previous/next bookmark shortcuts. Saved bookmarks stay intact on the server.`}
        />
        <FeatureToggleRow
          searchId="feature-thread-tags"
          featureKey="threadTags"
          checked={controls.threadTags}
          ariaLabel={gt`Thread tags`}
          resetAriaLabel={gt`Reset Thread tags to default`}
          description={gt`Show thread tag chips in the chat header, collapsible tag sections in the sidebar, and the Tags menu action. Existing tags and tag colors remain preserved on the server.`}
        />
        <FeatureToggleRow
          searchId="feature-work-timestamps"
          featureKey="workTimestamps"
          checked={controls.workTimestamps}
          ariaLabel={gt`Work timestamps`}
          resetAriaLabel={gt`Reset Work timestamps to default`}
          description={gt`Show the local completion time next to finished turn durations in the timeline and schedule midnight date rollover updates.`}
        />
        <FeatureToggleRow
          searchId="feature-sticky-section-headers"
          featureKey="stickySectionHeaders"
          checked={controls.stickySectionHeaders}
          ariaLabel={gt`Sticky section headers`}
          resetAriaLabel={gt`Reset Sticky section headers to default`}
          description={gt`Show the Active section header row and thread count in the desktop sidebar. Mobile sticky headers remain managed by the mobile app, and built-in themes stay available in Appearance.`}
        />
        <FeatureToggleRow
          searchId="feature-music-visualizer"
          featureKey="musicVisualizer"
          checked={controls.musicVisualizer}
          ariaLabel={gt`Music visualizer`}
          resetAriaLabel={gt`Reset Music visualizer to default`}
          description={gt`Show the composer audio visualizer and controls. Turning this off stops audio/microphone streams, now-playing polling, and canvas animation while keeping your saved visualizer preset.`}
        />
        <FeatureToggleRow
          searchId="feature-duplicate-view"
          featureKey="duplicateView"
          checked={controls.duplicateView}
          ariaLabel={gt`Duplicate view`}
          resetAriaLabel={gt`Reset Duplicate view to default`}
          description={gt`Allow opening the current thread side by side in the right panel from the surface launcher, tab menu, or Duplicate View shortcut. Existing thread history is unaffected.`}
        />
        <FeatureToggleRow
          searchId="feature-notification-center"
          featureKey="notificationCenter"
          checked={controls.notificationCenter}
          ariaLabel={gt`Notification center`}
          resetAriaLabel={gt`Reset Notification center to default`}
          description={gt`Show the in-app notification bell and record local inbox alerts. Existing inbox items are preserved when off. OS and toast notifications stay controlled in General settings.`}
        />
        <FeatureToggleRow
          searchId="feature-waiting-on-you"
          featureKey="waitingOnYou"
          checked={controls.waitingOnYou}
          ariaLabel={gt`Waiting on you`}
          resetAriaLabel={gt`Reset Waiting on you to default`}
          description={gt`Show how many threads wait on your answer, and answer them from one list. Questions and approvals stay available in their threads when off.`}
        />
        <FeatureToggleRow
          searchId="feature-supernova-workspace"
          featureKey="supernovaWorkspace"
          checked={controls.supernovaWorkspace}
          ariaLabel={gt`Supernova workspace`}
          resetAriaLabel={gt`Reset Supernova workspace to default`}
          description={gt`Show the sidebar All/Tags/Running/Favorites filters and inline turn file edit and test summaries. Saved filters and the Supernova theme stay intact.`}
        />
      </SettingsSection>

      <SettingsSection
        id="local-status-views"
        title={gt`Local status & metadata views`}
        description={gt`These controls change only local UI indicators and client-side polling. They do not disable server capabilities or remote services.`}
      >
        <FeatureToggleRow
          searchId="feature-model-evals-sidebar-pill"
          featureKey="modelEvalsSidebarPill"
          checked={controls.modelEvalsSidebarPill}
          ariaLabel={gt`Model evals sidebar status`}
          resetAriaLabel={gt`Reset Model evals sidebar status to default`}
          description={gt`Show the Model Evals status pill in the sidebar and poll its status endpoint in the background. Server-side Model Routing, MCP tools, and Settings -> Model Routing stay active.`}
        />
        <FeatureToggleRow
          searchId="feature-environment-patch-details"
          featureKey="environmentPatchDetails"
          checked={controls.environmentPatchDetails}
          ariaLabel={gt`Environment patch details`}
          resetAriaLabel={gt`Reset Environment patch details to default`}
          description={gt`Show installed patch counts and patch detail disclosures in Settings -> Environments. Connected servers continue reporting their capabilities normally.`}
        />
      </SettingsSection>

      <SettingsSection
        id="server-remote-services"
        title={gt`Server & remote services`}
        description={gt`These capabilities run on connected environments and MCP servers. Local web settings cannot turn them off; hiding their UI here would not stop server execution.`}
      >
        <SettingsRow
          id="feature-service-model-routing"
          title={gt`Model routing`}
          description={gt`Eval-driven routing, quota health, and model routing MCP tools run on the server. Manage routing configuration in Settings -> Model Routing.`}
          control={
            <div className="flex items-center gap-2">
              <Badge variant="outline" size="sm">
                <T>Server-managed</T>
              </Badge>
              <Button size="xs" variant="outline" render={<Link to="/settings/model-routing" />}>
                <T>Open settings</T>
              </Button>
            </div>
          }
        />
        <SettingsRow
          id="feature-service-picks"
          title={gt`Picks`}
          description={gt`The request_picks MCP tool, blind option shuffling, and batch storage run on the server. The Picks inbox stays available so required agent requests are never silently hidden.`}
          control={
            <Badge variant="outline" size="sm">
              <T>Server-managed</T>
            </Badge>
          }
        />
        <SettingsRow
          id="feature-service-thread-move"
          title={gt`Move thread to project`}
          description={gt`The t3_thread_move MCP tool and thread.project.move orchestration command run on the server with no local web UI toggle.`}
          control={
            <Badge variant="outline" size="sm">
              <T>Server-managed</T>
            </Badge>
          }
        />
        <SettingsRow
          id="feature-service-thread-visibility"
          title={gt`Hidden automation threads`}
          description={gt`Hidden thread launch and listing filters are enforced by server orchestration and MCP handlers rather than local web settings.`}
          control={
            <Badge variant="outline" size="sm">
              <T>Server-managed</T>
            </Badge>
          }
        />
      </SettingsSection>

      <SettingsSection
        id="required-infrastructure"
        title={gt`Required & build infrastructure`}
        description={gt`Built into app delivery and verification; not user-toggleable from web settings.`}
      >
        <SettingsRow
          id="feature-infra-updates"
          title={gt`App & patch updates`}
          description={gt`Desktop and mobile update checks and installation are managed by the app delivery pipeline and release channel settings.`}
          control={
            <Badge variant="secondary" size="sm">
              <T>Infrastructure</T>
            </Badge>
          }
        />
        <SettingsRow
          id="feature-infra-journey-kit"
          title={gt`Journey verification kit`}
          description={gt`Automated build and verification harness used during packaging and testing; not an interactive runtime feature.`}
          control={
            <Badge variant="secondary" size="sm">
              <T>Infrastructure</T>
            </Badge>
          }
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}
