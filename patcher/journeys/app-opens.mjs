// Journey: the built app opens, shows the seeded thread in the sidebar and renders its messages.
//   T3_PATCHER_APP=<built .app> T3_PATCHER_EVIDENCE=<dir> node patcher/journeys/app-opens.mjs
import { FIXTURE_THREAD_TITLE, journey } from "./support.mjs";

await journey("app-opens", async ({ page, screenshot }, step) => {
  step(`finding "${FIXTURE_THREAD_TITLE}" in the sidebar`);
  const thread = page.locator("li[data-thread-item]", { hasText: FIXTURE_THREAD_TITLE });
  await thread.waitFor();
  step("opening the thread");
  await thread.click();
  await page.getByText("The release opens and shows this thread.").waitFor();
  step("taking the screenshot");
  console.log(await screenshot("app-opens"));
});
