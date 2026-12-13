// Journey: proves the desktop sidebar renders the Active section header and thread count under the
// built-in stock Archduke theme, and lists Archduke in Settings -> Appearance.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/sticky-section-headers.mjs
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { FIXTURE_DB, FIXTURE_THREAD_TITLE, STEP_TIMEOUT_MS, journey } from "./support.mjs";

const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
NodeFS.mkdirSync(parent, { recursive: true });
const base = NodeFS.mkdtempSync(NodePath.join(parent, "t3-sticky-headers-"));
const t3Home = NodePath.join(base, "t3");
NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
NodeFS.writeFileSync(
  NodePath.join(t3Home, "userdata/settings.json"),
  JSON.stringify({
    sidebarAutoSettleAfterDays: null,
    defaultTheme: "archduke",
    defaultThemeSetAt: "2026-12-10T00:00:00.000Z",
  }),
);

try {
  await journey(
    "sticky-section-headers",
    async ({ page, screenshot }, step) => {
      await page.setViewportSize({ width: 1280, height: 900 });

      step(`waiting for "${FIXTURE_THREAD_TITLE}" in the sidebar`);
      const thread = page.locator("li[data-thread-item]", { hasText: FIXTURE_THREAD_TITLE });
      await thread.waitFor({ timeout: STEP_TIMEOUT_MS });

      step("verifying built-in Archduke theme and Active header thread count");
      await page.waitForFunction(
        () => document.documentElement.dataset.themeId === "archduke",
        undefined,
        { timeout: STEP_TIMEOUT_MS },
      );

      const divider = page.getByTestId("sidebar-pinned-divider");
      await divider.waitFor({ timeout: STEP_TIMEOUT_MS });
      const activeCount = page.getByTestId("sidebar-active-count");
      await activeCount.waitFor({ timeout: STEP_TIMEOUT_MS });

      const metrics = await page.evaluate(() => {
        const dividerEl = document.querySelector('[data-testid="sidebar-pinned-divider"]');
        const rowEl = dividerEl?.querySelector('[data-testid="sidebar-active-header-row"]');
        const chipEl = rowEl?.querySelector(":scope > span:first-child");
        const ruleEl = rowEl?.querySelector(":scope > span[aria-hidden]");
        const pillEl = rowEl?.querySelector('[data-testid="sidebar-active-count"]');
        return {
          themeId: document.documentElement.dataset.themeId ?? null,
          attrCount: dividerEl?.getAttribute("data-active-count") ?? null,
          pillText: pillEl?.textContent?.trim() ?? null,
          chipBg: chipEl ? getComputedStyle(chipEl).backgroundColor : null,
          ruleVisibility: ruleEl ? getComputedStyle(ruleEl).visibility : null,
          pillHeight: pillEl ? Math.round(pillEl.getBoundingClientRect().height) : 0,
        };
      });

      if (metrics.themeId !== "archduke") {
        throw new Error(`expected data-theme-id="archduke", got ${JSON.stringify(metrics)}`);
      }
      if (metrics.attrCount !== "2" || metrics.pillText !== "2") {
        throw new Error(`expected Active thread count "2", got ${JSON.stringify(metrics)}`);
      }
      if (metrics.chipBg !== "rgb(21, 128, 61)" && metrics.chipBg !== "rgb(52, 199, 107)") {
        throw new Error(`expected Archduke green Active chip fill, got ${JSON.stringify(metrics)}`);
      }
      if (metrics.ruleVisibility !== "visible" || metrics.pillHeight <= 0) {
        throw new Error(
          `expected visible Active rule and count pill, got ${JSON.stringify(metrics)}`,
        );
      }
      await screenshot("01-sidebar-archduke-active-count");

      step("verifying Archduke in Settings -> Appearance");
      const settingsButton = page.getByRole("button", { name: /Settings/i }).first();
      await settingsButton.waitFor({ timeout: STEP_TIMEOUT_MS });
      await settingsButton.click();
      const appearanceNav = page.locator('[data-settings-section="/settings/appearance"]');
      await appearanceNav.waitFor({ timeout: STEP_TIMEOUT_MS });
      await appearanceNav.click();

      const archdukeCard = page.locator('[data-theme-library-card="archduke"]');
      await archdukeCard.waitFor({ timeout: STEP_TIMEOUT_MS });
      await screenshot("02-settings-appearance-archduke");
    },
    { seed: false, env: { T3CODE_HOME: t3Home } },
  );
} finally {
  NodeFS.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
}
