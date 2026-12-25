// oxlint-disable effecttsgo/node-builtin-import -- runs the script with spawnSync against temp git repositories built synchronously
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import {
  changedInputCategories,
  compactStepOutput,
  comparisonBase,
  runSteps,
  type InputCategoryDigests,
  type Step,
} from "./check-changed.ts";
import {
  computePatcherVerificationDigest,
  readPassedVitestFiles,
} from "./check-changed-command.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

describe("check:changed", () => {
  it.effect(
    "keeps weighted steps within the budget, in order, and serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; serial?: boolean } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { serial: true }),
            step("test 2", { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  it("opens the built desktop app only for startup, settlement, and sidebar changes", () => {
    const packages = readWorkspace();
    const launches = (file: string) => decide([file], packages, false).outputs.desktop_launch;
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.ts",
      "apps/server/src/persistence/Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts",
      "apps/web/src/components/sidebar/SidebarThreadRow.tsx",
      "apps/desktop/src/backend/DesktopBackendManager.ts",
      "apps/desktop/src/electron/ElectronProtocol.ts",
      "packages/contracts/src/settings.ts",
      "scripts/fixtures/desktop-launch/statev2.sqlite",
    ]) {
      assert.isTrue(launches(file), file);
    }
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.test.ts",
      "apps/web/src/components/chat/ChatView.tsx",
      "apps/desktop/src/updates/DesktopRemoteUpdates.ts",
      "packages/contracts/src/orchestration.ts",
    ]) {
      assert.isFalse(launches(file), file);
    }
    // A script-only change still builds the app it opens.
    assert.isTrue(decide(["scripts/smoke-desktop-app.ts"], packages, false).outputs.build);
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git for Windows rejects the null device as a config path, so use an empty file.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "t3-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

function launcherFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    "scripts/lib/check-base.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write(".gitignore", "node_modules/\nrecords/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write("package.json", JSON.stringify({ type: "module" }));
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("packages/web/package.json", JSON.stringify({ name: "@t3tools/web" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.writeFileSync(path.join(process.env.RECORDS, process.pid + '.json'), JSON.stringify({ args, cwd: process.cwd() }));
    if (process.env.FORMAT_ADD_FILE && args[0] === 'fmt' && !args.includes('--check')) {
      const dest = path.join(process.cwd(), process.env.FORMAT_ADD_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export const concurrent = 1;\\n');
    }
    if (process.env.FORMAT_REWRITE && args[0] === 'fmt' && !args.includes('--check')) {
      const target = args.at(-1);
      fs.writeFileSync(path.join(process.cwd(), target), fs.readFileSync(path.join(process.cwd(), target), 'utf8') + '// formatted\\n');
    }
    if (process.env.MUTATE_STEP === args[0] && process.env.MUTATE_FILE) {
      const dest = path.join(process.cwd(), process.env.MUTATE_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export declare const generated: number;\\n');
    }
    if (process.env.NOISY_STEP === args[0]) {
      for (let i = 1; i <= 50; i += 1) console.log('✓ ok line ' + i);
      console.log('FAIL packages/example/foo.test.ts');
      console.error('AssertionError: expected 1 to be 2');
    } else {
      console.log('fixture stdout: ' + args[0]);
      console.error('fixture stderr: ' + args[0]);
    }
    const badFile = process.env.FAIL_FILE;
    if (badFile && args.includes(badFile)) console.log('bad file: ' + badFile);
    process.exit(args[0] === process.env.FAIL_STEP || args.includes(badFile) ? 23 : 0);
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8").replace(
      "vitePlusCommand(args, platform)",
      'vitePlusCommand(args, "win32")',
    ),
  );
  for (const name of ["effect", "@effect/platform-node", "@t3tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    run(
      failStep = "",
      extraArgs: ReadonlyArray<string> = [],
      extraEnv: Record<string, string> = {},
    ) {
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", ...extraArgs, "HEAD"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...env,
            TEMP: NodeOS.tmpdir(),
            RECORDS: records,
            FAIL_STEP: failStep,
            ...extraEnv,
          },
        },
      );
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      NodeFS.readdirSync(records).map((file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
      ),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

// A clone of a remote with two commits on main and, when it has the branch, three more on ultra.
function branchFixture(options: { readonly ultra: boolean }) {
  const parent = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-base-")),
  );
  const run = (cwd: string, ...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd, stdio: "pipe", env }).toString().trim();
  const remote = NodePath.join(parent, "remote");
  const clone = NodePath.join(parent, "clone");
  const commit = (cwd: string, ...messages: Array<string>) => {
    for (const message of messages) {
      run(cwd, "commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", message);
    }
  };
  run(parent, "init", "--quiet", "--initial-branch=main", remote);
  commit(remote, "main 1", "main 2");
  if (options.ultra) {
    run(remote, "checkout", "--quiet", "-b", "ultra");
    commit(remote, "ultra 1", "ultra 2", "ultra 3");
    run(remote, "checkout", "--quiet", "main");
  }
  run(parent, "clone", "--quiet", remote, clone);
  return {
    clone,
    branch(from: string) {
      run(clone, "checkout", "--quiet", "--no-track", "-b", "work", from);
      commit(clone, "work 1");
    },
    sha: (rev: string) => run(clone, "rev-parse", rev),
    git: (...args: Array<string>) => run(clone, ...args),
    [Symbol.dispose]() {
      NodeFS.rmSync(parent, { recursive: true, force: true });
    },
  };
}

describe("comparisonBase", () => {
  const compare = (root: string, ref: Option.Option<string> = Option.none()) =>
    comparisonBase(root, ref).pipe(Effect.provide(NodeServices.layer));

  it.live.each([
    { from: "origin/ultra", ultra: true, ref: "origin/ultra" },
    { from: "origin/main", ultra: true, ref: "origin/main" },
    { from: "origin/main", ultra: false, ref: "origin/main" },
  ])("compares a branch off $from against it (remote has ultra: $ultra)", ({ from, ultra, ref }) =>
    Effect.gen(function* () {
      using repo = branchFixture({ ultra });
      repo.branch(from);
      assert.deepStrictEqual(yield* compare(repo.clone), { ref, base: repo.sha(ref), ahead: 1 });
    }),
  );

  it.live("keeps an explicit ref, and names only branches that exist when none matches", () =>
    Effect.gen(function* () {
      using fork = branchFixture({ ultra: true });
      fork.branch("origin/ultra");
      const explicit = yield* compare(fork.clone, Option.some("origin/main"));
      assert.deepStrictEqual(explicit, {
        ref: "origin/main",
        base: fork.sha("origin/main"),
        ahead: 4,
      });

      using upstream = branchFixture({ ultra: false });
      upstream.git("checkout", "--quiet", "--orphan", "unrelated");
      upstream.git("commit", "--quiet", "--allow-empty", "--no-gpg-sign", "-m", "unrelated");
      assert.strictEqual(
        yield* Effect.flip(compare(upstream.clone)),
        "check:changed: no merge base with origin/main. Run git fetch or pass a ref.",
      );
    }),
  );
});

it("invalidates cached checks for same-size tracked binary edits", () => {
  using project = launcherFixture();
  const run = () => {
    const result = project.run("", ["--compact"]);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout;
  };

  project.write(project.source, "a\0b");
  expect(run()).toContain("cache: updated");
  expect(run()).toContain("cache: hit");
  project.write(project.source, "a\0c");
  expect(run()).toContain("cache: updated");
});

it("checks changed source paths through the Windows launcher", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "exec")).toEqual({
    args: [
      "exec",
      "effect-tsgo",
      "vp",
      "check",
      "--no-fmt",
      "--no-error-on-unmatched-pattern",
      "packages/example",
    ],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
  expect(result.stdout).toContain("fixture stdout: exec");
  expect(result.stdout).toContain("fixture stderr: exec");
});

it("checks a changed package with every package that depends on it, and nothing unrelated", () => {
  using project = launcherFixture();
  const repo = NodePath.join(import.meta.dirname, "..");
  // The real workspace's manifests, in place of the fixture's packages.
  NodeFS.rmSync(NodePath.join(project.root, "packages"), { recursive: true });
  const workspace = NodeFS.readFileSync(NodePath.join(repo, "pnpm-workspace.yaml"), "utf8");
  project.write("pnpm-workspace.yaml", workspace);
  const patterns = /^packages:\n((?: +- .+\n)+)/m.exec(workspace)![1]!.match(/[^\s-]\S*/g)!;
  const manifests = NodeFS.globSync(
    patterns.map((pattern) => `${pattern}/package.json`),
    { cwd: repo },
  ).map((file) => {
    const text = NodeFS.readFileSync(NodePath.join(repo, file), "utf8");
    project.write(file, text);
    const { name, dependencies, devDependencies, peerDependencies } = JSON.parse(text);
    return {
      name: String(name),
      dir: NodePath.dirname(file).replaceAll("\\", "/"),
      deps: Object.keys({ ...dependencies, ...devDependencies, ...peerDependencies }),
    };
  });
  // Computed here, not with ci-changes.cjs: a package reaches the target if any dependency does.
  const dependsOn = (name: string, target: string, seen = new Set<string>()): boolean => {
    if (name === target) return true;
    if (seen.has(name)) return false;
    seen.add(name);
    const deps = manifests.find((manifest) => manifest.name === name)?.deps ?? [];
    return deps.some((dep) => dependsOn(dep, target, seen));
  };
  const dependents = (target: string) =>
    manifests.filter(({ name }) => dependsOn(name, target)).map(({ dir }) => dir);
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: project.root, stdio: "pipe", env });
  git("add", "--all");
  git("commit", "--quiet", "--no-gpg-sign", "-m", "workspace");

  const checked = (file: string) => {
    for (const record of NodeFS.readdirSync(NodePath.join(project.root, "records"))) {
      NodeFS.rmSync(NodePath.join(project.root, "records", record));
    }
    project.write(file, "export const value = 1;\n");
    const result = project.run();
    NodeFS.rmSync(NodePath.join(project.root, file));
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const args = project.calls().find((call) => call.args.includes("effect-tsgo"))!.args;
    return args.slice(args.indexOf("--no-error-on-unmatched-pattern") + 1);
  };

  const contracts = checked("packages/contracts/src/example.ts");
  const expected = dependents("@t3tools/contracts");
  expect(expected).toEqual(
    expect.arrayContaining(["packages/contracts", "packages/shared", "apps/server", "apps/web"]),
  );
  expect(contracts).toEqual(expect.arrayContaining(expected));
  expect(contracts).not.toContain("packages/audio-cpp");

  // It depends on contracts and shared, and nothing depends on it.
  expect(dependents("t3code-relay")).toEqual(["infra/relay"]);
  expect(checked("infra/relay/src/example.ts")).toEqual(["infra/relay"]);
});

it.each(["exec"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${step}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${step}`);
  expect(result.stdout).toContain(step === "install" ? "FAIL  unused patches" : "FAIL  check");
  if (step === "exec") expect(result.stdout).toContain("pass  unused patches");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("extracts the first diagnostic line in compactStepOutput and handles non-diagnostic walls", () => {
  const short = "line 1\nline 2\n";
  expect(compactStepOutput(short, 10)).toBe("line 1\nline 2");

  const withAnsiDiag = [
    "stderr | passing test logged Error: expected transient",
    ...Array.from({ length: 12 }, (_, i) => `✓ pass ${i + 1}`),
    "\u001b[31mFAIL\u001b[0m packages/example/foo.test.ts",
    "AssertionError: expected true to be false",
    ...Array.from({ length: 10 }, (_, i) => `detail ${i + 1}`),
  ].join("\n");
  const focused = compactStepOutput(withAnsiDiag, 6);
  expect(focused).toContain("earlier lines omitted");
  expect(focused).toContain("FAIL");
  expect(focused).toContain("AssertionError: expected true to be false");
  expect(focused).toContain("more lines omitted; rerun without --compact for full output");

  const plain = Array.from({ length: 20 }, (_, i) => `output ${i + 1}`).join("\n");
  const split = compactStepOutput(plain, 6);
  expect(split).toContain("output 1");
  expect(split).toContain("output 20");
  expect(split).toContain("14 lines omitted");
});

it("names changed cache categories", () => {
  const base: InputCategoryDigests = {
    tracked: "a",
    untracked: "a",
    generated: "a",
    declarations: "a",
    env: "a",
    install: "a",
  };
  expect(changedInputCategories(base, { ...base, declarations: "b", generated: "b" })).toEqual([
    "generated files",
    "declarations",
  ]);
});

it("--compact omits passing step output, shows failing diagnostics, preserves exit code, and reports cache status", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const failed = project.run("exec", ["--compact"], { NOISY_STEP: "exec" });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).not.toContain("fixture stdout: fmt");
  expect(failed.stdout).not.toContain("> vp format");
  expect(failed.stdout).toContain("> vp check  FAIL");
  expect(failed.stdout).toContain("FAIL packages/example/foo.test.ts");
  expect(failed.stdout).toContain("AssertionError: expected 1 to be 2");
  expect(failed.stdout).toContain("earlier lines omitted");
  expect(failed.stdout).toContain("pass  format");
  expect(failed.stdout).toContain("FAIL  check");

  const passed = project.run("", ["--compact"]);
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout).not.toContain("fixture stdout:");
  expect(passed.stdout).toContain("check:changed summary");
  expect(passed.stdout).toContain("  cache: updated");

  const cached = project.run("", ["--compact"]);
  expect(cached.status, cached.stdout + cached.stderr).toBe(0);
  expect(cached.stdout).toContain("Nothing changed since the last passing run.");
  expect(cached.stdout).toContain("  cache: hit");
});

it("--format formats changed files before running checks and caches the post-format state", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const formatted = project.run("", ["--format"], { FORMAT_REWRITE: "1" });
  expect(formatted.status, formatted.stdout + formatted.stderr).toBe(0);
  const fmtCalls = project.calls().filter(({ args }) => args[0] === "fmt");
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--check",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(formatted.stdout).toContain("pass  format");
  expect(formatted.stdout).toContain("  cache: updated");
  expect(formatted.stdout).not.toContain("pass not cached");
  expect(NodeFS.readFileSync(NodePath.join(project.root, project.source), "utf8")).toContain(
    "// formatted",
  );

  // Subsequent run hits the cache written for the formatted file.
  const second = project.run("", ["--format"]);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("  cache: hit");
});

it("formats more changed paths than one command line holds, and fails on any batch", () => {
  using project = launcherFixture();
  const paths = Array.from(
    { length: 4600 },
    (_, index) => `docs/${"long-name-".repeat(23)}${String(index).padStart(4, "0")}.md`,
  );
  for (const path of paths) project.write(path, "");
  const formatted = (check: boolean) =>
    project
      .calls()
      .map(({ args }) => args)
      .filter((args) => args[0] === "fmt" && args.includes("--check") === check)
      .map((args) => args.filter((arg) => arg.endsWith(".md")));

  const failed = project.run("", ["--format"], { FAIL_FILE: paths.at(-1)! });
  expect(failed.status).toBe(1);
  expect(failed.stdout).toContain("FAIL  format");
  expect(failed.stdout).toContain(`bad file: ${paths.at(-1)}`);
  expect(formatted(false).length).toBeGreaterThan(1);
  expect(formatted(false).flat().toSorted()).toEqual(paths);

  const passed = project.run("", ["--format"]);
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(formatted(true).length).toBeGreaterThan(1);
  expect(formatted(true).flat().toSorted()).toEqual(paths);
});

it("--format rebuilds the check plan after formatting so concurrent edits are checked before caching", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const added = "packages/example/added-during-format.ts";

  const result = project.run("", ["--format", "--compact"], { FORMAT_ADD_FILE: added });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const checkFmtCall = project
    .calls()
    .find(({ args }) => args[0] === "fmt" && args.includes("--check"));
  expect(checkFmtCall?.args).toContain(added);
});

it("reports which input category changed when files mutate during a passing run", () => {
  using project = launcherFixture();
  project.write(".gitignore", "node_modules/\nrecords/\ndist/\n");
  project.write(project.source, "export const value = 2;\n");

  const mutated = project.run("", ["--compact"], {
    MUTATE_STEP: "exec",
    MUTATE_FILE: "dist/generated.d.ts",
  });
  expect(mutated.status, mutated.stdout + mutated.stderr).toBe(0);
  expect(mutated.stdout).toContain("pass not cached: declarations changed during the run");
  expect(mutated.stdout).not.toContain("  cache: updated");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("records only Vitest-executed passing test files in the patcher receipt and fails fallback checks on omitted files", () => {
  using project = launcherFixture();
  project.write(
    "patcher/check.mjs",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "../patcher/check.mjs"), "utf8"),
  );
  const executedTest = "packages/example/executed.test.ts";
  const omittedTest = "packages/example/omitted.browser.test.tsx";
  const zeroAssertionTest = "packages/example/empty.test.ts";
  const movedTest = "packages/example/before-upstream-moved-it.test.ts";
  project.write("mipmap/moved-tests.json", JSON.stringify({ [movedTest]: [executedTest] }));
  project.write(executedTest, "export {};\n");
  project.write(omittedTest, "export {};\n");
  project.write(zeroAssertionTest, "export {};\n");
  project.write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    const outArg = args.find((arg) => arg.startsWith('--outputFile.json='));
    if (args[0] === 'test' && outArg) {
      const outPath = outArg.slice('--outputFile.json='.length);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const omitFallback = process.env.OMIT_FALLBACK === '1';
      const executed = omitFallback
        ? []
        : [
            {
              name: path.join(process.cwd(), ${JSON.stringify(executedTest)}),
              status: 'passed',
              assertionResults: [{ status: 'passed' }],
            },
            {
              name: path.join(process.cwd(), ${JSON.stringify(zeroAssertionTest)}),
              status: 'passed',
              assertionResults: [{ status: 'skipped' }],
            },
          ];
      fs.writeFileSync(outPath, JSON.stringify({ success: true, testResults: executed }));
    }
    process.exit(0);
  `,
  );
  const vpBin = NodePath.join(project.root, "node_modules/.bin/vp");
  NodeFS.mkdirSync(NodePath.dirname(vpBin), { recursive: true });
  NodeFS.writeFileSync(vpBin, `#!/usr/bin/env node\nimport "../vite-plus/cli.js";\n`, {
    mode: 0o755,
  });

  const run = project.run();
  expect(run.status, run.stdout + run.stderr).toBe(0);
  const receiptPath = NodePath.join(project.root, "node_modules/.cache/patcher-check-changed.json");
  const receipt = JSON.parse(NodeFS.readFileSync(receiptPath, "utf8")) as {
    treeDigest: string;
    vitestTests: Array<string>;
  };
  expect(receipt.vitestTests).toEqual([executedTest]);
  expect(
    readPassedVitestFiles(NodePath.join(project.root, "missing-report.json"), project.root),
  ).toEqual([]);

  for (const requested of [executedTest, movedTest]) {
    const hit = NodeChildProcess.spawnSync(
      process.execPath,
      ["patcher/check.mjs", "vitest", requested],
      { cwd: project.root, encoding: "utf8", env },
    );
    expect(hit.status, hit.stdout + hit.stderr).toBe(0);
    expect(hit.stdout).toContain("already passed in check:changed");
  }

  const omittedFallback = NodeChildProcess.spawnSync(
    process.execPath,
    ["patcher/check.mjs", "vitest", omittedTest],
    { cwd: project.root, encoding: "utf8", env: { ...env, OMIT_FALLBACK: "1" } },
  );
  expect(omittedFallback.status).toBe(1);
  expect(omittedFallback.stderr).toContain(omittedTest);
});

it("invalidates the patcher verification digest when ignored check inputs, CI, or pnpm lock state change, but not build outputs", () => {
  using project = launcherFixture();
  const { write } = project;
  write(".gitignore", "node_modules/\n.env*\n.generated/\ndist/\ndist-electron/\nbuild/\n");
  NodeChildProcess.execFileSync("git", ["add", ".gitignore"], { cwd: project.root, env });
  NodeChildProcess.execFileSync("git", ["commit", "-m", "gitignore"], { cwd: project.root, env });

  const localEnv = { ...env, CI: "" };
  const baseDigest = computePatcherVerificationDigest(project.root, localEnv);
  write(".env.local", "VITE_CLERK_PUBLISHABLE_KEY=pk_test_1\n");
  const envDigest = computePatcherVerificationDigest(project.root, localEnv);
  expect(envDigest).not.toBe(baseDigest);

  write(".env.local", "VITE_CLERK_PUBLISHABLE_KEY=pk_test_2\n");
  const envEditedDigest = computePatcherVerificationDigest(project.root, localEnv);
  expect(envEditedDigest).not.toBe(envDigest);

  const ciDigest = computePatcherVerificationDigest(project.root, { ...env, CI: "true" });
  expect(ciDigest).not.toBe(envEditedDigest);

  write("node_modules/.pnpm/lock.yaml", "lockfileVersion: '9.0'\n");
  const lockDigest = computePatcherVerificationDigest(project.root, localEnv);
  expect(lockDigest).not.toBe(envEditedDigest);

  // Declaration files are check inputs, except in build output, which a build running beside the checks rewrites.
  write("apps/web/dist/index.d.ts", "export {};\n");
  write("apps/desktop/dist-electron/main.d.ts", "export {};\n");
  write("native/apple-speech/build/speech.d.ts", "export {};\n");
  expect(computePatcherVerificationDigest(project.root, localEnv)).toBe(lockDigest);

  write("apps/web/.generated/routes.d.ts", "export {};\n");
  expect(computePatcherVerificationDigest(project.root, localEnv)).not.toBe(lockDigest);
});
