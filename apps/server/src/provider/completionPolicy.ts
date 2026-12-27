import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

const Request = Schema.Struct({
  version: Schema.Literal(1),
  cwd: Schema.String,
  task: Schema.String,
  startedAtMs: Schema.Int,
  startRevision: Schema.NullOr(Schema.String),
  text: Schema.String,
});
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Request));
export type CompletionPolicyInput = Omit<typeof Request.Type, "version">;

type Decision = "allow" | "verified" | "withhold";
export type CompletionPolicy = (input: CompletionPolicyInput) => Effect.Effect<Decision>;

// Match the entire one-field response. JSON.parse would accept duplicate, conflicting decisions.
const decisionPattern =
  /^[ \t\r\n]*\{[ \t\r\n]*"decision"[ \t\r\n]*:[ \t\r\n]*"(allow|verified|withhold)"[ \t\r\n]*\}[ \t\r\n]*$/u;

const completionPolicyCommand = Effect.map(
  HostProcess.Environment,
  (env) => env.T3CODE_COMPLETION_POLICY,
);
export const completionPolicyEnabled = Effect.map(
  completionPolicyCommand,
  (path) => path !== undefined,
);

export const makeCompletionPolicy = Effect.fn("CompletionPolicy.make")(function* () {
  const configured = yield* completionPolicyCommand;
  if (configured === undefined) return undefined;
  const env = yield* HostProcess.Environment;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const windows = (yield* HostProcess.Platform) === "win32";
  const childEnv = windows
    ? { SystemRoot: env.SystemRoot, USERPROFILE: env.USERPROFILE }
    : { HOME: env.HOME, PATH: "/usr/bin:/bin" };

  const outside = (root: string, file: string) => {
    const relative = path.relative(root, file);
    return relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  };

  const check: CompletionPolicy = Effect.fn("CompletionPolicy.check")(
    function* (
      input: CompletionPolicyInput,
    ): Effect.fn.Return<Decision, PlatformError.PlatformError | Schema.SchemaError, Scope.Scope> {
      const { cwd } = input;
      if (!path.isAbsolute(configured) || !path.isAbsolute(cwd)) return "withhold";
      if (windows && !/^[a-z]:[\\/]/iu.test(configured)) return "withhold";
      const workspace = yield* fs.realPath(cwd);
      const executable = yield* fs.realPath(configured);
      if (!outside(cwd, configured) || !outside(workspace, executable)) {
        return "withhold";
      }
      const stat = yield* fs.stat(executable);
      if (stat.type !== "File" || (!windows && (stat.mode & 0o022) !== 0)) {
        return "withhold";
      }

      const request = yield* encodeRequest({ ...input, version: 1 });
      const child = yield* spawner.spawn(
        ChildProcess.make(executable, [], {
          cwd: path.parse(executable).root,
          env: childEnv,
          extendEnv: false,
          shell: false,
          stderr: "ignore",
          forceKillAfter: "1 second",
        }),
      );
      const [stdout, code] = yield* Effect.all(
        [
          collectUint8StreamText({ stream: child.stdout, maxBytes: 1024 }),
          child.exitCode,
          Stream.run(Stream.encodeText(Stream.make(request + "\n")), child.stdin),
        ],
        { concurrency: "unbounded" },
      );
      if (code !== 0 || stdout.invalidUtf8 || stdout.truncated) return "withhold";
      const decision = decisionPattern.exec(stdout.text)?.[1];
      return decision === "allow" || decision === "verified" ? decision : "withhold";
    },
    Effect.timeout("120 seconds"),
    Effect.scoped,
    Effect.orElseSucceed(() => "withhold" as const),
    Effect.catchDefect(() => Effect.succeed("withhold" as const)),
  );
  return check;
});
