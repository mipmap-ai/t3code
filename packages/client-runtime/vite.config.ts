import "vite-plus/test/config";
import { defineConfig } from "vite-plus";

const verifyWorkers = Math.max(
  1,
  Number.parseInt(process.env.VITEST_MAX_WORKERS || process.env.BSTACK_VERIFY_WORKERS || "1", 10) ||
    1,
);

export default defineConfig({
  run: {
    tasks: {
      test: {
        command: "vp test run",
        cache: {
          // Vitest reads and rewrites these caches while running otherwise unchanged tests.
          input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
          output: [],
          untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
        },
      },
    },
  },
  test: {
    environment: "node",
    fileParallelism: verifyWorkers > 1,
    maxWorkers: verifyWorkers,
    include: ["src/**/*.test.ts", "stories/**/*.story.ts", "benchmarks/**/*.test.ts"],
    setupFiles: [
      "../shared/src/testing/i18n.ts",
      "../shared/src/testing/longTempDir.ts",
      "../shared/src/testing/providerEnv.ts",
      "../shared/src/testing/gitEnv.ts",
    ],
  },
});
