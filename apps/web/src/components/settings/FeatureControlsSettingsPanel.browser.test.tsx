import { describe, expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import {
  DEFAULT_FEATURE_CONTROLS,
  FEATURE_CONTROL_KEYS,
  FEATURE_CONTROLS_STORAGE_KEY,
  getFeatureControls,
  resetFeatureControls,
  resetFeatureControlsCacheForTests,
} from "../../featureControls";
import { render } from "../../../test/render";
import { FeatureControlsSettingsPanel } from "./FeatureControlsSettingsPanel";

function withCleanFeatureControls(): Disposable {
  window.localStorage.removeItem(FEATURE_CONTROLS_STORAGE_KEY);
  resetFeatureControlsCacheForTests();
  return {
    [Symbol.dispose]() {
      resetFeatureControls();
      window.localStorage.removeItem(FEATURE_CONTROLS_STORAGE_KEY);
      resetFeatureControlsCacheForTests();
    },
  };
}

describe("FeatureControlsSettingsPanel", () => {
  it("renders all 10 optional local controls enabled by default and distinguishes server and infrastructure items", async () => {
    using _cleanup = withCleanFeatureControls();
    await using screen = await render(<FeatureControlsSettingsPanel />);

    const switches = screen.container.querySelectorAll('[role="switch"]');
    expect(switches.length).toBe(FEATURE_CONTROL_KEYS.length);

    for (const key of FEATURE_CONTROL_KEYS) {
      const toggle = screen.getByTestId(`feature-control-${key}`);
      await expect.element(toggle).toHaveAttribute("aria-checked", "true");
    }

    // Server-managed services and infrastructure are informational only (no misleading switches).
    await expect.element(screen.getByText("Server & remote services")).toBeVisible();
    await expect.element(screen.getByText("Required & build infrastructure")).toBeVisible();
    await expect.element(screen.getByText("Picks")).toBeVisible();
    await expect.element(screen.getByText("Move thread to project")).toBeVisible();
    await expect.element(screen.getByText("Hidden automation threads")).toBeVisible();
    await expect.element(screen.getByText("App & patch updates")).toBeVisible();
    await expect.element(screen.getByText("Journey verification kit")).toBeVisible();
  });

  it("persists independent toggle combinations and restores defaults", async () => {
    using _cleanup = withCleanFeatureControls();
    await using screen = await render(<FeatureControlsSettingsPanel />);

    await userEvent.click(screen.getByTestId("feature-control-turnBookmarks"));
    await userEvent.click(screen.getByTestId("feature-control-musicVisualizer"));
    await userEvent.click(screen.getByTestId("feature-control-supernovaWorkspace"));

    await expect
      .element(screen.getByTestId("feature-control-turnBookmarks"))
      .toHaveAttribute("aria-checked", "false");
    await expect
      .element(screen.getByTestId("feature-control-musicVisualizer"))
      .toHaveAttribute("aria-checked", "false");
    await expect
      .element(screen.getByTestId("feature-control-supernovaWorkspace"))
      .toHaveAttribute("aria-checked", "false");
    await expect
      .element(screen.getByTestId("feature-control-threadTags"))
      .toHaveAttribute("aria-checked", "true");

    expect(getFeatureControls()).toEqual({
      ...DEFAULT_FEATURE_CONTROLS,
      turnBookmarks: false,
      musicVisualizer: false,
      supernovaWorkspace: false,
    });

    await userEvent.click(screen.getByTestId("feature-controls-restore-defaults"));

    for (const key of FEATURE_CONTROL_KEYS) {
      await expect
        .element(screen.getByTestId(`feature-control-${key}`))
        .toHaveAttribute("aria-checked", "true");
    }
    expect(getFeatureControls()).toEqual(DEFAULT_FEATURE_CONTROLS);
    expect(window.localStorage.getItem(FEATURE_CONTROLS_STORAGE_KEY)).toBeNull();
  });
});
