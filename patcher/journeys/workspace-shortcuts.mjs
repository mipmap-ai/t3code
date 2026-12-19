import { journey } from "./support.mjs";

await journey("workspace-shortcuts", async ({ page, screenshot }, step) => {
  const button = (name) => page.getByRole("button", { name, exact: true });
  async function drag(from, to) {
    const start = await button(from).boundingBox();
    const end = await button(to).boundingBox();
    if (!start || !end) throw new Error("Missing shortcut");
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 18 });
    await page.mouse.up();
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  step("Reorder visible shortcuts");
  // Settings is pinned outside the sortable shortcuts, so reorder two that remain sortable.
  await button("Usage").waitFor();
  await drag("Usage", "Picks");
  await page.waitForFunction(() => {
    const names = Array.from(
      document.querySelectorAll('[data-sidebar="footer"] ul ul button'),
      (b) => b.getAttribute("aria-label"),
    );
    return names.indexOf("Usage") >= 0 && names.indexOf("Picks") === names.indexOf("Usage") + 1;
  });
  await screenshot("01-footer");
  await button("Settings").click();
  await page.locator('[data-settings-section="/settings/appearance"]').click();
  const panel = page.locator("#sidebar-shortcuts");
  await panel.scrollIntoViewIfNeeded();
  step("Reorder and switch off shortcuts in Appearance");
  const toggle = panel.getByRole("switch", { name: "Picks", exact: true });
  await toggle.click();
  await panel.locator('[role="switch"][aria-checked="false"][aria-label="Picks"]').waitFor();
  await drag("Reorder Usage", "Reorder Settings");
  await page.waitForFunction(() => {
    const labels = Array.from(
      document.querySelectorAll('#sidebar-shortcuts [role="switch"]'),
      (item) => item.getAttribute("aria-label"),
    );
    return labels.indexOf("Usage") >= 0 && labels.indexOf("Usage") < labels.indexOf("Settings");
  });
  await screenshot("02-appearance");
  await page.reload();
  await panel.locator('[role="switch"][aria-checked="false"][aria-label="Picks"]').waitFor();
  const order = await panel
    .getByRole("switch")
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("aria-label")));
  if (order.indexOf("Usage") < 0 || order.indexOf("Usage") >= order.indexOf("Settings"))
    throw new Error(JSON.stringify(order));
  step("Open a disabled shortcut from More after reload");
  await page.keyboard.press("Escape");
  await page
    .locator('[data-sidebar="footer"]')
    .getByRole("button", { name: "More", exact: true })
    .click();
  const picks = page.getByRole("menuitem", { name: "Picks", exact: true });
  await picks.waitFor();
  await screenshot("03-more");
  await picks.click();
  await page.waitForFunction(
    () => location.hash.includes("picks") || location.pathname.includes("picks"),
  );
});
