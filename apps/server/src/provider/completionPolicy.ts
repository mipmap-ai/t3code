import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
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
const Activity = Schema.Literals(["mutation", "unknown", "readOnly"]);
const encodeActivityRequest = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ ...Request.fields, version: Schema.Literal(2), activity: Activity }),
  ),
);
export type CompletionActivity = typeof Activity.Type;
export type CompletionPolicyInput = Omit<typeof Request.Type, "version"> & {
  readonly activity?: CompletionActivity | undefined;
};

type Decision = "allow" | "verified" | "withhold";
export type CompletionPolicy = (input: CompletionPolicyInput) => Effect.Effect<Decision>;

// Match the entire one-field response. JSON.parse would accept duplicate, conflicting decisions.
const decisionPattern =
  /^[ \t\r\n]*\{[ \t\r\n]*"decision"[ \t\r\n]*:[ \t\r\n]*"(allow|verified|withhold)"[ \t\r\n]*\}[ \t\r\n]*$/u;

const completionPolicyConfig = Effect.map(HostProcess.Environment, (env) => ({
  command: env.T3CODE_COMPLETION_POLICY,
  version: env.T3CODE_COMPLETION_POLICY_VERSION ?? "1",
}));
export const completionPolicyEnabled = Effect.map(
  completionPolicyConfig,
  ({ command }) => command !== undefined,
);
export const completionActivityEnabled = Effect.map(
  completionPolicyConfig,
  ({ command, version }) => command !== undefined && version === "2",
);

export const makeCompletionPolicy = Effect.fn("CompletionPolicy.make")(function* () {
  const { command: configured, version } = yield* completionPolicyConfig;
  if (configured === undefined) return undefined;
  const env = yield* HostProcess.Environment;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const windows = (yield* HostProcess.Platform) === "win32";
  const uid = yield* HostProcess.UserId;
  const childEnv = windows
    ? { SystemRoot: env.SystemRoot, USERPROFILE: env.USERPROFILE }
    : { HOME: env.HOME, PATH: "/usr/bin:/bin" };

  const outside = (root: string, file: string) => {
    const relative = path.relative(root, file);
    return relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  };

  const trustedPath = Effect.fn("CompletionPolicy.trustedPath")(function* (file: string) {
    if (uid === undefined || path.normalize(file) !== file) return false;
    let entry = file;
    while (true) {
      const info = yield* fs.lstat(entry);
      const owner = Option.getOrUndefined(info.uid);
      if (owner !== 0 && owner !== uid) return false;
      // Permit system aliases such as /tmp and its root-owned sticky directory
      // when the executable itself lives inside a protected subdirectory.
      const alias = entry !== file && owner === 0 && info.type === "SymbolicLink";
      const sticky =
        owner === 0 &&
        info.type === "Directory" &&
        (info.mode & 0o1000) !== 0 &&
        entry !== path.dirname(file);
      if (!alias && !sticky && (info.mode & 0o022) !== 0) return false;
      if (!alias && info.type !== (entry === file ? "File" : "Directory")) return false;
      const parent = path.dirname(entry);
      if (parent === entry) return true;
      entry = parent;
    }
  });

  const check: CompletionPolicy = Effect.fn("CompletionPolicy.check")(
    function* (
      input: CompletionPolicyInput,
    ): Effect.fn.Return<Decision, PlatformError.PlatformError | Schema.SchemaError, Scope.Scope> {
      if (version !== "1" && version !== "2") return "withhold";
      const { cwd } = input;
      if (!path.isAbsolute(configured) || !path.isAbsolute(cwd)) return "withhold";
      if (windows && !/^[a-z]:[\\/]/iu.test(configured)) return "withhold";
      const workspace = yield* fs.realPath(cwd);
      const executable = yield* fs.realPath(configured);
      if (!outside(cwd, configured) || !outside(workspace, executable)) {
        return "withhold";
      }
      if (windows && (yield* fs.stat(executable)).type !== "File") return "withhold";
      if (!windows && !(yield* trustedPath(configured))) return "withhold";
      if (!windows && executable !== configured && !(yield* trustedPath(executable)))
        return "withhold";

      const { activity = "unknown", ...fields } = input;
      const request = yield* version === "2"
        ? encodeActivityRequest({ ...fields, version: 2, activity })
        : encodeRequest({ ...fields, version: 1 });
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
