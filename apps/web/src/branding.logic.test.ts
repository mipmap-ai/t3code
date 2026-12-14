import { describe, expect, it } from "vite-plus/test";
import {
  appHeaderName,
  formatAppDisplayName,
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
