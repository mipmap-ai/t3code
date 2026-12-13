import { DndContext } from "@dnd-kit/core";
import { SortableContext } from "@dnd-kit/sortable";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { applyThemeCss } from "~/themeCss";
import {
  ARCHDUKE_THEME,
  applyThemePalette,
  getThemeColorVariable,
  getThemeDefinition,
} from "~/themePalette";
import { sidebarMarkerId } from "../Sidebar.logic";
import { SidebarDragBoundary, SidebarSectionHeader } from "./SidebarListMarkers";

const LEGACY_SIDEBAR_STATUS_COLORS_CSS = `
:root {
  --sb-sidebar: #ebe9e3;
  --sb-glyph-font: system-ui, -apple-system, sans-serif;
  --sb-active: #15803d;
  --sb-active-on: #ffffff;
  --sb-active-strong: #116932;
  --sb-working: #f6c416;
  --sb-working-2: #e7ad00;
  --sb-working-on: #2b1d00;
  --sb-working-strong: #8a5a00;
}
[data-testid="sidebar-pinned-divider"] {
  --sb-c: var(--sb-active);
  --sb-tab: var(--sb-active);
  --sb-hollow: transparent;
  --sb-on: var(--sb-active-on);
  --sb-strong: var(--sb-active-strong);
  --sb-gs: 15px;
}
[data-testid="sidebar-working-header"] {
  --sb-c: var(--sb-working);
  --sb-tab: repeating-linear-gradient(135deg, var(--sb-working) 0 6px, var(--sb-working-2) 6px 12px);
  --sb-hollow: transparent;
  --sb-on: var(--sb-working-on);
  --sb-strong: var(--sb-working-strong);
  --sb-gs: 14px;
}
[data-testid="sidebar-working-header"] > button {
  padding-left: 0 !important;
  color: var(--sb-strong) !important;
}
[data-testid="sidebar-working-header"] > button > span:first-child {
  display: inline-flex; align-items: center; gap: 6px;
  flex-shrink: 0;
  height: 22px;
  padding: 0 10px 0 8px;
  border-radius: 6px;
  background: var(--sb-working);
  color: var(--sb-on) !important;
  font-size: 11px !important;
  font-weight: 800 !important;
  letter-spacing: 0.07em;
  line-height: 1;
  text-transform: uppercase;
  white-space: nowrap;
}
[data-testid="sidebar-working-header"] > button > span[aria-hidden] {
  height: 2px !important;
  border-radius: 1px;
  background: linear-gradient(90deg, color-mix(in oklab, var(--sb-strong) 60%, transparent), color-mix(in oklab, var(--sb-strong) 12%, transparent)) !important;
  visibility: visible !important;
}
[data-testid="sidebar-working-header"] > button > span:not([aria-hidden]):not(:first-child) {
  min-width: 22px;
  padding: 1px 6px;
  border-radius: 6px;
  background: transparent;
  box-shadow: inset 0 0 0 1.5px color-mix(in oklab, var(--sb-strong) 60%, transparent);
  color: var(--sb-strong) !important;
  font-size: 11px;
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  text-align: center;
}
[data-testid="sidebar-pinned-divider"]:not(:has(.sidebar-drag-boundary-label)) {
  height: 32px !important;
  margin-bottom: 0 !important;
  padding-left: 0;
  background: linear-gradient(90deg, color-mix(in oklab, var(--sb-strong) 60%, transparent), color-mix(in oklab, var(--sb-strong) 12%, transparent)) no-repeat 90px 50% / max(0px, calc(100% - 98px)) 2px;
}
[data-testid="sidebar-pinned-divider"]:not(:has(.sidebar-drag-boundary-label))::before,
[data-testid="sidebar-pinned-divider"]:not(:has(.sidebar-drag-boundary-label))::after {
  float: left;
  display: flex; align-items: center;
  height: 22px;
  margin-top: 5px;
  background: var(--sb-tab);
  color: var(--sb-on);
  line-height: 1;
}
[data-testid="sidebar-pinned-divider"]:not(:has(.sidebar-drag-boundary-label))::before {
  content: "\\2713";
}
[data-testid="sidebar-pinned-divider"]:not(:has(.sidebar-drag-boundary-label))::after {
  content: "Active";
}
`;

function SidebarHeadersHarness(props: {
  dragging?: boolean;
  activeCount?: number;
  activeToggle?: { expanded: boolean; onToggle: () => void };
}) {
  const dragging = props.dragging === true;
  const activeCount = props.activeCount ?? 5;
  return (
    <div className="w-64">
      <DndContext>
        <SortableContext
          items={[
            sidebarMarkerId("pinned-header"),
            sidebarMarkerId("pinned-divider"),
            sidebarMarkerId("working-header"),
          ]}
        >
          <ul>
            <SidebarDragBoundary
              marker="pinned-header"
              label="Pinned"
              visible={dragging}
              isDropTarget={false}
            />
            <SidebarDragBoundary
              marker="pinned-divider"
              label="Active"
              visible={dragging}
              isDropTarget={false}
              activeCount={activeCount}
              activeToggle={props.activeToggle}
            />
            <SidebarSectionHeader
              marker="working-header"
              label="Working"
              count={2}
              toggle={{ expanded: true, onToggle: () => {} }}
            />
          </ul>
        </SortableContext>
      </DndContext>
    </div>
  );
}

describe("SidebarDragBoundary desktop Active header", () => {
  it("renders the Active header row and thread count matching other section headers when idle", async () => {
    await using screen = await render(<SidebarHeadersHarness activeCount={7} />);
    const pinnedHeader = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-pinned-header"]',
    )!;
    const activeDivider = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-pinned-divider"]',
    )!;
    const workingHeader = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-working-header"]',
    )!;
    const activeCount = activeDivider.querySelector<HTMLElement>(
      '[data-testid="sidebar-active-count"]',
    )!;

    expect(Math.round(pinnedHeader.getBoundingClientRect().height)).toBe(0);
    expect(pinnedHeader.textContent).toBe("");
    expect(activeDivider.getAttribute("data-active-count")).toBe("7");
    expect(Math.round(activeDivider.getBoundingClientRect().height)).toBe(
      Math.round(workingHeader.getBoundingClientRect().height),
    );
    expect(activeDivider.textContent).toBe("Active7");
    expect(activeCount.textContent).toBe("7");
  });

  it("renders a collapsible button with aria-expanded when activeToggle is provided", async () => {
    let toggled = 0;
    await using screen = await render(
      <SidebarHeadersHarness
        activeCount={3}
        activeToggle={{
          expanded: true,
          onToggle: () => {
            toggled += 1;
          },
        }}
      />,
    );
    const activeButton = screen.container.querySelector<HTMLButtonElement>(
      'button[data-testid="sidebar-active-header-row"]',
    );
    expect(activeButton).not.toBeNull();
    expect(activeButton?.getAttribute("aria-expanded")).toBe("true");
    expect(activeButton?.querySelector('[data-testid="sidebar-active-count"]')?.textContent).toBe(
      "3",
    );
    activeButton?.click();
    expect(toggled).toBe(1);
  });

  it("preserves .sidebar-drag-boundary-label geometry and shows the count while dragging", async () => {
    await using screen = await render(<SidebarHeadersHarness dragging activeCount={4} />);
    const activeDivider = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-pinned-divider"]',
    )!;
    const dragLabel = activeDivider.querySelector<HTMLElement>(".sidebar-drag-boundary-label");
    expect(dragLabel).not.toBeNull();
    expect(Math.round(activeDivider.getBoundingClientRect().height)).toBe(24);
    expect(activeDivider.querySelector('[data-testid="sidebar-active-count"]')?.textContent).toBe(
      "4",
    );
  });

  it("styles the Active chip, divider line, and count pill like Working even with an un-updated sidebar-status-colors theme", async () => {
    const previousThemeId = document.documentElement.dataset.themeId;
    document.documentElement.dataset.themeId = "sidebar-status-colors";
    applyThemeCss(LEGACY_SIDEBAR_STATUS_COLORS_CSS);
    using _cleanup = {
      [Symbol.dispose]: () => {
        applyThemeCss(undefined);
        if (previousThemeId === undefined) {
          delete document.documentElement.dataset.themeId;
        } else {
          document.documentElement.dataset.themeId = previousThemeId;
        }
      },
    };

    await using screen = await render(<SidebarHeadersHarness activeCount={12} />);
    const activeDivider = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-pinned-divider"]',
    )!;
    const activeRow = activeDivider.querySelector<HTMLElement>(
      '[data-testid="sidebar-active-header-row"]',
    )!;
    const activeChip = activeRow.querySelector<HTMLElement>(":scope > span:first-child")!;
    const activeRule = activeRow.querySelector<HTMLElement>(":scope > span[aria-hidden]")!;
    const activePill = activeRow.querySelector<HTMLElement>(
      '[data-testid="sidebar-active-count"]',
    )!;
    const workingPill = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-working-header"] > button > span:not([aria-hidden]):not(:first-child)',
    )!;

    expect(getComputedStyle(activeDivider, "::before").content).toBe("none");
    expect(getComputedStyle(activeDivider, "::after").content).toBe("none");
    expect(getComputedStyle(activeChip).backgroundColor).toBe("rgb(21, 128, 61)");
    expect(Math.round(activeChip.getBoundingClientRect().height)).toBe(22);
    expect(getComputedStyle(activeRule).visibility).toBe("visible");
    expect(Math.round(activeRule.getBoundingClientRect().height)).toBe(2);
    expect(activePill.textContent).toBe("12");
    expect(getComputedStyle(activePill).borderRadius).toBe(
      getComputedStyle(workingPill).borderRadius,
    );
    expect(getComputedStyle(activePill).fontSize).toBe(getComputedStyle(workingPill).fontSize);
    expect(getComputedStyle(activePill).fontWeight).toBe(getComputedStyle(workingPill).fontWeight);
    expect(Math.round(activePill.getBoundingClientRect().height)).toBe(
      Math.round(workingPill.getBoundingClientRect().height),
    );
  });

  it("styles the Active header row identically during theme preview or under a custom theme id", async () => {
    const updatedPresetCss = `
      :root {
        --sb-sidebar: #ebe9e3;
        --sb-glyph-font: system-ui, -apple-system, sans-serif;
        --sb-active: #15803d;
        --sb-active-on: #ffffff;
        --sb-active-strong: #116932;
        --sb-working: #f6c416;
        --sb-working-2: #e7ad00;
        --sb-working-on: #2b1d00;
        --sb-working-strong: #8a5a00;
      }
      [data-testid="sidebar-pinned-divider"] {
        --sb-c: var(--sb-active);
        --sb-tab: var(--sb-active);
        --sb-hollow: transparent;
        --sb-on: var(--sb-active-on);
        --sb-strong: var(--sb-active-strong);
        --sb-gs: 15px;
      }
      [data-testid="sidebar-working-header"] {
        --sb-c: var(--sb-working);
        --sb-tab: repeating-linear-gradient(135deg, var(--sb-working) 0 6px, var(--sb-working-2) 6px 12px);
        --sb-hollow: transparent;
        --sb-on: var(--sb-working-on);
        --sb-strong: var(--sb-working-strong);
        --sb-gs: 14px;
      }
      :is([data-testid="sidebar-working-header"] > button, [data-testid="sidebar-pinned-divider"] > [data-testid="sidebar-active-header-row"]) {
        padding-left: 0 !important;
        color: var(--sb-strong) !important;
      }
      :is([data-testid="sidebar-working-header"] > button, [data-testid="sidebar-pinned-divider"] > [data-testid="sidebar-active-header-row"]) > span:first-child {
        display: inline-flex; align-items: center; gap: 6px;
        flex-shrink: 0;
        height: 22px;
        padding: 0 10px 0 8px;
        border-radius: 6px;
        background: var(--sb-tab);
        color: var(--sb-on) !important;
        font-size: 11px !important;
        font-weight: 800 !important;
        letter-spacing: 0.07em;
        line-height: 1;
        text-transform: uppercase;
        white-space: nowrap;
      }
      [data-testid="sidebar-working-header"] > button > span:first-child { background: var(--sb-working); }
      :is([data-testid="sidebar-working-header"] > button, [data-testid="sidebar-pinned-divider"] > [data-testid="sidebar-active-header-row"]) > span[aria-hidden] {
        height: 2px !important;
        border-radius: 1px;
        background: linear-gradient(90deg, color-mix(in oklab, var(--sb-strong) 60%, transparent), color-mix(in oklab, var(--sb-strong) 12%, transparent)) !important;
        visibility: visible !important;
      }
      :is([data-testid="sidebar-working-header"] > button, [data-testid="sidebar-pinned-divider"] > [data-testid="sidebar-active-header-row"]) > span:not([aria-hidden]):not(:first-child) {
        min-width: 22px;
        padding: 1px 6px;
        border-radius: 6px;
        background: transparent;
        box-shadow: inset 0 0 0 1.5px color-mix(in oklab, var(--sb-strong) 60%, transparent);
        color: var(--sb-strong) !important;
        font-size: 11px;
        font-weight: 800;
        font-variant-numeric: tabular-nums;
        text-align: center;
      }
    `;
    const previousThemeId = document.documentElement.dataset.themeId;
    document.documentElement.dataset.themeId = "__preview__";
    applyThemeCss(updatedPresetCss);
    using _cleanup = {
      [Symbol.dispose]: () => {
        applyThemeCss(undefined);
        if (previousThemeId === undefined) {
          delete document.documentElement.dataset.themeId;
        } else {
          document.documentElement.dataset.themeId = previousThemeId;
        }
      },
    };

    await using screen = await render(<SidebarHeadersHarness activeCount={9} />);
    const activeChip = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-active-header-row"] > span:first-child',
    )!;
    const activePill = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-active-count"]',
    )!;
    const workingPill = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-working-header"] > button > span:not([aria-hidden]):not(:first-child)',
    )!;

    expect(getComputedStyle(activeChip).backgroundColor).toBe("rgb(21, 128, 61)");
    expect(activePill.textContent).toBe("9");
    expect(Math.round(activePill.getBoundingClientRect().height)).toBe(
      Math.round(workingPill.getBoundingClientRect().height),
    );
  });

  it("applies the built-in stock Archduke theme palette, sidebar colors, and CSS in light and dark modes", async () => {
    expect(getThemeDefinition("archduke")).toEqual(ARCHDUKE_THEME);
    expect(ARCHDUKE_THEME.label).toBe("Archduke");

    using _cleanup = {
      [Symbol.dispose]: () => {
        document.documentElement.classList.remove("dark");
        applyThemePalette("light", "light");
      },
    };

    document.documentElement.classList.remove("dark");
    applyThemePalette("archduke", "light");
    await using screen = await render(<SidebarHeadersHarness activeCount={6} />);

    expect(document.documentElement.dataset.themeId).toBe("archduke");
    expect(document.documentElement.style.getPropertyValue(getThemeColorVariable("sidebar"))).toBe(
      ARCHDUKE_THEME.colors.sidebar,
    );
    expect(document.documentElement.style.getPropertyValue(getThemeColorVariable("accent"))).toBe(
      ARCHDUKE_THEME.colors.accent,
    );

    const activeChip = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-active-header-row"] > span:first-child',
    )!;
    const activeRule = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-active-header-row"] > span[aria-hidden]',
    )!;
    const activePill = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-active-count"]',
    )!;
    const workingPill = screen.container.querySelector<HTMLElement>(
      '[data-testid="sidebar-working-header"] > button > span:not([aria-hidden]):not(:first-child)',
    )!;

    expect(getComputedStyle(activeChip).backgroundColor).toBe("rgb(21, 128, 61)");
    expect(getComputedStyle(activeRule).visibility).toBe("visible");
    expect(activePill.textContent).toBe("6");
    expect(Math.round(activePill.getBoundingClientRect().height)).toBe(
      Math.round(workingPill.getBoundingClientRect().height),
    );

    document.documentElement.classList.add("dark");
    applyThemePalette("archduke", "dark");
    expect(document.documentElement.style.getPropertyValue(getThemeColorVariable("sidebar"))).toBe(
      ARCHDUKE_THEME.variants?.dark?.sidebar,
    );
    expect(getComputedStyle(activeChip).backgroundColor).toBe("rgb(52, 199, 107)");
  });
});
