// Journey: verifies Settings -> Features real UI navigation, switch independence,
// persistence across reload, per-row and full reset, and visible UI effects.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/feature-controls.mjs
import { FIXTURE_THREAD_TITLE, STEP_TIMEOUT_MS, journey, waitForAppReady } from "./support.mjs";

const FEATURE_CONTROL_KEYS = [
  "turnBookmarks",
  "threadTags",
  "workTimestamps",
  "stickySectionHeaders",
  "musicVisualizer",
  "duplicateView",
  "notificationCenter",
  "supernovaWorkspace",
  "modelEvalsSidebarPill",
  "environmentPatchDetails",
];

const FIXTURE_MESSAGE_TEXT = "The release opens and shows this thread.";

async function settleAnimations(page) {
  await page.evaluate(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.all(
      document.getAnimations({ subtree: true }).map((anim) => anim.finished.catch(() => undefined)),
    );
  });
}

async function openFixtureThread(page) {
  const thread = page.locator("li[data-thread-item]", { hasText: FIXTURE_THREAD_TITLE });
  await thread.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await thread.click();
  await page.getByText(FIXTURE_MESSAGE_TEXT).first().waitFor({
    state: "visible",
    timeout: STEP_TIMEOUT_MS,
  });
}

async function openFeatureControlsSettings(page) {
  const settingsButton = page.getByRole("button", { name: /Settings/i }).first();
  await settingsButton.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await settingsButton.click();

  const settingsModal = page.locator('[data-app-modal][aria-label="Settings"]');
  await settingsModal.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

  const featuresNav = settingsModal.locator('[data-settings-section="/settings/features"]');
  await featuresNav.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await featuresNav.click();

  await settingsModal
    .getByTestId("feature-control-turnBookmarks")
    .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await settleAnimations(page);
  return settingsModal;
}

async function closeSettingsModal(page, settingsModal) {
  const closeButton = settingsModal.locator("header").getByRole("button", { name: "Close" });
  await closeButton.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await closeButton.click();
  await settingsModal.waitFor({ state: "hidden", timeout: STEP_TIMEOUT_MS });
  await settleAnimations(page);
}

async function assertSwitchStates(settingsModal, disabledKeys) {
  const disabled = new Set(disabledKeys);
  const switchCount = await settingsModal.locator('[role="switch"]').count();
  if (switchCount !== FEATURE_CONTROL_KEYS.length) {
    throw new Error(
      `expected ${FEATURE_CONTROL_KEYS.length} feature switches, found ${switchCount}`,
    );
  }

  for (const key of FEATURE_CONTROL_KEYS) {
    const expected = disabled.has(key) ? "false" : "true";
    const toggle = settingsModal.getByTestId(`feature-control-${key}`);
    await toggle.waitFor({ state: "attached", timeout: STEP_TIMEOUT_MS });
    const actual = await toggle.getAttribute("aria-checked");
    if (actual !== expected) {
      throw new Error(
        `expected feature-control-${key} aria-checked=${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      );
    }
  }
}

async function waitForSwitchState(settingsModal, key, expected) {
  const toggle = settingsModal.getByTestId(`feature-control-${key}`);
  const deadline = Date.now() + STEP_TIMEOUT_MS;
  while ((await toggle.getAttribute("aria-checked")) !== expected) {
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for feature-control-${key} aria-checked=${JSON.stringify(expected)}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function assertVisibleEffects(page, { notificationBell, turnBookmarks }) {
  const bell = page.getByTestId("notification-center-trigger");
  const bookmarksPill = page.getByTestId("thread-bookmarks-pill");

  if (notificationBell) {
    await bell.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  } else {
    await bell.waitFor({ state: "detached", timeout: STEP_TIMEOUT_MS });
  }

  if (turnBookmarks) {
    await bookmarksPill.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  } else {
    await bookmarksPill.waitFor({ state: "detached", timeout: STEP_TIMEOUT_MS });
  }
}

await journey("feature-controls", async ({ page, screenshot }, step) => {
  await page.setViewportSize({ width: 1280, height: 900 });

  step(`opening "${FIXTURE_THREAD_TITLE}" and verifying default visible features`);
  await openFixtureThread(page);
  await assertVisibleEffects(page, { notificationBell: true, turnBookmarks: true });
  await settleAnimations(page);
  console.log(await screenshot("01-baseline-features-enabled"));

  step("navigating to Settings -> Features and verifying all 10 switches default to on");
  let settingsModal = await openFeatureControlsSettings(page);
  await assertSwitchStates(settingsModal, []);
  const restoreButton = settingsModal.getByTestId("feature-controls-restore-defaults");
  if ((await restoreButton.count()) !== 0) {
    throw new Error("expected Restore defaults button to be hidden when all controls are default");
  }
  console.log(await screenshot("02-settings-features-default"));

  step("disabling Notification center only and verifying switch and UI independence");
  await settingsModal.getByTestId("feature-control-notificationCenter").click();
  await waitForSwitchState(settingsModal, "notificationCenter", "false");
  await assertSwitchStates(settingsModal, ["notificationCenter"]);
  await restoreButton.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });
  await settingsModal
    .getByRole("button", { name: "Reset Notification center to default" })
    .waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

  await closeSettingsModal(page, settingsModal);
  await assertVisibleEffects(page, { notificationBell: false, turnBookmarks: true });
  console.log(await screenshot("03-notification-center-disabled"));

  step("disabling Turn bookmarks too while leaving the remaining 8 controls enabled");
  settingsModal = await openFeatureControlsSettings(page);
  await settingsModal.getByTestId("feature-control-turnBookmarks").click();
  await waitForSwitchState(settingsModal, "turnBookmarks", "false");
  await assertSwitchStates(settingsModal, ["notificationCenter", "turnBookmarks"]);
  console.log(await screenshot("04-settings-features-modified"));

  await closeSettingsModal(page, settingsModal);
  await assertVisibleEffects(page, { notificationBell: false, turnBookmarks: false });
  console.log(await screenshot("05-both-features-disabled"));

  step("reloading the renderer and verifying disabled controls and hidden UI persist");
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForAppReady(page);
  await openFixtureThread(page);
  await assertVisibleEffects(page, { notificationBell: false, turnBookmarks: false });

  settingsModal = await openFeatureControlsSettings(page);
  await assertSwitchStates(settingsModal, ["notificationCenter", "turnBookmarks"]);
  console.log(await screenshot("06-settings-features-after-reload"));

  step("resetting Notification center individually, then restoring all defaults");
  await settingsModal.getByRole("button", { name: "Reset Notification center to default" }).click();
  await waitForSwitchState(settingsModal, "notificationCenter", "true");
  await assertSwitchStates(settingsModal, ["turnBookmarks"]);
  await restoreButton.waitFor({ state: "visible", timeout: STEP_TIMEOUT_MS });

  await restoreButton.click();
  await waitForSwitchState(settingsModal, "turnBookmarks", "true");
  await assertSwitchStates(settingsModal, []);
  await restoreButton.waitFor({ state: "detached", timeout: STEP_TIMEOUT_MS });

  await closeSettingsModal(page, settingsModal);
  await assertVisibleEffects(page, { notificationBell: true, turnBookmarks: true });
  console.log(await screenshot("07-features-restored"));

  step("reloading after reset and verifying restored features stay enabled");
  await page.reload({ waitUntil: "domcontentloaded" });
  await waitForAppReady(page);
  await openFixtureThread(page);
  await assertVisibleEffects(page, { notificationBell: true, turnBookmarks: true });
});
