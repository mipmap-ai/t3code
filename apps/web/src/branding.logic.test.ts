import { describe, expect, it } from "vite-plus/test";
import {
  appHeaderName,
  formatAppDisplayName,
  formatAppDisplayVersion,
  resolveServerBackedAppDisplayName,
} from "./branding.logic";

describe("Ultra Code headings", () => {
  it("preserves the stock product and appends a stage only when needed", () => {
    expect(appHeaderName("Ultra")).toBe("Ultra Code");
    expect(appHeaderName("T3 Code")).toBe("T3 Code");
    expect(formatAppDisplayName({ baseName: "Ultra", stageLabel: "Latest" })).toBe("Ultra Code");
    expect(formatAppDisplayName({ baseName: "T3 Code", stageLabel: "Dev" })).toBe("T3 Code (Dev)");
    expect(
      resolveServerBackedAppDisplayName({
        baseName: "Ultra",
        fallbackDisplayName: "Ultra Code",
        fallbackStageLabel: "Beta",
        primaryServerVersion: "0.1.16-nightly.20261213.1",
      }),
    ).toBe("Ultra Code (Nightly)");
  });
});

describe("formatAppDisplayVersion", () => {
  it("appends distinct build numbers and short git SHAs without duplicating the version", () => {
    expect(formatAppDisplayVersion({ version: "0.1.1" })).toBe("0.1.1");
    expect(formatAppDisplayVersion({ version: "0.1.1", buildSha: "199451bc" })).toBe(
      "0.1.1 (199451bc)",
    );
    expect(formatAppDisplayVersion({ version: "0.1.1", buildNumber: "42" })).toBe("0.1.1 (42)");
    expect(
      formatAppDisplayVersion({ version: "0.1.1", buildNumber: "42", buildSha: "199451bc" }),
    ).toBe("0.1.1 (42 · 199451bc)");
    expect(
      formatAppDisplayVersion({ version: "0.1.1", buildNumber: "0.1.1", buildSha: "199451bc" }),
    ).toBe("0.1.1 (199451bc)");
  });
});
