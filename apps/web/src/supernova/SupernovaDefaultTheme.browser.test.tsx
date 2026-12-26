import "~/index.css";
import type { DesktopBridge } from "@t3tools/contracts/ipc";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../test/render";
import {
  ThemePreviewCircles,
  getThemeCardDefinition,
} from "../components/settings/ThemePreviewCircles";
import { refreshTheme, setTheme } from "../hooks/useTheme";
import { readAppliedThemeCss } from "../themeCss";
import { SUPERNOVA_THEME } from "../themePalette";

function installUltraDesktopEnvironment(): Disposable & {
  setPrefersDark: (prefersDark: boolean) => void;
} {
  const originalDesktopBridge = window.desktopBridge;
  const originalMatchMedia = window.matchMedia.bind(window);
  let prefersDark = true;

  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(prefers-color-scheme: dark)" ? prefersDark : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));

  const desktopBridge = {
    ...originalDesktopBridge,
    setTheme: vi.fn(async () => undefined),
    getLocalEnvironmentBootstraps: () => [],
    getAppBranding: () => ({
      baseName: "Ultra",
      displayName: "Ultra",
      stageLabel: "Alpha",
    }),
  } as unknown as DesktopBridge;
  window.desktopBridge = desktopBridge;

  const setPrefersDark = (next: boolean) => {
    prefersDark = next;
    window.localStorage.clear();
    refreshTheme();
  };

  return {
    setPrefersDark,
    [Symbol.dispose]() {
      window.localStorage.clear();
      if (originalDesktopBridge === undefined) {
        delete window.desktopBridge;
      } else {
        window.desktopBridge = originalDesktopBridge;
      }
      window.matchMedia = originalMatchMedia;
      refreshTheme();
    },
  };
}

function expectRibbonAndPrism(wrapper: HTMLElement) {
  const tokens = getComputedStyle(wrapper);
  const ribbon = tokens.getPropertyValue("--sn-ribbon");
  const prism = tokens.getPropertyValue("--sn-low");
  expect(ribbon).toMatch(/^url\("data:image\/svg\+xml,/);
  expect(prism).toMatch(/^url\("?data:image\/webp;base64,/);

  const top = getComputedStyle(wrapper, "::before");
  expect(top.display).toBe("block");
  expect(top.backgroundImage).toBe(ribbon);
  const bottom = getComputedStyle(wrapper, "::after");
  expect(bottom.display).toBe("block");
  expect(bottom.backgroundImage.replaceAll('"', "")).toBe(prism.replaceAll('"', ""));
}

describe("Supernova default theme on fresh Ultra desktop profiles", () => {
  it("applies Supernova · Parallax with Prism backdrop in preferred dark and light, and clears on stock reset", async () => {
    await page.viewport(800, 420);
    using env = installUltraDesktopEnvironment();
    const card = getThemeCardDefinition(SUPERNOVA_THEME);
    const evidenceDir = (import.meta.env as Record<string, string | undefined>)
      .VITE_SUPERNOVA_EVIDENCE_DIR;

    await using screen = await render(
      <div data-slot="sidebar-wrapper" className="flex min-h-[360px] w-[720px] gap-4 p-6">
        <aside data-slot="sidebar-inner" className="flex w-56 flex-col justify-between p-4">
          <div className="text-sm font-semibold text-foreground">Ultra</div>
          <div className="text-xs text-muted-foreground">Supernova · Parallax</div>
        </aside>
        <main
          data-slot="sidebar-inset"
          className="flex flex-1 flex-col items-center justify-center gap-4 rounded-xl border border-border bg-card/70 p-6"
        >
          <header data-chat-header="" className="text-base font-medium text-foreground">
            {card.label}
          </header>
          <ThemePreviewCircles
            themeId={card.id}
            label={card.label}
            activeModes={["light", "dark"]}
            onSelectMode={() => {}}
            previews={card.previews}
          />
        </main>
      </div>,
    );

    const images = Array.from(screen.container.querySelectorAll("img"));
    await Promise.all(images.map((image) => image.decode()));
    expect(images).toHaveLength(2);

    const wrapper = screen.container.querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!;

    env.setPrefersDark(true);
    expect(document.documentElement.dataset.themeId).toBe("supernova");
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    const darkCss = readAppliedThemeCss();
    expect(darkCss).toContain("data:image/webp;base64,");
    expect(getComputedStyle(wrapper).backgroundColor).toBe("rgb(7, 10, 20)");
    expectRibbonAndPrism(wrapper);
    if (evidenceDir) {
      await page.screenshot({ path: `${evidenceDir}/supernova-ultra-dark.png` });
    }

    env.setPrefersDark(false);
    expect(document.documentElement.dataset.themeId).toBe("supernova");
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(getComputedStyle(wrapper).backgroundColor).toBe("rgb(245, 247, 253)");
    expectRibbonAndPrism(wrapper);
    if (evidenceDir) {
      await page.screenshot({ path: `${evidenceDir}/supernova-ultra-light.png` });
    }

    expect(setTheme("system")).toBe(true);
    expect(document.documentElement.dataset.themeId).toBeUndefined();
    expect(readAppliedThemeCss()).toBe("");
    if (evidenceDir) {
      await page.screenshot({ path: `${evidenceDir}/supernova-stock-reset.png` });
    }
  });
});
