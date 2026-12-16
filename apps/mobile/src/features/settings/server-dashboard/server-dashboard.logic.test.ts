import { describe, expect, it } from "vite-plus/test";

import { historyTrace } from "@t3tools/client-runtime/state/ultra-server-dashboard";
import { redactDiagnostics } from "./server-dashboard.logic";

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

describe("aligned readings", () => {
  it("preserves gaps, peaks, and unavailable metrics", () => {
    const samples = [sample(0, 0.2), sample(1, 0.9), sample(10, 0.4)];
    const trace = historyTrace(samples, "cpu", 1, 10, 10);
    expect(trace.summary).toEqual({ latest: 40, low: 20, high: 90 });
    expect(trace.segments).toHaveLength(2);
    expect(historyTrace(samples, "swap", 1, 10, 10).summary).toBeNull();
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
