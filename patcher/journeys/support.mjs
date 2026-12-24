// Launches a built app for t3-patcher journeys, isolated from the installed app and the keychain.
// Env: T3_PATCHER_APP (built .app), T3_PATCHER_EVIDENCE (screenshots, logs), optional
// T3_PATCHER_TMP (parent of the throwaway home; defaults to $TMPDIR).
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const desktopDir = NodePath.join(repoRoot, "apps/desktop");
const desktopRequire = NodeModule.createRequire(NodePath.join(desktopDir, "package.json"));
const { chromium } = desktopRequire("playwright-core");

// The release launch check's fixture: one project and two threads, from an older build.
export const FIXTURE_DB = NodePath.join(repoRoot, "scripts/fixtures/desktop-launch/statev2.sqlite");
export const FIXTURE_THREAD_TITLE = "Release launch check";
export const STEP_TIMEOUT_MS = 60_000;
const LAUNCH_TIMEOUT_BASE_MS = 120_000;

/** Launch/boot readiness budget, separate from STEP_TIMEOUT_MS and scaled by the host's 1-minute load average. */
export function launchTimeoutMs() {
  const cores = Math.max(1, NodeOS.cpus().length);
  const load = NodeOS.loadavg()[0] ?? 0;
  const factor = Math.max(1, Math.min(2.5, load / cores));
  return Math.round(LAUNCH_TIMEOUT_BASE_MS * factor);
}

/**
 * Waits until the renderer is past the initial empty/connecting state ("Still connecting") and the main shell is
 * rendered, so journey step timeouts only begin once the app is usable.
 */
export async function waitForAppReady(page, timeoutMs = launchTimeoutMs()) {
  const deadline = Date.now() + timeoutMs;
  let lastState = "unknown";
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now());
    try {
      const state = await page.evaluate(() => {
        const root = document.querySelector("#root");
        if (!root || root.childElementCount === 0) return "empty";
        const heading = document.querySelector("main h1")?.textContent?.trim() ?? "";
        if (heading === "Still connecting" || heading === "Could not read settings") return heading;
        const hasShell =
          document.querySelector('[data-slot="sidebar"]') !== null ||
          Array.from(document.querySelectorAll("button")).some(
            (btn) =>
              btn.textContent?.trim() === "Settings" ||
              btn.getAttribute("aria-label") === "Settings",
          );
        return hasShell ? "ready" : "loading";
      });
      lastState = state;
      if (state === "ready") return;
    } catch {
      lastState = "navigating";
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(250, remaining)));
  }
  throw new Error(`App did not become ready within ${timeoutMs}ms (last state: ${lastState})`);
}
const LSREGISTER =
  "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

export function evidenceDir() {
  const dir = requireEnv("T3_PATCHER_EVIDENCE");
  NodeFS.mkdirSync(dir, { recursive: true });
  return dir;
}

function appExecutable(appPath) {
  const name = NodeChildProcess.execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleExecutable", NodePath.join(appPath, "Contents/Info.plist")],
    { encoding: "utf8" },
  ).trim();
  return NodePath.join(appPath, "Contents/MacOS", name);
}

/** Prefer the pre-built server bundle once `build:desktop` has run; fall back to source before build. */
export function serverBinPath() {
  const built = NodePath.join(repoRoot, "apps/server/dist/bin.mjs");
  return NodeFS.existsSync(built) ? built : NodePath.join(repoRoot, "apps/server/src/bin.ts");
}

/** Shared V8 bytecode cache directory for journey CLI invocations against `serverBinPath()`. */
export function journeyCliEnv(extra = {}) {
  const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
  const compileCache = NodePath.join(parent, "t3-journey-compile-cache");
  NodeFS.mkdirSync(compileCache, { recursive: true });
  return {
    ...process.env,
    NODE_COMPILE_CACHE: compileCache,
    ...extra,
  };
}

function killTaggedDescendants(launchId) {
  const tag = `BSTACK_LAUNCH_ID=${launchId}`;
  if (NodeFS.existsSync("/proc")) {
    for (const name of NodeFS.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number.parseInt(name, 10);
      if (pid <= 1 || pid === process.pid) continue;
      try {
        const entries = NodeFS.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
        if (entries.includes(tag)) process.kill(pid, "SIGKILL");
      } catch {}
    }
  } else if (process.getuid !== undefined && NodeFS.existsSync("/bin/ps")) {
    const res = NodeChildProcess.spawnSync(
      "/bin/ps",
      ["-E", "-u", String(process.getuid()), "-ww", "-o", "pid=,command="],
      { encoding: "utf8" },
    );
    for (const line of (res.stdout ?? "").split("\n")) {
      const trimmed = line.trim();
      const space = trimmed.indexOf(" ");
      if (space <= 0) continue;
      const pid = Number.parseInt(trimmed.slice(0, space), 10);
      const rest = trimmed.slice(space + 1);
      if (pid > 1 && pid !== process.pid && new RegExp(`(?:^|\\s)${tag}(?:\\s|$)`).test(rest)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
  }
}

function processTable() {
  const res = NodeChildProcess.spawnSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,lstart="], {
    encoding: "utf8",
  });
  const table = new Map();
  for (const line of (res.stdout ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match) table.set(Number(match[1]), { ppid: Number(match[2]), start: match[3] });
  }
  return table;
}

// The app's helpers (e.g. `codex app-server` and its `git ls-remote`, or the shells that probe
// editors like `cursor`) can clear the launch tag from their environment and outlive the app once
// orphaned, so every descendant seen is kept, keyed by start time, and the descendants of those
// still running are followed too.
function recordTree(rootPid, tree) {
  const table = processTable();
  const children = new Map();
  for (const [pid, row] of table) {
    const siblings = children.get(row.ppid) ?? [];
    siblings.push(pid);
    children.set(row.ppid, siblings);
  }
  const queue = [...tree]
    .filter(([pid, start]) => table.get(pid)?.start === start)
    .map(([pid]) => pid);
  if (rootPid !== undefined) queue.push(rootPid);
  const seen = new Set(queue);
  while (queue.length > 0) {
    const parent = queue.pop();
    for (const pid of children.get(parent) ?? []) {
      if (seen.has(pid) || pid === process.pid) continue;
      seen.add(pid);
      tree.set(pid, table.get(pid).start);
      queue.push(pid);
    }
  }
  return table;
}

async function killTree(rootPid, tree) {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const table = recordTree(rootPid, tree);
    const live = [...tree]
      .filter(([pid, start]) => table.get(pid)?.start === start)
      .map(([pid]) => pid);
    if (live.length === 0 || Date.now() > deadline) return;
    for (const pid of live) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function waitForDevToolsEndpoint(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let tail = "";
    let settled = false;
    child.stdout?.resume();
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
      fn(value);
    };
    const onStderr = (chunk) => {
      tail = (tail + chunk.toString("utf8")).slice(-16_384);
      if (settled) return;
      const match = /DevTools listening on (ws:\/\/\S+)\s/.exec(tail);
      if (match?.[1]) finish(resolve, match[1]);
    };
    const onExit = (code, signal) => {
      finish(
        reject,
        new Error(
          `The app exited (code ${code}, signal ${signal}) before DevTools opened.${tail.trim() ? `\n${tail.trimEnd()}` : ""}`,
        ),
      );
    };
    const onError = (error) => finish(reject, error);
    const timer = setTimeout(() => {
      finish(
        reject,
        new Error(
          `DevTools did not open within ${timeoutMs}ms.${tail.trim() ? `\n${tail.trimEnd()}` : ""}`,
        ),
      );
    }, timeoutMs);
    timer.unref();
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

function createIpcClient(child) {
  const pending = new Map();
  let seq = 0;
  const rejectAll = (reason) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
    }
    pending.clear();
  };
  child.on("message", (msg) => {
    if (!msg || typeof msg !== "object" || typeof msg.id !== "string") return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.ok) entry.resolve(msg);
    else entry.reject(new Error(msg.error ?? "background IPC error"));
  });
  child.once("disconnect", () => rejectAll(new Error("background IPC disconnected")));
  child.once("exit", () => rejectAll(new Error("app exited")));

  return (payload, timeoutMs = 5_000) =>
    new Promise((resolve, reject) => {
      if (!child.connected || typeof child.send !== "function") {
        reject(new Error("background IPC channel is not connected"));
        return;
      }
      seq += 1;
      const id = String(seq);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`background IPC ${payload.type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();
      pending.set(id, { resolve, reject, timer });
      child.send({ ...payload, id }, (err) => {
        if (err) {
          const entry = pending.get(id);
          if (entry) {
            pending.delete(id);
            clearTimeout(entry.timer);
            entry.reject(err);
          }
        }
      });
    });
}

/** A loopback port the OS just handed out, so concurrent launches never scan their way onto the same one. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = NodeNet.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/**
 * Starts the app. Returns { app, page, home, t3Home, screenshot(name), close() }.
 * `seed: true` copies the release launch fixture into the T3 home.
 */
export async function launchApp({ seed = true, env = {} } = {}) {
  const unpackaged = process.argv.includes("--unpackaged");
  if (unpackaged && process.env.T3_PATCHER_APP) {
    throw new Error("Cannot use --unpackaged with a release app");
  }
  const appPath = unpackaged ? undefined : NodePath.resolve(requireEnv("T3_PATCHER_APP"));
  const executable = appPath ? appExecutable(appPath) : desktopRequire("electron");
  const evidence = evidenceDir();
  const parent = process.env.T3_PATCHER_TMP || process.env.TMPDIR || NodeOS.tmpdir();
  NodeFS.mkdirSync(parent, { recursive: true });
  const home = NodeFS.mkdtempSync(NodePath.join(parent, "t3-journey-"));
  const t3Home = NodePath.join(home, "t3");
  NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
  if (seed) NodeFS.copyFileSync(FIXTURE_DB, NodePath.join(t3Home, "userdata/statev2.sqlite"));
  // Codex's app server clones its plugin catalog from GitHub at startup, and that fetch outlives
  // the app, so the throwaway Codex home turns plugin sync off.
  const codexHome = NodePath.join(home, ".codex");
  NodeFS.mkdirSync(codexHome, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(codexHome, "config.toml"), "[features]\nplugins = false\n");

  const launchId = NodeCrypto.randomUUID();
  const launchEnv = {
    ...process.env,
    // macOS userData, and so the single-instance lock, follows HOME only. The real HOME
    // would share the installed app's profile and hand this launch to the running app.
    HOME: home,
    XDG_CONFIG_HOME: NodePath.join(home, ".config"),
    XDG_DATA_HOME: NodePath.join(home, ".local/share"),
    XDG_CACHE_HOME: NodePath.join(home, ".cache"),
    CODEX_HOME: codexHome,
    T3CODE_HOME: t3Home,
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_DISABLE_AUTO_UPDATE: "true",
    T3CODE_PORT: String(await freePort()),
    ...env,
    BSTACK_LAUNCH_ID: launchId,
  };
  delete launchEnv.ELECTRON_RUN_AS_NODE;

  const cleanup = () => NodeFS.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  // Packaged builds turn off Electron's Node inspector fuse, so `_electron.launch` cannot attach
  // over `--inspect=0`. `--background` installs Dock/window suppression in boot.cjs before ready,
  // and Playwright drives the renderer over Chromium's DevTools port.
  const child = NodeChildProcess.spawn(
    executable,
    [
      ...(unpackaged ? [desktopDir] : []),
      "--background",
      "--use-mock-keychain",
      "--remote-debugging-port=0",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-background-timer-throttling",
    ],
    {
      env: launchEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  const requestIpc = createIpcClient(child);
  const tree = new Map();
  const running = () =>
    child.exitCode === null && child.signalCode === null ? child.pid : undefined;
  const watcher = setInterval(() => recordTree(running(), tree), 200);
  watcher.unref();

  let browser;
  let teardownPromise;
  const teardown = () =>
    (teardownPromise ??= (async () => {
      try {
        try {
          const logs = NodePath.join(t3Home, "userdata/logs");
          if (NodeFS.existsSync(logs)) {
            NodeFS.cpSync(logs, NodePath.join(evidence, "logs"), { recursive: true });
          }
        } catch {}
        await browser?.close().catch(() => {});
        recordTree(running(), tree);
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise((resolve) => child.once("exit", resolve));
          await requestIpc({ type: "quit" }, 1_500).catch(() => {});
          try {
            child.kill("SIGTERM");
          } catch {}
          await Promise.race([
            exited,
            new Promise((resolve) => setTimeout(resolve, 5_000).unref()),
          ]);
        }
        if (child.exitCode === null && child.signalCode === null) {
          if (child.pid) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {}
          }
          try {
            child.kill("SIGKILL");
          } catch {}
        }
        clearInterval(watcher);
        killTaggedDescendants(launchId);
        await killTree(running(), tree);
        if (child.connected) child.disconnect();
        for (const stream of child.stdio ?? []) {
          stream?.destroy?.();
        }
        child.unref?.();
        // Launching registers the build under the installed app's bundle id and URL schemes.
        if (appPath) {
          try {
            NodeChildProcess.execFileSync(LSREGISTER, ["-u", appPath], {
              stdio: "ignore",
              timeout: 5_000,
            });
          } catch {}
        }
      } finally {
        cleanup();
      }
    })());

  let page;
  const budgetMs = launchTimeoutMs();
  try {
    const endpoint = await waitForDevToolsEndpoint(child, budgetMs);
    browser = await chromium.connectOverCDP(endpoint, { timeout: budgetMs });
    const context = browser.contexts()[0];
    if (!context) throw new Error("The app exposed no browser context over DevTools.");
    page =
      context.pages().find((candidate) => !candidate.url().startsWith("devtools://")) ??
      context.pages()[0] ??
      (await context.waitForEvent("page", { timeout: budgetMs }));
    context.setDefaultTimeout(STEP_TIMEOUT_MS);
    page.setDefaultTimeout(STEP_TIMEOUT_MS);
    await waitForAppReady(page, budgetMs);
  } catch (error) {
    await teardown();
    throw error;
  }

  let closePromise;
  let checkedVisibility = false;
  const closeSession = async () => {
    const firstCaller = !checkedVisibility;
    checkedVisibility = true;
    const shown = await (closePromise ??= (async () => {
      // Bounded, so a stuck app can't stop the teardown below; a failed probe fails the journey.
      const visibility = await requestIpc({ type: "visibility" }, 5_000)
        .then((res) => Boolean(res.shown))
        .catch(() => "unknown");
      await teardown();
      return visibility;
    })());
    if (!firstCaller) return;
    if (shown === "unknown") throw new Error("couldn't check whether a window was shown");
    if (shown)
      throw new Error("a window was shown on screen; journeys must stay in the background");
  };

  const app = {
    process: () => child,
    setContentSize: async (width, height) => {
      await requestIpc({ type: "set-content-size", width, height }, STEP_TIMEOUT_MS);
    },
    close: closeSession,
  };

  return {
    app,
    page,
    home,
    t3Home,
    async screenshot(name) {
      const file = NodePath.join(evidence, `${name}.png`);
      // Endpoint security can stall the renderer for seconds while many apps start; other steps allow far longer.
      await page.screenshot({ path: file, timeout: 30_000 });
      return file;
    },
    close: closeSession,
  };
}

/** Runs `body(session, step)` with a launched app; screenshots and exits 1 on failure. */
export async function journey(name, body, options) {
  let session;
  let current = "launching the app";
  const step = (description) => {
    current = description;
  };
  try {
    NodeFS.rmSync(NodePath.join(evidenceDir(), `${name}-failure.png`), { force: true });
    session = await launchApp(options);
    await body(session, step);
    step("closing the app");
    await session.close();
    console.log(`journey ${name}: passed`);
  } catch (error) {
    console.error(`journey ${name}: failed while ${current}`);
    console.error(error instanceof Error ? error.stack : error);
    await session?.screenshot(`${name}-failure`).catch(() => {});
    process.exitCode = 1;
  } finally {
    await session?.close();
  }
}
