// oxlint-disable-next-line effecttsgo/node-builtin-import -- A one-shot CI check; Node APIs keep it small.
import * as NodeChildProcess from "node:child_process";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

const TIMEOUT_VARIABLE = "I18N_CHECK_TIMEOUT";
// Good runs have taken almost 4 minutes on a Mac with a starved disk; check:changed stops a step at 15.
const DEFAULT_TIMEOUT_SECONDS = 600;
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

export const runGtGenerateCheck = Effect.fn("runGtGenerateCheck")(function* (
  appDir: string,
  timeoutMs: number,
  configPath?: string,
) {
  const args = ["node_modules/gt/bin/main.js", "generate", "--check"];
  if (configPath !== undefined) {
    args.push("--config", configPath);
  }
  const exited = yield* Deferred.make<void>();
  const completed = yield* Deferred.make<GtCheckResult>();
  const complete = (result: GtCheckResult) =>
    Deferred.doneUnsafe(completed, Effect.succeed(result));
  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  const child = NodeChildProcess.spawn(process.execPath, args, {
    cwd: appDir,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.once("error", (error) => {
    complete({ ok: false, drifted: false, output: `GT check did not complete: ${error.message}` });
  });
  child.once("exit", () => {
    Deferred.doneUnsafe(exited, Effect.void);
  });
  child.once("close", (status, signal) => {
    complete(
      signal === null
        ? { ok: status === 0, drifted: status !== 0, output: stdout + stderr }
        : { ok: false, drifted: false, output: `GT check did not complete: ${signal}` },
    );
  });

  const result = yield* Deferred.await(completed).pipe(Effect.timeoutOption(timeoutMs));
  if (Option.isSome(result)) return result.value;

  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    child.kill(signal);
    const stopped = yield* Deferred.await(exited).pipe(
      Effect.timeoutOption(GT_CHECK_KILL_GRACE_MS),
    );
    if (Option.isSome(stopped)) break;
  }
  // A surviving grandchild, or a child stuck in a disk read, must not keep this process alive.
  child.stdout.destroy();
  child.stderr.destroy();
  child.unref();
  const captured = stdout + stderr;
  const separator = captured === "" || captured.endsWith("\n") ? "" : "\n";
  return {
    ok: false,
    drifted: false,
    output: `${captured}${separator}${timeoutMessage(timeoutMs)}`,
  };
});
