import { describe, expect, it } from "vite-plus/test";

import {
  supernovaActionSize,
  supernovaDockBleed,
  supernovaRibbonSlice,
  supernovaSectionBand,
  supernovaSendColors,
  SUPERNOVA_RIBBON_WIDTH,
} from "./supernovaFlat.logic";

function luminance(hex: string) {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const value = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string) {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light! + 0.05) / (dark! + 0.05);
}

const APPEARANCES = ["dark", "light"] as const;

describe("supernovaFlat.logic", () => {
  it("gives Active Bots its own blue band instead of Active's green", () => {
    expect(supernovaSectionBand("activeBots", "dark").dot).toBe("#6f9bff");
    expect(supernovaSectionBand("activeBots", "light").dot).toBe("#2557e0");
    for (const appearance of APPEARANCES) {
      const fills = (["active", "activeBots", "working", "snoozed", "settled"] as const).map(
        (kind) => supernovaSectionBand(kind, appearance).fill,
      );
      expect(new Set(fills).size).toBe(fills.length);
    }
  });

  it("keeps band labels readable on opaque bands", () => {
    for (const appearance of APPEARANCES) {
      for (const kind of [
        "active",
        "activeBots",
        "working",
        "snoozed",
        "settled",
        "favorites",
      ] as const) {
        const band = supernovaSectionBand(kind, appearance);
        expect(band.fill).toMatch(/^#[\da-f]{6}$/);
        expect(contrast(band.ink, band.fill)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("tints Send with the accent, and mutes it while disabled", () => {
    for (const appearance of APPEARANCES) {
      const enabled = supernovaSendColors(appearance, false);
      const disabled = supernovaSendColors(appearance, true);
      expect(enabled).not.toEqual(disabled);
      expect(contrast(enabled.icon, enabled.fill)).toBeGreaterThanOrEqual(3);
    }
    expect(supernovaSendColors("dark", false)).toEqual({ fill: "#363e5d", icon: "#a9baff" });
  });

  it("grows the action circle with the text scale, up to its touch target", () => {
    expect(supernovaActionSize(1)).toBe(36);
    expect(supernovaActionSize(1.1)).toBe(40);
    expect(supernovaActionSize(2)).toBe(44);
  });

  it("continues the ribbon across a split, leaving the hinge's share undrawn", () => {
    const panes = { listWidth: 300, gap: 20, contentWidth: 480 };
    const list = supernovaRibbonSlice({ role: "sidebar", ...panes });
    const content = supernovaRibbonSlice({ role: "content", ...panes });
    expect(list).toEqual({ x: 0, width: 150 });
    expect(content).toEqual({ x: 160, width: 240 });
    expect(content.x + content.width).toBe(SUPERNOVA_RIBBON_WIDTH);
  });

  it("draws the whole ribbon in a lone pane, a sheet, or the inspector", () => {
    const whole = { x: 0, width: SUPERNOVA_RIBBON_WIDTH };
    expect(
      supernovaRibbonSlice({ role: "content", listWidth: 0, gap: 0, contentWidth: 400 }),
    ).toEqual(whole);
    for (const role of [null, "inspector"] as const) {
      expect(supernovaRibbonSlice({ role, listWidth: 300, gap: 0, contentWidth: 480 })).toEqual(
        whole,
      );
    }
  });

  it("reaches the pane's edges past the safe area and the readable column", () => {
    const insets = { left: 10, right: 30, bottom: 20 };
    expect(supernovaDockBleed({ insets, paneWidth: 1000, contentMaxWidth: 760 })).toEqual({
      left: 110,
      right: 130,
      bottom: 20,
    });
    // A pane narrower than the column, or not measured yet, has no margin to cover.
    expect(supernovaDockBleed({ insets, paneWidth: 400, contentMaxWidth: 760 })).toEqual(insets);
    expect(supernovaDockBleed({ insets, paneWidth: null, contentMaxWidth: 760 })).toEqual(insets);
    expect(supernovaDockBleed({ insets, paneWidth: 1000, contentMaxWidth: undefined })).toEqual(
      insets,
    );
  });
});
