// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- A one-shot CI check; Node APIs keep it small.
import * as NodeChildProcess from "node:child_process";

const TIMEOUT_VARIABLE = "I18N_CHECK_TIMEOUT";
const DEFAULT_TIMEOUT_SECONDS = 300;
// setTimeout fires at once for delays beyond a signed 32-bit integer.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

export const GT_CHECK_KILL_GRACE_MS = 5_000;

export interface GtCheckResult {
  readonly ok: boolean;
  /** False when the check itself could not run, so regenerating catalogs would not help. */
  readonly drifted: boolean;
  readonly output: string;
}

export function parseGtCheckTimeoutMs(value: string | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_SECONDS * 1_000;
  const timeoutMs = /^\d+(\.\d+)?$/.test(value) ? Number(value) * 1_000 : 0;
  if (timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(
      `${TIMEOUT_VARIABLE} must be a number of seconds above 0 and at most ${Math.floor(MAX_TIMEOUT_MS / 1_000)}, got ${JSON.stringify(value)}. Unset it to use the default of ${DEFAULT_TIMEOUT_SECONDS}.`,
    );
  }
  return timeoutMs;
}

const timeoutMessage = (timeoutMs: number) =>
  `GT check hit its ${timeoutMs / 1_000} second limit and was stopped. This is a failure, not a pass: the catalogs were not checked. It normally takes around 15 seconds, and a much slower run usually means the disk is overloaded. Try again when the machine is less busy, or raise the limit with ${TIMEOUT_VARIABLE}=<seconds>.`;

export function runGtGenerateCheck(
  appDir: string,
  timeoutMs: number,
  configPath?: string,
): Promise<GtCheckResult> {
  return new Promise((resolve) => {
    const args = ["node_modules/gt/bin/main.js", "generate", "--check"];
    if (configPath !== undefined) {
      args.push("--config", configPath);
    }
    // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
    const child = NodeChildProcess.spawn(process.execPath, args, {
      cwd: appDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;

    const finish = (result: GtCheckResult) => {
      clearTimeout(timer);
      resolve(result);
    };
    const finishTimedOut = () => {
      // A surviving grandchild, or a child stuck in a disk read, must not keep this process alive.
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      const captured = stdout + stderr;
      finish({
        ok: false,
        drifted: false,
        output: `${captured}${captured === "" || captured.endsWith("\n") ? "" : "\n"}${timeoutMessage(timeoutMs)}`,
      });
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      finish({
        ok: false,
        drifted: false,
        output: `GT check did not complete: ${error.message}`,
      });
    });
    child.once("close", (status, signal) => {
      if (timedOut) return;
      if (signal !== null) {
        finish({ ok: false, drifted: false, output: `GT check did not complete: ${signal}` });
        return;
      }
      finish({ ok: status === 0, drifted: status !== 0, output: stdout + stderr });
    });

    timer = setTimeout(() => {
      timedOut = true;
      if (child.exitCode !== null || child.signalCode !== null) {
        finishTimedOut();
        return;
      }
      child.once("exit", finishTimedOut);
      child.kill("SIGTERM");
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        timer = setTimeout(finishTimedOut, GT_CHECK_KILL_GRACE_MS);
      }, GT_CHECK_KILL_GRACE_MS);
    }, timeoutMs);
  });
}
