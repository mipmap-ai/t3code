import { describe, expect, it } from "vite-plus/test";

import {
  CHAT_CONTENT_MAX_WIDTH,
  deriveCenteredContentHorizontalPadding,
  deriveLayout,
  deriveThreadContentMaxWidth,
  deriveWorkspacePaneLayout,
  INSPECTOR_MIN_MAIN_WIDTH,
  NARROW_INSPECTOR_MIN_VIEWPORT_WIDTH,
  nativeInspectorColumnWidth,
} from "./layout";

describe("native workspace sizing", () => {
  it.each([
    { width: 669, height: 951, hasHinge: true, nativeWorkspace: true, overlay: true },
    { width: 669, height: 951, hasHinge: false, nativeWorkspace: true, overlay: false },
  ])(
    "overlays only a native unfolded portrait Duo sidebar: %j",
    ({ overlay, nativeWorkspace, ...size }) => {
      const nativeMetrics = {
        ...size,
        horizontalSizeClass: "regular" as const,
        verticalBarEdge: "none" as const,
        safeArea: { top: 24, bottom: 20, left: 0, right: 0 },
        reservedRegions: [],
      };
      const layout = deriveLayout({ ...size, nativeMetrics, nativeWorkspace });
      expect(layout.variant === "medium").toBe(overlay);
      expect(layout.listPaneWidth).toBe(overlay ? 350 : size.width === 951 ? 304 : 280);
      for (const primarySidebarPreferredVisible of [true, false]) {
        expect(
          deriveWorkspacePaneLayout({
            layout,
            viewportWidth: size.width,
            primarySidebarPreferredVisible,
            auxiliaryPanePreferredVisible: false,
          }).contentPaneWidth,
        ).toBe(
          !overlay && primarySidebarPreferredVisible
            ? size.width - (layout.listPaneWidth ?? 0)
            : size.width,
        );
      }
    },
  );

  it.each([
    { width: 600, horizontalSizeClass: "regular" as const, split: true },
    { width: 599, horizontalSizeClass: "regular" as const, split: false },
    { width: 715, horizontalSizeClass: "compact" as const, split: false },
  ])("respects UIKit collapse and native column minimums: %j", ({ split, ...size }) => {
    const nativeMetrics = {
      ...size,
      height: 800,
      verticalBarEdge: "none" as const,
      safeArea: { top: 32, bottom: 20, left: 0, right: 0 },
      reservedRegions: [],
    };
    expect(
      deriveLayout({ ...nativeMetrics, nativeMetrics, nativeWorkspace: true }).usesSplitView,
    ).toBe(split);
  });
});

describe("width classes", () => {
  it.each([
    { width: 599, height: 900, variant: "compact", listFillsWindow: false },
    { width: 600, height: 900, variant: "medium", listFillsWindow: true },
    { width: 720, height: 900, variant: "expanded", listFillsWindow: false },
    { width: 900, height: 599, variant: "compact", listFillsWindow: false },
  ] as const)(
    "classes a window without native columns by size: %j",
    ({ width, height, ...expected }) => {
      expect(deriveLayout({ width, height })).toMatchObject(expected);
    },
  );
});

describe("deriveWorkspacePaneLayout", () => {
  it.each([
    { width: 1_194, height: 834, horizontalSafeArea: 0, fraction: 0.4, suppressed: false },
    { width: 1_032, height: 1_376, horizontalSafeArea: 0, fraction: 0.4, suppressed: true },
  ])(
    "steps the sidebar aside for the native inspector only when the page gets too narrow ($width wide)",
    ({ width, height, horizontalSafeArea, fraction, suppressed }) => {
      const layout = deriveLayout({ width, height });
      for (const primarySidebarPreferredVisible of [true, false]) {
        expect(
          deriveWorkspacePaneLayout({
            layout,
            viewportWidth: width,
            horizontalSafeArea,
            nativeWorkspace: true,
            primarySidebarPreferredVisible,
            auxiliaryPanePreferredVisible: true,
            nativeInspectorWidth: nativeInspectorColumnWidth({
              viewportWidth: width,
              horizontalSafeArea,
              fraction,
            }),
          }),
        ).toMatchObject({
          primarySidebarVisible: primarySidebarPreferredVisible && !suppressed,
          primarySidebarSuppressedByAuxiliary: primarySidebarPreferredVisible && suppressed,
          auxiliaryPaneVisible: true,
        });
      }
    },
  );
});

describe("narrow inspector panes", () => {
  it("fit beside the chat on an unfolded Fold, where Files stays a sheet", () => {
    // Android Fold unfolded: 704dp window, minus the 72dp navigation rail. No native metrics.
    const layout = deriveLayout({ width: 704, height: 932 });
    const viewportWidth = 704 - 72;
    expect(layout.variant).toBe("medium");
    const pane = (auxiliaryPaneMinViewportWidth?: number) =>
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
        auxiliaryPaneMinViewportWidth,
      });
    expect(pane().auxiliaryPaneVisible).toBe(false);
    const narrow = pane(NARROW_INSPECTOR_MIN_VIEWPORT_WIDTH);
    expect(narrow.auxiliaryPaneVisible).toBe(true);
    // The sidebar floats over a medium window, so the chat keeps its reading width: two panes.
    expect(viewportWidth - (narrow.auxiliaryPaneWidth ?? 0)).toBeGreaterThanOrEqual(
      INSPECTOR_MIN_MAIN_WIDTH,
    );
    // Folded, there is no room: callers keep the phone's full-page editor.
    const folded = deriveLayout({ width: 412, height: 915 });
    expect(
      deriveWorkspacePaneLayout({
        layout: folded,
        viewportWidth: 412,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: true,
        auxiliaryPaneMinViewportWidth: NARROW_INSPECTOR_MIN_VIEWPORT_WIDTH,
      }).auxiliaryPaneVisible,
    ).toBe(false);
  });
});

describe("deriveThreadContentMaxWidth", () => {
  it("keeps Android thread views full width across compact and split layouts", () => {
    expect(deriveThreadContentMaxWidth({ platform: "android", isSplitLayout: false })).toBe(
      undefined,
    );
    expect(deriveThreadContentMaxWidth({ platform: "android", isSplitLayout: true })).toBe(
      undefined,
    );
    expect(
      deriveCenteredContentHorizontalPadding({
        viewportWidth: 932,
        maxContentWidth:
          deriveThreadContentMaxWidth({ platform: "android", isSplitLayout: true }) ?? null,
        minimumPadding: 20,
      }),
    ).toBe(20);
  });

  it("caps iOS split thread views to the chat reading width and leaves compact uncapped", () => {
    expect(deriveThreadContentMaxWidth({ platform: "ios", isSplitLayout: true })).toBe(
      CHAT_CONTENT_MAX_WIDTH,
    );
    expect(deriveThreadContentMaxWidth({ platform: "ios", isSplitLayout: false })).toBe(undefined);
  });
});
