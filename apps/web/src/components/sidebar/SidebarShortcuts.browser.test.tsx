import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarShortcuts, SidebarShortcutSettings } from "./SidebarShortcuts";

function clean(): Disposable {
  return {
    [Symbol.dispose]() {
      for (const key of ["sidebarShortcutOrder", "sidebarOverflow", "hiddenNavigationEntries"])
        localStorage.removeItem("t3code." + key);
    },
  };
}
function fixture(width: number, mobile = false, run = vi.fn()) {
  return (
    <SidebarProvider>
      <div style={{ width }}>
        <ul>
          <SidebarShortcuts
            actions={{ settings: run, picks: run, usage: run, issues: run, pullRequests: run }}
            openPicks={2}
            mobile={mobile}
            customize={run}
          />
        </ul>
        <SidebarShortcutSettings />
      </div>
    </SidebarProvider>
  );
}
it("moves actions to More on resize, and keeps switched-off actions there when widened", async () => {
  using _cleanup = clean();
  await page.viewport(900, 720);
  await using screen = await render(fixture(300));
  const more = page.getByRole("button", { name: "More", exact: true });
  await expect.element(screen.getByRole("button", { name: "Usage", exact: true })).toBeVisible();
  await screen.rerender(fixture(160));
  await userEvent.click(more);
  await expect.element(page.getByRole("menuitem", { name: "Picks, 2 waiting" })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await screen.rerender(fixture(300));
  await userEvent.click(screen.getByRole("switch", { name: "Settings", exact: true }));
  await userEvent.click(more);
  await expect.element(page.getByRole("menuitem", { name: "Settings", exact: true })).toBeVisible();
});
it("keeps the same preference in the mobile sheet", async () => {
  using _cleanup = clean();
  await page.viewport(390, 760);
  await using screen = await render(fixture(320, true));
  await userEvent.click(screen.getByRole("switch", { name: "Usage", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "More", exact: true }));
  await expect
    .element(page.getByRole("dialog").getByRole("button", { name: "Usage", exact: true }))
    .toBeVisible();
});
it("shares the saved order between Appearance and the desktop footer", async () => {
  using _cleanup = clean();
  await page.viewport(960, 760);
  await using screen = await render(fixture(300));
  const names = () =>
    Array.from(document.querySelectorAll("ul button[aria-label]"), (button) =>
      button.getAttribute("aria-label"),
    );
  const grip = screen.getByRole("button", { name: "Reorder Settings", exact: true });
  await userEvent.click(grip);
  await userEvent.keyboard("[Space]");
  await userEvent.keyboard("[ArrowDown]");
  await userEvent.keyboard("[ArrowDown]");
  await userEvent.keyboard("[Space]");
  await expect
    .poll(names)
    .toEqual(["Pull requests", "Issues", "Settings", "Picks, 2 waiting", "Usage"]);
  await userEvent.click(screen.getByRole("button", { name: "Usage", exact: true }));
  await userEvent.keyboard("[Space]");
  await userEvent.keyboard("[ArrowLeft]");
  await userEvent.keyboard("[ArrowLeft]");
  await userEvent.keyboard("[Space]");
  await expect
    .poll(names)
    .toEqual(["Pull requests", "Issues", "Usage", "Settings", "Picks, 2 waiting"]);
  await screen.rerender(fixture(160));
  await expect.poll(names).toEqual(["Pull requests", "Issues", "Usage", "More"]);
});

it("opens a focused footer shortcut with Enter while Space remains available for reordering", async () => {
  using _cleanup = clean();
  await page.viewport(960, 760);
  const run = vi.fn();
  await using screen = await render(fixture(300, false, run));
  await userEvent.click(screen.getByRole("button", { name: "Usage", exact: true }));
  run.mockClear();
  await userEvent.keyboard("[Enter]");
  expect(run).toHaveBeenCalledTimes(1);
});
