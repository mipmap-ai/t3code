import { describe, expect, it } from "vite-plus/test";

import { chartSeries, redactDiagnostics } from "./server-dashboard.logic";

const sample = (sampledAt: number, cpuUtilization: number | null) => ({
  sampledAt,
  cpuUtilization,
  memoryUsedBytes: 0,
  memoryTotalBytes: 0,
  swapUsedBytes: null,
  swapTotalBytes: null,
  diskUsedBytes: null,
  diskTotalBytes: null,
});

describe("server dashboard charts", () => {
  it("keeps each slot's peak and leaves missing time as a gap, never zero", () => {
    const series = chartSeries({
      samples: [sample(0, 0.2), sample(5, 0.9), sample(30, null), sample(35, 0.4)],
      metric: "cpu",
      barCount: 4,
      windowMs: 40,
      end: 40,
    });
    expect(series.bars).toEqual([0.9, null, null, 0.4]);
    expect(series).toMatchObject({ latest: 0.4, low: 0.2, high: 0.9, since: 0 });
    expect(
      chartSeries({
        samples: [sample(0, 0.5)],
        metric: "swap",
        barCount: 2,
        windowMs: 10,
        end: 10,
      }),
    ).toEqual({ bars: [null, null], latest: null, low: null, high: null, since: null });
  });
});

describe("diagnostics export", () => {
  it("strips credentials a server let through before the phone shares it", () => {
    const text = redactDiagnostics(
      JSON.stringify({
        summary:
          "auth failed: Authorization: Bearer abcdefgh12345678 at https://user:pw@host.example/x token=ghp_abcdefghijklmnop in /Users/someone/project",
        apiKey: "sk-ant-abcdefghijklmnop",
      }),
    );
    expect(text).not.toMatch(/abcdefgh12345678|user:pw|ghp_|sk-ant|someone/);
    expect(text).toContain("/project");
    expect(JSON.parse(text)).toHaveProperty("apiKey");
  });
});
