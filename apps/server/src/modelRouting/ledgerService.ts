import {
  DEFAULT_MAX_OFFLINE_POLICY_AGE_MS,
  MODEL_ROUTING_SYNC_INTERVAL_MS,
  ModelRoutingConfig,
  ModelRoutingRunLogEntry,
  isSafeLedgerRelativePath,
  type ModelRoutingBan,
  type ModelRoutingCatalogEntry,
  type ModelRoutingEvalDefinition,
  type ModelRoutingLedgerStatus,
  type ModelRoutingPolicySnapshot,
  type ModelRoutingRecord,
  type ModelRoutingRecordStatus,
  type ModelRoutingSaveBenchmarkRequest,
  type ModelRoutingSetupStatus,
  type Sha256Hex,
} from "@t3tools/contracts/modelRouting";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerConfig from "../config.ts";
import { canonicalJson, compareCodeUnits, sha256Hex } from "./canonicalJson.ts";
import {
  type EvalDigestSpec,
  commandLedgerPathCandidates,
  uncoveredCommandPathError,
  validateCatalogAdditionsFile,
  validateEvalsFile,
  validateOverridesFile,
} from "./evals.ts";
import { computePolicyDigest } from "./policyDigest.ts";
import {
  encodeRecordPath,
  omitRecordUsage,
  resolveRecordConflict,
  validateRecordAtPath,
} from "./records.ts";

const GIT_AUTHOR_ARGS = [
  "-c",
  "user.name=T3 Code Model Routing",
  "-c",
  "user.email=model-routing@t3.local",
  "-c",
  "commit.gpgsign=false",
] as const;

const PersistedSyncState = Schema.Struct({
  lastValidatedCommit: Schema.NullOr(Schema.String),
  lastPulledAtMs: Schema.NullOr(Schema.Number),
  pendingBootstrapCommit: Schema.optional(Schema.NullOr(Schema.String)),
  configuredSinceMs: Schema.optional(Schema.NullOr(Schema.Number)),
});
type PersistedSyncState = typeof PersistedSyncState.Type;

const decodeConfigFromJson = Schema.decodeUnknownOption(Schema.fromJsonString(ModelRoutingConfig));
const decodeSyncStateFromJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(PersistedSyncState),
);
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export class ModelRoutingLedgerError extends Schema.TaggedError<ModelRoutingLedgerError>()(
  "ModelRoutingLedgerError",
  {
    code: Schema.Literals([
      "ledger_not_configured",
      "policy_unavailable",
      "invalid_record",
      "dirty_working_tree",
      "git_error",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

export type ModelRoutingWriteRecordResult = {
  readonly status: "written";
  readonly recordPath: string;
  readonly record: ModelRoutingRecord;
};

export type ModelRoutingSkipRecordResult =
  | {
      readonly status: "written";
      readonly recordPath: string;
      readonly record: ModelRoutingRecord;
    }
  | {
      readonly status: "aborted";
      readonly reason: "outcome_already_exists";
      readonly recordPath: string;
      readonly existingStatus: Exclude<ModelRoutingRecordStatus, "skipped">;
    };

export interface ModelRoutingLedgerServiceShape {
  readonly rootDir: string;
  readonly ledgerDir: string;
  readonly configPath: string;
  readonly start: Effect.Effect<void>;
  readonly awaitStartup: Effect.Effect<void>;
  readonly awaitIdle: Effect.Effect<void>;
  readonly sync: Effect.Effect<ModelRoutingLedgerStatus>;
  readonly getStatus: Effect.Effect<ModelRoutingLedgerStatus>;
  readonly getConfig: Effect.Effect<{
    readonly ledgerRemoteUrl: string | null;
    readonly ledgerBranch: string;
    readonly maxOfflinePolicyAgeMs: number;
  }>;
  readonly updateConfig: (input: {
    readonly ledgerRemoteUrl: string;
    readonly ledgerBranch?: string;
  }) => Effect.Effect<ModelRoutingLedgerStatus, ModelRoutingLedgerError>;
  readonly getActiveSnapshot: Effect.Effect<ModelRoutingPolicySnapshot | null>;
  readonly listRunLogs: Effect.Effect<ReadonlyArray<ModelRoutingRunLogEntry>>;
  readonly appendRunLog: (
    entry: ModelRoutingRunLogEntry,
  ) => Effect.Effect<void, ModelRoutingLedgerError>;
  readonly saveBenchmark: (
    input: ModelRoutingSaveBenchmarkRequest,
  ) => Effect.Effect<
    { readonly eval: ModelRoutingEvalDefinition; readonly versionBumped: boolean },
    ModelRoutingLedgerError
  >;
  readonly setBan: (ban: ModelRoutingBan) => Effect.Effect<void, ModelRoutingLedgerError>;
  readonly removeBan: (
    canonicalModel: string,
    driverKind?: string,
  ) => Effect.Effect<void, ModelRoutingLedgerError>;
  readonly mapCatalogAddition: (
    entry: ModelRoutingCatalogEntry,
  ) => Effect.Effect<void, ModelRoutingLedgerError>;
  readonly writeRecord: (
    record: ModelRoutingRecord,
  ) => Effect.Effect<ModelRoutingWriteRecordResult, ModelRoutingLedgerError>;
  readonly skipRecord: (
    record: ModelRoutingRecord,
  ) => Effect.Effect<ModelRoutingSkipRecordResult, ModelRoutingLedgerError>;
}

export class ModelRoutingLedgerService extends Context.Service<
  ModelRoutingLedgerService,
  ModelRoutingLedgerServiceShape
>()("t3/modelRouting/ledgerService/ModelRoutingLedgerService") {}

interface GitResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface GitBytesResult {
  readonly code: number;
  readonly stdout: Uint8Array;
  readonly stderr: string;
}

interface SyncResult {
  readonly pulled: boolean;
  readonly error: string | null;
}

interface LsTreeEntry {
  readonly mode: string;
  readonly type: string;
  readonly sha: string;
  readonly filePath: string;
}

interface InternalState {
  readonly setupStatus: ModelRoutingSetupStatus;
  readonly snapshot: ModelRoutingPolicySnapshot | null;
  readonly lastPulledAtMs: number | null;
  readonly configuredSinceMs: number | null;
  readonly unpushedCount: number;
  readonly lastSyncError: string | null;
  readonly maxOfflinePolicyAgeMs: number;
  readonly failClosedOnSnapshotDrift: boolean;
}

interface ResolvedConfig {
  readonly ledgerRemoteUrl: string | undefined;
  readonly maxOfflinePolicyAgeMs: number;
  readonly failClosedOnSnapshotDrift: boolean;
  readonly configError: string | null;
}

const formatGitError = (args: ReadonlyArray<string>, res: GitResult): string => {
  const detail = res.stderr.trim() || res.stdout.trim() || `exit code ${String(res.code)}`;
  return `git ${args[0] ?? "command"} failed: ${detail}`;
};

const isRecordJsonPath = (relPath: string): boolean =>
  relPath.startsWith("records/") &&
  relPath.endsWith(".json") &&
  !relPath.slice("records/".length).includes("/");

const parseLsTreeEntries = (stdout: string): ReadonlyArray<LsTreeEntry> => {
  const entries: Array<LsTreeEntry> = [];
  for (const raw of stdout.split("\0")) {
    if (raw.length === 0) continue;
    const tabIndex = raw.indexOf("\t");
    if (tabIndex <= 0) continue;
    const meta = raw.slice(0, tabIndex).split(" ");
    const mode = meta[0];
    const type = meta[1];
    const sha = meta[2];
    const filePath = raw.slice(tabIndex + 1);
    if (mode !== undefined && type !== undefined && sha !== undefined && filePath.length > 0) {
      entries.push({ mode, type, sha, filePath });
    }
  }
  return entries;
};

const resolveSymlinkTargetInTree = (currentPath: string, linkTarget: string): string | null => {
  if (linkTarget.length === 0 || linkTarget.startsWith("/") || linkTarget.includes("\\")) {
    return null;
  }
  const segments = currentPath.split("/").slice(0, -1);
  for (const part of linkTarget.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  if (segments.length === 0) return null;
  const resolved = segments.join("/");
  return isSafeLedgerRelativePath(resolved) ? resolved : null;
};

const collectStreamBytes = (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
): Effect.Effect<Uint8Array> =>
  Stream.runCollect(stream).pipe(
    Effect.map((chunks) => {
      let totalLength = 0;
      for (const chunk of chunks) {
        totalLength += chunk.byteLength;
      }
      const combined = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return combined;
    }),
    Effect.catchCause(() => Effect.succeed(new Uint8Array(0))),
  );

const collectStreamText = (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
): Effect.Effect<string> =>
  Stream.runCollect(stream).pipe(
    Effect.map((chunks) => {
      const decoder = new TextDecoder();
      let text = "";
      for (const chunk of chunks) {
        text += decoder.decode(chunk, { stream: true });
      }
      text += decoder.decode();
      return text;
    }),
    Effect.catchCause(() => Effect.succeed("")),
  );

const makeModelRoutingLedgerService = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const serviceScope = yield* Effect.scope;

  const rootDir = path.join(serverConfig.baseDir, "userdata", "patches", "model-routing");
  const configPath = path.join(rootDir, "config.json");
  const ledgerDir = path.join(rootDir, "ledger");
  const retryQueuePath = path.join(rootDir, "retry-queue.json");
  const syncStatePath = path.join(rootDir, "sync-state.json");
  const serviceMergeMarkerPath = path.join(rootDir, "service-merge-in-progress");

  const ambientSshCommand = yield* Config.option(Config.String("GIT_SSH_COMMAND")).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const gitEnv: Readonly<Record<string, string>> = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GCM_INTERACTIVE: "never",
    GIT_SSH_COMMAND: Option.getOrElse(ambientSshCommand, () => "ssh -o BatchMode=yes"),
    GIT_CEILING_DIRECTORIES: rootDir,
  };

  const mutex = yield* Semaphore.make(1);
  const startupDeferred = yield* Deferred.make<void>();
  const startedRef = yield* Ref.make(false);
  const activePeriodicSyncRef = yield* Ref.make<Deferred.Deferred<void> | null>(null);
  const stateRef = yield* Ref.make<InternalState>({
    setupStatus: "ledger_not_configured",
    snapshot: null,
    lastPulledAtMs: null,
    configuredSinceMs: null,
    unpushedCount: 0,
    lastSyncError: null,
    maxOfflinePolicyAgeMs: DEFAULT_MAX_OFFLINE_POLICY_AGE_MS,
    failClosedOnSnapshotDrift: true,
  });

  const runGit = Effect.fn("ModelRoutingLedgerService.runGit")(function* (
    cwd: string | undefined,
    args: ReadonlyArray<string>,
  ): Effect.fn.Return<GitResult> {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const command = ChildProcess.make("git", [...GIT_AUTHOR_ARGS, ...args], {
          ...(cwd !== undefined ? { cwd } : {}),
          env: gitEnv,
          extendEnv: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const handle = yield* spawner.spawn(command);
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [collectStreamText(handle.stdout), collectStreamText(handle.stderr), handle.exitCode],
          { concurrency: "unbounded" },
        );
        return {
          code: Number(exitCode),
          stdout,
          stderr,
        };
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.succeed<GitResult>({
          code: 1,
          stdout: "",
          stderr: String(cause),
        }),
      ),
    );
  });

  const runGitBytes = Effect.fn("ModelRoutingLedgerService.runGitBytes")(function* (
    cwd: string | undefined,
    args: ReadonlyArray<string>,
  ): Effect.fn.Return<GitBytesResult> {
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const command = ChildProcess.make("git", [...GIT_AUTHOR_ARGS, ...args], {
          ...(cwd !== undefined ? { cwd } : {}),
          env: gitEnv,
          extendEnv: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const handle = yield* spawner.spawn(command);
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [collectStreamBytes(handle.stdout), collectStreamText(handle.stderr), handle.exitCode],
          { concurrency: "unbounded" },
        );
        return {
          code: Number(exitCode),
          stdout,
          stderr,
        };
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.succeed<GitBytesResult>({
          code: 1,
          stdout: new Uint8Array(0),
          stderr: String(cause),
        }),
      ),
    );
  });

  const readSyncState = Effect.gen(function* (): Effect.fn.Return<PersistedSyncState | null> {
    const exists = yield* fs.exists(syncStatePath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return null;
    const raw = yield* fs.readFileString(syncStatePath).pipe(Effect.option);
    if (Option.isNone(raw)) return null;
    const decoded = decodeSyncStateFromJson(raw.value);
    return Option.isSome(decoded) ? decoded.value : null;
  });

  const writeSyncState = Effect.fn("ModelRoutingLedgerService.writeSyncState")(function* (
    nextState: PersistedSyncState,
  ) {
    yield* fs.makeDirectory(rootDir, { recursive: true }).pipe(Effect.ignore);
    const { configuredSinceMs } = yield* Ref.get(stateRef);
    const payload = canonicalJson({
      configuredSinceMs,
      lastPulledAtMs: nextState.lastPulledAtMs,
      lastValidatedCommit: nextState.lastValidatedCommit,
      pendingBootstrapCommit: nextState.pendingBootstrapCommit ?? null,
    });
    yield* fs.writeFileString(syncStatePath, `${payload}\n`).pipe(Effect.ignore);
  });

  const readConfig = Effect.gen(function* (): Effect.fn.Return<ResolvedConfig> {
    const exists = yield* fs.exists(configPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return {
        ledgerRemoteUrl: undefined,
        maxOfflinePolicyAgeMs: DEFAULT_MAX_OFFLINE_POLICY_AGE_MS,
        failClosedOnSnapshotDrift: true,
        configError: null,
      };
    }
    const raw = yield* fs.readFileString(configPath).pipe(Effect.option);
    if (Option.isNone(raw)) {
      return {
        ledgerRemoteUrl: undefined,
        maxOfflinePolicyAgeMs: DEFAULT_MAX_OFFLINE_POLICY_AGE_MS,
        failClosedOnSnapshotDrift: true,
        configError: `Could not read ${configPath}`,
      };
    }
    const decoded = decodeConfigFromJson(raw.value);
    if (Option.isNone(decoded)) {
      return {
        ledgerRemoteUrl: undefined,
        maxOfflinePolicyAgeMs: DEFAULT_MAX_OFFLINE_POLICY_AGE_MS,
        failClosedOnSnapshotDrift: true,
        configError: `Invalid JSON or schema in ${configPath}`,
      };
    }
    return {
      ledgerRemoteUrl: decoded.value.ledgerRemoteUrl,
      maxOfflinePolicyAgeMs:
        decoded.value.maxOfflinePolicyAgeMs ?? DEFAULT_MAX_OFFLINE_POLICY_AGE_MS,
      failClosedOnSnapshotDrift: decoded.value.failClosedOnSnapshotDrift ?? true,
      configError: null,
    };
  });

  const existingCloneOrigin = Effect.gen(function* () {
    const exists = yield* fs
      .exists(path.join(ledgerDir, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (!exists) return undefined;
    const res = yield* runGit(ledgerDir, ["remote", "get-url", "origin"]);
    const url = res.stdout.trim();
    return res.code === 0 && url.length > 0 ? url : undefined;
  });

  const currentBranch = Effect.gen(function* () {
    const res = yield* runGit(ledgerDir, ["symbolic-ref", "--short", "HEAD"]);
    const name = res.stdout.trim();
    return res.code === 0 && name.length > 0 ? name : "main";
  });

  const headCommitOf = Effect.fn("ModelRoutingLedgerService.headCommitOf")(function* (dir: string) {
    const res = yield* runGit(dir, ["rev-parse", "--verify", "HEAD"]);
    return res.code === 0 ? res.stdout.trim() : null;
  });

  const remoteTrackingRef = Effect.fn("ModelRoutingLedgerService.remoteTrackingRef")(function* (
    branch: string,
  ) {
    const direct = `refs/remotes/origin/${branch}`;
    const directRes = yield* runGit(ledgerDir, ["rev-parse", "--verify", "--quiet", direct]);
    if (directRes.code === 0) return direct;

    const symRes = yield* runGit(ledgerDir, [
      "symbolic-ref",
      "--quiet",
      "refs/remotes/origin/HEAD",
    ]);
    if (symRes.code === 0 && symRes.stdout.trim().length > 0) {
      return symRes.stdout.trim();
    }

    const listRes = yield* runGit(ledgerDir, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/remotes/origin/",
    ]);
    if (listRes.code === 0) {
      const first = listRes.stdout
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0 && line !== "refs/remotes/origin/HEAD");
      if (first) return first;
    }
    return null;
  });

  const countUnpushed = Effect.fn("ModelRoutingLedgerService.countUnpushed")(function* (
    branch: string,
  ) {
    const head = yield* headCommitOf(ledgerDir);
    if (head === null) return 0;
    const tracking = yield* remoteTrackingRef(branch);
    const revSpec = tracking !== null ? `${tracking}..HEAD` : "HEAD";
    const res = yield* runGit(ledgerDir, ["rev-list", "--count", revSpec]);
    if (res.code !== 0) return 0;
    const count = Number.parseInt(res.stdout.trim(), 10);
    return Number.isNaN(count) ? 0 : count;
  });

  const persistRetryQueue = Effect.fn("ModelRoutingLedgerService.persistRetryQueue")(function* (
    unpushedCount: number,
    headCommit: string | null,
  ) {
    if (unpushedCount <= 0) {
      yield* fs.remove(retryQueuePath, { force: true }).pipe(Effect.ignore);
      return;
    }
    const now = yield* DateTime.now;
    yield* fs.makeDirectory(rootDir, { recursive: true }).pipe(Effect.ignore);
    const payload = canonicalJson({
      headCommit,
      unpushedCount,
      updatedAt: DateTime.formatIso(now),
    });
    yield* fs.writeFileString(retryQueuePath, `${payload}\n`).pipe(Effect.ignore);
  });

  const resolveCommitSha = Effect.fn("ModelRoutingLedgerService.resolveCommitSha")(function* (
    dir: string,
    revision: string,
  ) {
    const res = yield* runGit(dir, ["rev-parse", "--verify", `${revision}^{commit}`]);
    return res.code === 0 ? res.stdout.trim() : null;
  });

  const readCommittedSnapshot = Effect.fn("ModelRoutingLedgerService.readCommittedSnapshot")(
    function* (
      dir: string,
      revision?: string,
    ): Effect.fn.Return<
      | { readonly ok: true; readonly snapshot: ModelRoutingPolicySnapshot }
      | { readonly ok: false; readonly error: string }
    > {
      const rev =
        revision !== undefined ? yield* resolveCommitSha(dir, revision) : yield* headCommitOf(dir);
      if (rev === null) {
        return { ok: false as const, error: "Ledger clone has no committed HEAD." };
      }

      const treeRes = yield* runGit(dir, ["ls-tree", "-r", "--name-only", "-z", rev]);
      if (treeRes.code !== 0) {
        return { ok: false as const, error: formatGitError(["ls-tree"], treeRes) };
      }
      const treePaths = treeRes.stdout.split("\0").filter((entry) => entry.length > 0);

      const readRevisionJson = Effect.fn("ModelRoutingLedgerService.readRevisionJson")(function* (
        relPath: string,
      ) {
        const showRes = yield* runGit(dir, ["show", `${rev}:${relPath}`]);
        if (showRes.code !== 0) {
          return { ok: false as const, error: `Missing ${relPath} in committed revision ${rev}.` };
        }
        const parsed = decodeUnknownJson(showRes.stdout);
        if (Option.isNone(parsed)) {
          return {
            ok: false as const,
            error: `Invalid JSON in ${relPath} at committed revision ${rev}.`,
          };
        }
        return { ok: true as const, value: parsed.value };
      });

      const evalsRaw = yield* readRevisionJson("evals.json");
      if (!evalsRaw.ok) return evalsRaw;
      const evals = validateEvalsFile(evalsRaw.value);
      if (Option.isNone(evals)) {
        return { ok: false as const, error: `Invalid evals.json in committed revision ${rev}.` };
      }

      const additionsRaw = yield* readRevisionJson("catalog-additions.json");
      if (!additionsRaw.ok) return additionsRaw;
      const catalogAdditions = validateCatalogAdditionsFile(additionsRaw.value);
      if (Option.isNone(catalogAdditions)) {
        return {
          ok: false as const,
          error: `Invalid catalog-additions.json in committed revision ${rev}.`,
        };
      }

      const overridesRaw = yield* readRevisionJson("overrides.json");
      if (!overridesRaw.ok) return overridesRaw;
      const overrides = validateOverridesFile(overridesRaw.value);
      if (Option.isNone(overrides)) {
        return {
          ok: false as const,
          error: `Invalid overrides.json in committed revision ${rev}.`,
        };
      }

      const records: Record<string, ModelRoutingRecord> = {};
      const recordPaths = treePaths.filter(isRecordJsonPath);
      for (const recPath of recordPaths) {
        const recRaw = yield* readRevisionJson(recPath);
        if (!recRaw.ok) return recRaw;
        const validated = validateRecordAtPath(recPath, recRaw.value);
        if (Option.isNone(validated)) {
          return {
            ok: false as const,
            error: `Invalid or mismatched record at ${recPath} in committed revision ${rev}.`,
          };
        }
        records[recPath] = validated.value;
      }

      const policyDigest = computePolicyDigest({
        evals: evals.value,
        catalogAdditions: catalogAdditions.value,
        overrides: overrides.value,
        records,
      });

      return {
        ok: true as const,
        snapshot: {
          headCommit: rev,
          policyDigest,
          evals: evals.value,
          catalogAdditions: catalogAdditions.value,
          overrides: overrides.value,
          records,
        },
      };
    },
  );

  const listRecordBlobs = Effect.fn("ModelRoutingLedgerService.listRecordBlobs")(function* (
    dir: string,
    rev: string,
  ): Effect.fn.Return<ReadonlyMap<string, string>> {
    const res = yield* runGit(dir, ["ls-tree", "-r", "-z", rev, "--", "records"]);
    const blobs = new Map<string, string>();
    if (res.code !== 0) return blobs;
    for (const entry of parseLsTreeEntries(res.stdout)) {
      if (entry.type === "blob" && isRecordJsonPath(entry.filePath)) {
        blobs.set(entry.filePath, entry.sha);
      }
    }
    return blobs;
  });

  const lsTreeEntry = Effect.fn("ModelRoutingLedgerService.lsTreeEntry")(function* (
    dir: string,
    rev: string,
    relPath: string,
  ) {
    const res = yield* runGit(dir, ["--literal-pathspecs", "ls-tree", "-z", rev, "--", relPath]);
    if (res.code !== 0) return { ok: false as const };
    const entry = parseLsTreeEntries(res.stdout).find(
      (candidate) => candidate.filePath === relPath,
    );
    return { ok: true as const, entry };
  });

  /** Resolves a ledger-relative path inside a committed tree, following symlinks in every component. */
  const resolveTreePath = Effect.fn("ModelRoutingLedgerService.resolveTreePath")(function* (
    dir: string,
    rev: string,
    relPath: string,
  ): Effect.fn.Return<
    | { readonly kind: "blob"; readonly sha: string }
    | { readonly kind: "tree" }
    | { readonly kind: "missing" }
    | { readonly kind: "escape" }
    | { readonly kind: "error"; readonly error: string }
  > {
    let remaining = relPath.split("/");
    let resolvedPrefix: Array<string> = [];
    for (let hop = 0; hop < 64; hop += 1) {
      const component = remaining[0];
      if (component === undefined) return { kind: "tree" as const };
      const currentPath = [...resolvedPrefix, component].join("/");
      const listed = yield* lsTreeEntry(dir, rev, currentPath);
      if (!listed.ok) return { kind: "error" as const, error: "Could not list committed tree" };
      const entry = listed.entry;
      if (entry === undefined) return { kind: "missing" as const };
      const rest = remaining.slice(1);
      if (entry.mode === "120000") {
        const linkTargetRes = yield* runGit(dir, ["cat-file", "blob", entry.sha]);
        if (linkTargetRes.code !== 0) {
          return { kind: "error" as const, error: "Could not read committed symlink target" };
        }
        const target = resolveSymlinkTargetInTree(currentPath, linkTargetRes.stdout);
        if (target === null) return { kind: "escape" as const };
        resolvedPrefix = [];
        remaining = [...target.split("/"), ...rest];
        continue;
      }
      if (entry.type === "tree") {
        resolvedPrefix = [...resolvedPrefix, component];
        remaining = rest;
        continue;
      }
      if (entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755")) {
        return rest.length === 0
          ? { kind: "blob" as const, sha: entry.sha }
          : { kind: "missing" as const };
      }
      return { kind: "error" as const, error: `Unsupported git mode ${entry.mode}` };
    }
    return { kind: "error" as const, error: "Exceeded symlink resolution limit" };
  });

  const listPolicyEntries = Effect.fn("ModelRoutingLedgerService.listPolicyEntries")(function* (
    dir: string,
    rev: string,
  ): Effect.fn.Return<ReadonlyMap<string, string>> {
    const res = yield* runGit(dir, ["ls-tree", "-r", "-z", rev]);
    const entries = new Map<string, string>();
    if (res.code !== 0) return entries;
    for (const entry of parseLsTreeEntries(res.stdout)) {
      if (!isRecordJsonPath(entry.filePath)) {
        entries.set(entry.filePath, `${entry.mode} ${entry.sha}`);
      }
    }
    return entries;
  });

  const computeEvalDigestAtRevision = Effect.fn(
    "ModelRoutingLedgerService.computeEvalDigestAtRevision",
  )(function* (
    dir: string,
    rev: string,
    spec: EvalDigestSpec,
  ): Effect.fn.Return<
    | { readonly ok: true; readonly digest: Sha256Hex }
    | { readonly ok: false; readonly error: string }
  > {
    if (spec.command.length === 0 || spec.command.some((part) => part.length === 0)) {
      return {
        ok: false as const,
        error: "Eval command must be a non-empty argv array of non-empty strings.",
      };
    }
    if (spec.inputs.length === 0) {
      return {
        ok: false as const,
        error: "Eval inputs must list at least one ledger-relative file path.",
      };
    }

    const seenPaths = new Set<string>();
    const hashedInputs: Array<{ readonly path: string; readonly sha256: Sha256Hex }> = [];

    for (const inputPath of spec.inputs) {
      if (!isSafeLedgerRelativePath(inputPath)) {
        return {
          ok: false as const,
          error: `Eval input path escapes or is not a safe ledger-relative path: ${inputPath}`,
        };
      }
      if (seenPaths.has(inputPath)) {
        return {
          ok: false as const,
          error: `Duplicate eval input path: ${inputPath}`,
        };
      }
      seenPaths.add(inputPath);

      const resolved = yield* resolveTreePath(dir, rev, inputPath);
      if (resolved.kind !== "blob") {
        return {
          ok: false as const,
          error:
            resolved.kind === "escape"
              ? `Eval input resolves outside ledger checkout: ${inputPath}`
              : resolved.kind === "error"
                ? `${resolved.error} in revision ${rev}: ${inputPath}`
                : `Eval input is missing or not a regular file in revision ${rev}: ${inputPath}`,
        };
      }
      const resolvedBlobSha = resolved.sha;

      const blobRes = yield* runGitBytes(dir, ["cat-file", "blob", resolvedBlobSha]);
      if (blobRes.code !== 0) {
        return {
          ok: false as const,
          error: `Could not read eval input blob in revision ${rev}: ${inputPath}`,
        };
      }
      hashedInputs.push({
        path: inputPath,
        sha256: sha256Hex(blobRes.stdout),
      });
    }

    for (const candidate of commandLedgerPathCandidates(spec.command)) {
      if (seenPaths.has(candidate)) continue;
      const resolved = yield* resolveTreePath(dir, rev, candidate);
      if (resolved.kind !== "missing") {
        return { ok: false as const, error: uncoveredCommandPathError(candidate) };
      }
    }

    hashedInputs.sort((left, right) => compareCodeUnits(left.path, right.path));
    const digestPayload = canonicalJson({
      command: [...spec.command],
      inputs: hashedInputs,
    });
    return {
      ok: true as const,
      digest: sha256Hex(digestPayload),
    };
  });

  const isUnpublishedServiceBootstrap = Effect.fn(
    "ModelRoutingLedgerService.isUnpublishedServiceBootstrap",
  )(function* (dir: string, rev: string, persisted: PersistedSyncState | null) {
    if (persisted === null || persisted.pendingBootstrapCommit !== rev) {
      return false;
    }
    const countRes = yield* runGit(dir, ["rev-list", "--count", rev]);
    if (countRes.code !== 0 || countRes.stdout.trim() !== "1") {
      return false;
    }
    const treeRes = yield* runGit(dir, ["ls-tree", "-r", "--name-only", "-z", rev]);
    if (treeRes.code !== 0) {
      return false;
    }
    const files = treeRes.stdout
      .split("\0")
      .filter((entry) => entry.length > 0)
      .toSorted(compareCodeUnits);
    const expectedFiles = [
      "catalog-additions.json",
      "evals.json",
      "overrides.json",
      "records/.gitkeep",
    ];
    if (
      files.length !== expectedFiles.length ||
      files.some((file, index) => file !== expectedFiles[index])
    ) {
      return false;
    }
    const snap = yield* readCommittedSnapshot(dir, rev);
    if (!snap.ok) return false;
    return (
      snap.snapshot.evals.defaultOptionTargets.length === 0 &&
      snap.snapshot.evals.evals.length === 0 &&
      snap.snapshot.catalogAdditions.additions.length === 0 &&
      snap.snapshot.overrides.bans.length === 0 &&
      Object.keys(snap.snapshot.records).length === 0
    );
  });

  const restoreCachedSnapshotIfNeeded = Effect.fn(
    "ModelRoutingLedgerService.restoreCachedSnapshotIfNeeded",
  )(function* () {
    const current = yield* Ref.get(stateRef);
    if (current.snapshot !== null && current.lastPulledAtMs !== null) return;
    const persisted = yield* readSyncState;
    if (
      persisted === null ||
      persisted.lastValidatedCommit === null ||
      persisted.lastPulledAtMs === null
    ) {
      return;
    }
    const persistedPulledAtMs = persisted.lastPulledAtMs;
    let restoredSnapshot = current.snapshot;
    if (restoredSnapshot === null) {
      const headLoaded = yield* readCommittedSnapshot(ledgerDir);
      const restored = headLoaded.ok
        ? headLoaded
        : yield* readCommittedSnapshot(ledgerDir, persisted.lastValidatedCommit);
      if (!restored.ok) return;
      restoredSnapshot = restored.snapshot;
    }
    const snapshot = restoredSnapshot;
    yield* Ref.update(stateRef, (prev) => ({
      ...prev,
      snapshot: prev.snapshot ?? snapshot,
      lastPulledAtMs: prev.lastPulledAtMs ?? persistedPulledAtMs,
    }));
  });

  const bootstrapEmptyClone = Effect.fn("ModelRoutingLedgerService.bootstrapEmptyClone")(
    function* (branch: string) {
      yield* fs.makeDirectory(path.join(ledgerDir, "records"), { recursive: true });
      yield* fs.writeFileString(
        path.join(ledgerDir, "evals.json"),
        `${canonicalJson({ defaultOptionTargets: [], evals: [] })}\n`,
      );
      yield* fs.writeFileString(
        path.join(ledgerDir, "catalog-additions.json"),
        `${canonicalJson({ additions: [] })}\n`,
      );
      yield* fs.writeFileString(
        path.join(ledgerDir, "overrides.json"),
        `${canonicalJson({ bans: [] })}\n`,
      );
      yield* fs.writeFileString(path.join(ledgerDir, "records", ".gitkeep"), "");

      const addRes = yield* runGit(ledgerDir, [
        "add",
        "--",
        "evals.json",
        "catalog-additions.json",
        "overrides.json",
        "records/.gitkeep",
      ]);
      if (addRes.code !== 0) {
        return { ok: false as const, error: formatGitError(["add"], addRes) };
      }

      const commitRes = yield* runGit(ledgerDir, [
        "commit",
        "-m",
        "Bootstrap model routing ledger",
      ]);
      if (commitRes.code !== 0) {
        return { ok: false as const, error: formatGitError(["commit"], commitRes) };
      }

      const bootHead = yield* headCommitOf(ledgerDir);
      if (bootHead !== null) {
        yield* writeSyncState({
          lastValidatedCommit: null,
          lastPulledAtMs: null,
          pendingBootstrapCommit: bootHead,
        });
      }

      const pushRes = yield* runGit(ledgerDir, ["push", "-u", "origin", `HEAD:${branch}`]);
      if (pushRes.code !== 0) {
        return { ok: false as const, error: formatGitError(["push"], pushRes) };
      }
      return { ok: true as const };
    },
    Effect.catch((error) => Effect.succeed({ ok: false as const, error: String(error) })),
  );

  /** Initializes a clone with no checked-out HEAD: bootstraps only an origin with no branches. */
  const initializeUnbornClone = Effect.fn("ModelRoutingLedgerService.initializeUnbornClone")(
    function* (unbornBranch: string) {
      const listRes = yield* runGit(ledgerDir, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/remotes/origin/",
      ]);
      if (listRes.code !== 0) {
        return { ok: false as const, error: formatGitError(["for-each-ref"], listRes) };
      }
      const remoteBranches = listRes.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && line !== "refs/remotes/origin/HEAD")
        .map((line) => line.slice("refs/remotes/origin/".length))
        .toSorted(compareCodeUnits);
      if (remoteBranches.length === 0) {
        const boot = yield* bootstrapEmptyClone(unbornBranch);
        return boot.ok ? { ok: true as const, branch: unbornBranch } : boot;
      }
      const target = remoteBranches.includes(unbornBranch)
        ? unbornBranch
        : remoteBranches.length === 1
          ? remoteBranches[0]
          : undefined;
      if (target === undefined) {
        return {
          ok: false as const,
          error: `Ambiguous ledger origin: no default branch is checked out and origin has branches ${remoteBranches.join(", ")}.`,
        };
      }
      const checkoutRes = yield* runGit(ledgerDir, [
        "checkout",
        "-B",
        target,
        "--track",
        `refs/remotes/origin/${target}`,
      ]);
      if (checkoutRes.code !== 0) {
        return { ok: false as const, error: formatGitError(["checkout"], checkoutRes) };
      }
      return { ok: true as const, branch: target };
    },
  );

  const clearServiceMergeMarkerIfDone = Effect.gen(function* () {
    const mergeHead = yield* runGit(ledgerDir, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]);
    if (mergeHead.code !== 0) {
      yield* fs.remove(serviceMergeMarkerPath, { force: true }).pipe(Effect.ignore);
    }
  });

  const resolveDivergentMerge = Effect.fn("ModelRoutingLedgerService.resolveDivergentMerge")(
    function* (remoteRef: string) {
      const localHead = yield* headCommitOf(ledgerDir);
      const remoteHead = yield* resolveCommitSha(ledgerDir, remoteRef);
      if (localHead === null || remoteHead === null) {
        return {
          ok: false as const,
          error: "Unable to resolve parent commits for divergent ledger merge.",
        };
      }

      const baseRes = yield* runGit(ledgerDir, ["merge-base", localHead, remoteHead]);
      const mergeBase = baseRes.code === 0 ? baseRes.stdout.trim() : null;

      yield* fs.makeDirectory(rootDir, { recursive: true }).pipe(Effect.ignore);
      yield* fs
        .writeFileString(serviceMergeMarkerPath, `${localHead}\n${remoteHead}\n`)
        .pipe(Effect.ignore);

      return yield* Effect.gen(function* () {
        const mergeRes = yield* runGit(ledgerDir, ["merge", "--no-commit", "--no-ff", remoteRef]);
        const unmergedRes = yield* runGit(ledgerDir, ["diff", "--name-only", "--diff-filter=U"]);
        const unmerged = unmergedRes.stdout
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0);

        if (mergeRes.code !== 0) {
          if (unmerged.length === 0 || unmerged.some((file) => !isRecordJsonPath(file))) {
            yield* runGit(ledgerDir, ["merge", "--abort"]);
            return {
              ok: false as const,
              error: `Unresolvable policy-file conflict on: ${unmerged.join(", ") || "unknown files"}`,
            };
          }
        }

        const [localRecords, remoteRecords, baseRecords] = yield* Effect.all([
          listRecordBlobs(ledgerDir, localHead),
          listRecordBlobs(ledgerDir, remoteHead),
          mergeBase !== null && mergeBase.length > 0
            ? listRecordBlobs(ledgerDir, mergeBase)
            : Effect.succeed<ReadonlyMap<string, string>>(new Map()),
        ]);

        const pathsToResolve = new Set<string>(unmerged);
        for (const [recPath, localBlob] of localRecords) {
          const remoteBlob = remoteRecords.get(recPath);
          if (remoteBlob === undefined || remoteBlob === localBlob) continue;
          const baseBlob = baseRecords.get(recPath);
          if (localBlob !== baseBlob && remoteBlob !== baseBlob) {
            pathsToResolve.add(recPath);
          }
        }

        const [localPolicy, remotePolicy, basePolicy] = yield* Effect.all([
          listPolicyEntries(ledgerDir, localHead),
          listPolicyEntries(ledgerDir, remoteHead),
          mergeBase !== null && mergeBase.length > 0
            ? listPolicyEntries(ledgerDir, mergeBase)
            : Effect.succeed<ReadonlyMap<string, string>>(new Map()),
        ]);
        const policyConflicts = [...new Set([...localPolicy.keys(), ...remotePolicy.keys()])]
          .filter((policyPath) => {
            const localEntry = localPolicy.get(policyPath);
            const remoteEntry = remotePolicy.get(policyPath);
            const baseEntry = basePolicy.get(policyPath);
            return (
              localEntry !== baseEntry && remoteEntry !== baseEntry && localEntry !== remoteEntry
            );
          })
          .toSorted(compareCodeUnits);
        if (policyConflicts.length > 0) {
          yield* runGit(ledgerDir, ["merge", "--abort"]);
          return {
            ok: false as const,
            error: `Unresolvable policy-file conflict on: ${policyConflicts.join(", ")}`,
          };
        }

        const sortedPaths = [...pathsToResolve].toSorted(compareCodeUnits);
        for (const recPath of sortedPaths) {
          const oursRes = yield* runGit(ledgerDir, ["show", `${localHead}:${recPath}`]);
          const theirsRes = yield* runGit(ledgerDir, ["show", `${remoteHead}:${recPath}`]);
          if (oursRes.code !== 0 || theirsRes.code !== 0) {
            yield* runGit(ledgerDir, ["merge", "--abort"]);
            return {
              ok: false as const,
              error: `Unresolvable record conflict missing side on: ${recPath}`,
            };
          }
          const oursParsed = decodeUnknownJson(oursRes.stdout);
          const theirsParsed = decodeUnknownJson(theirsRes.stdout);
          if (Option.isNone(oursParsed) || Option.isNone(theirsParsed)) {
            yield* runGit(ledgerDir, ["merge", "--abort"]);
            return {
              ok: false as const,
              error: `Invalid JSON in conflicted record: ${recPath}`,
            };
          }
          const oursValid = validateRecordAtPath(recPath, oursParsed.value);
          const theirsValid = validateRecordAtPath(recPath, theirsParsed.value);
          if (Option.isNone(oursValid) || Option.isNone(theirsValid)) {
            yield* runGit(ledgerDir, ["merge", "--abort"]);
            return {
              ok: false as const,
              error: `Invalid record schema in conflicted record: ${recPath}`,
            };
          }

          const winner = resolveRecordConflict(oursValid.value, theirsValid.value);
          const absPath = path.join(ledgerDir, ...recPath.split("/"));
          yield* fs.makeDirectory(path.dirname(absPath), { recursive: true }).pipe(Effect.ignore);
          const writeOk = yield* fs.writeFileString(absPath, `${canonicalJson(winner)}\n`).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (!writeOk) {
            yield* runGit(ledgerDir, ["merge", "--abort"]);
            return {
              ok: false as const,
              error: `Failed to write resolved record: ${recPath}`,
            };
          }
          const addRes = yield* runGit(ledgerDir, ["add", "--", recPath]);
          if (addRes.code !== 0) {
            yield* runGit(ledgerDir, ["merge", "--abort"]);
            return { ok: false as const, error: formatGitError(["add"], addRes) };
          }
        }

        const commitRes = yield* runGit(ledgerDir, [
          "commit",
          "-m",
          sortedPaths.length > 0
            ? "Merge divergent model routing ledger records"
            : "Merge model routing ledger updates",
        ]);
        if (commitRes.code !== 0) {
          yield* runGit(ledgerDir, ["merge", "--abort"]);
          return { ok: false as const, error: formatGitError(["commit"], commitRes) };
        }
        return { ok: true as const };
      }).pipe(Effect.ensuring(clearServiceMergeMarkerIfDone));
    },
  );

  const pushIfAhead = Effect.fn("ModelRoutingLedgerService.pushIfAhead")(function* (
    branch: string,
  ) {
    const ahead = yield* countUnpushed(branch);
    const head = yield* headCommitOf(ledgerDir);
    if (ahead <= 0) {
      yield* persistRetryQueue(0, head);
      return { ok: true as const, unpushedCount: 0 };
    }
    const pushRes = yield* runGit(ledgerDir, ["push", "-u", "origin", `HEAD:${branch}`]);
    if (pushRes.code !== 0) {
      yield* persistRetryQueue(ahead, head);
      return {
        ok: false as const,
        unpushedCount: ahead,
        error: formatGitError(["push"], pushRes),
      };
    }
    const remaining = yield* countUnpushed(branch);
    yield* persistRetryQueue(remaining, head);
    return { ok: true as const, unpushedCount: remaining };
  });

  const buildStatus = Effect.gen(function* (): Effect.fn.Return<ModelRoutingLedgerStatus> {
    const nowMs = yield* Clock.currentTimeMillis;
    const state = yield* Ref.get(stateRef);
    const freshSinceMs = state.lastPulledAtMs ?? state.configuredSinceMs;
    const policyStale =
      state.setupStatus === "configured" &&
      freshSinceMs !== null &&
      nowMs - freshSinceMs > state.maxOfflinePolicyAgeMs;
    return {
      setupStatus: state.setupStatus,
      policyAvailable: state.snapshot !== null,
      lastPulledAt:
        state.lastPulledAtMs === null
          ? null
          : DateTime.formatIso(DateTime.makeUnsafe(state.lastPulledAtMs)),
      unpushedCount: state.unpushedCount,
      lastSyncError: state.lastSyncError,
      policyStale,
      policyDigest: state.snapshot?.policyDigest ?? null,
      headCommit: state.snapshot?.headCommit ?? null,
      maxOfflinePolicyAgeMs: state.maxOfflinePolicyAgeMs,
      failClosedOnSnapshotDrift: state.failClosedOnSnapshotDrift,
    };
  });

  const recordConfiguredSince = Effect.gen(function* () {
    const current = yield* Ref.get(stateRef);
    if (current.configuredSinceMs !== null) return;
    const persisted = yield* readSyncState;
    const persistedSince = persisted?.configuredSinceMs ?? null;
    const sinceMs = persistedSince ?? (yield* Clock.currentTimeMillis);
    yield* Ref.update(stateRef, (prev) => ({ ...prev, configuredSinceMs: sinceMs }));
    if (persistedSince === null) {
      yield* writeSyncState({
        lastValidatedCommit: persisted?.lastValidatedCommit ?? null,
        lastPulledAtMs: persisted?.lastPulledAtMs ?? null,
        pendingBootstrapCommit: persisted?.pendingBootstrapCommit ?? null,
      });
    }
  });

  const syncOnce = Effect.gen(function* (): Effect.fn.Return<SyncResult> {
    const config = yield* readConfig;
    const fallbackOrigin =
      config.ledgerRemoteUrl === undefined ? yield* existingCloneOrigin : undefined;
    const remoteUrl = config.ledgerRemoteUrl ?? fallbackOrigin;

    if (config.configError !== null && remoteUrl === undefined) {
      yield* Ref.update(stateRef, (prev) => ({
        ...prev,
        setupStatus: "ledger_not_configured" as const,
        lastSyncError: config.configError,
        maxOfflinePolicyAgeMs: config.maxOfflinePolicyAgeMs,
        failClosedOnSnapshotDrift: config.failClosedOnSnapshotDrift,
      }));
      return { pulled: false, error: config.configError };
    }

    if (remoteUrl === undefined) {
      yield* Ref.update(stateRef, (prev) => ({
        ...prev,
        setupStatus: "ledger_not_configured" as const,
        snapshot: null,
        lastPulledAtMs: null,
        configuredSinceMs: null,
        unpushedCount: 0,
        lastSyncError: null,
        maxOfflinePolicyAgeMs: config.maxOfflinePolicyAgeMs,
        failClosedOnSnapshotDrift: config.failClosedOnSnapshotDrift,
      }));
      return { pulled: false, error: "Model routing ledger remote is not configured." };
    }

    yield* Ref.update(stateRef, (prev) => ({
      ...prev,
      setupStatus: "configured" as const,
      maxOfflinePolicyAgeMs: config.maxOfflinePolicyAgeMs,
      failClosedOnSnapshotDrift: config.failClosedOnSnapshotDrift,
    }));
    yield* recordConfiguredSince;

    const hasGitDir = yield* fs
      .exists(path.join(ledgerDir, ".git"))
      .pipe(Effect.orElseSucceed(() => false));

    if (!hasGitDir) {
      yield* fs.makeDirectory(rootDir, { recursive: true }).pipe(Effect.ignore);
      const nowMs = yield* Clock.currentTimeMillis;
      const tempCloneDir = path.join(rootDir, `.ledger-clone-${String(nowMs)}`);
      yield* fs.remove(tempCloneDir, { recursive: true, force: true }).pipe(Effect.ignore);

      const cloneRes = yield* runGit(undefined, [
        "-c",
        "core.autocrlf=false",
        "clone",
        "--",
        remoteUrl,
        tempCloneDir,
      ]);
      if (cloneRes.code !== 0) {
        const error = formatGitError(["clone"], cloneRes);
        yield* fs.remove(tempCloneDir, { recursive: true, force: true }).pipe(Effect.ignore);
        yield* Ref.update(stateRef, (prev) => ({
          ...prev,
          lastSyncError: error,
        }));
        return { pulled: false, error };
      }

      yield* runGit(tempCloneDir, ["config", "core.autocrlf", "false"]);
      const renameOk = yield* fs.rename(tempCloneDir, ledgerDir).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (!renameOk) {
        const error = `Failed to place cloned ledger at ${ledgerDir}`;
        yield* fs.remove(tempCloneDir, { recursive: true, force: true }).pipe(Effect.ignore);
        yield* Ref.update(stateRef, (prev) => ({
          ...prev,
          lastSyncError: error,
        }));
        return { pulled: false, error };
      }

      const initialHead = yield* headCommitOf(ledgerDir);
      if (initialHead === null) {
        const branch = yield* currentBranch;
        const boot = yield* initializeUnbornClone(branch);
        if (!boot.ok) {
          const ahead = yield* countUnpushed(branch);
          const head = yield* headCommitOf(ledgerDir);
          yield* persistRetryQueue(ahead, head);
          yield* Ref.update(stateRef, (prev) => ({
            ...prev,
            unpushedCount: ahead,
            lastSyncError: boot.error,
          }));
          return { pulled: false, error: boot.error };
        }
      }

      const loaded = yield* readCommittedSnapshot(ledgerDir);
      if (!loaded.ok) {
        yield* Ref.update(stateRef, (prev) => ({
          ...prev,
          lastSyncError: loaded.error,
        }));
        return { pulled: false, error: loaded.error };
      }

      const pulledAtMs = yield* Clock.currentTimeMillis;
      yield* writeSyncState({
        lastValidatedCommit: loaded.snapshot.headCommit,
        lastPulledAtMs: pulledAtMs,
        pendingBootstrapCommit: null,
      });
      yield* persistRetryQueue(0, loaded.snapshot.headCommit);
      yield* Ref.update(stateRef, (prev) => ({
        ...prev,
        snapshot: loaded.snapshot,
        lastPulledAtMs: pulledAtMs,
        unpushedCount: 0,
        lastSyncError: null,
      }));
      return { pulled: true, error: null };
    }

    if (config.ledgerRemoteUrl !== undefined) {
      const currentOrigin = yield* existingCloneOrigin;
      if (currentOrigin !== config.ledgerRemoteUrl) {
        yield* runGit(ledgerDir, ["remote", "set-url", "origin", config.ledgerRemoteUrl]);
      }
    }

    let branch = yield* currentBranch;
    const mergeHead = yield* runGit(ledgerDir, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]);
    if (mergeHead.code === 0) {
      const hasServiceMergeMarker = yield* fs
        .exists(serviceMergeMarkerPath)
        .pipe(Effect.orElseSucceed(() => false));
      if (hasServiceMergeMarker) {
        const abortRes = yield* runGit(ledgerDir, ["merge", "--abort"]);
        yield* clearServiceMergeMarkerIfDone;
        if (abortRes.code !== 0) {
          yield* restoreCachedSnapshotIfNeeded();
          const error = formatGitError(["merge"], abortRes);
          const ahead = yield* countUnpushed(branch);
          yield* Ref.update(stateRef, (prev) => ({
            ...prev,
            unpushedCount: ahead,
            lastSyncError: error,
          }));
          return { pulled: false, error };
        }
      } else {
        yield* restoreCachedSnapshotIfNeeded();
        const error =
          "A manual git merge is in progress in the ledger working tree; finish or abort it to resume syncing.";
        const ahead = yield* countUnpushed(branch);
        yield* Ref.update(stateRef, (prev) => ({
          ...prev,
          unpushedCount: ahead,
          lastSyncError: error,
        }));
        return { pulled: false, error };
      }
    } else {
      yield* fs.remove(serviceMergeMarkerPath, { force: true }).pipe(Effect.ignore);
    }

    const statusRes = yield* runGit(ledgerDir, ["status", "--porcelain"]);
    const isDirty = statusRes.code === 0 && statusRes.stdout.trim().length > 0;

    const fetchRes = yield* runGit(ledgerDir, ["fetch", "origin"]);
    if (fetchRes.code !== 0) {
      yield* restoreCachedSnapshotIfNeeded();
      const error = formatGitError(["fetch"], fetchRes);
      const ahead = yield* countUnpushed(branch);
      const head = yield* headCommitOf(ledgerDir);
      yield* persistRetryQueue(ahead, head);
      yield* Ref.update(stateRef, (prev) => ({
        ...prev,
        unpushedCount: ahead,
        lastSyncError: error,
      }));
      return { pulled: false, error };
    }

    const localHead = yield* headCommitOf(ledgerDir);
    let remoteRef = yield* remoteTrackingRef(branch);

    if (localHead === null) {
      const boot = yield* initializeUnbornClone(branch);
      if (!boot.ok) {
        const ahead = yield* countUnpushed(branch);
        const head = yield* headCommitOf(ledgerDir);
        yield* persistRetryQueue(ahead, head);
        yield* Ref.update(stateRef, (prev) => ({
          ...prev,
          unpushedCount: ahead,
          lastSyncError: boot.error,
        }));
        return { pulled: false, error: boot.error };
      }
      branch = boot.branch;
      remoteRef = yield* remoteTrackingRef(branch);
    } else if (localHead !== null && remoteRef !== null) {
      const remoteHead = yield* resolveCommitSha(ledgerDir, remoteRef);

      if (isDirty) {
        yield* restoreCachedSnapshotIfNeeded();
        const loaded = yield* readCommittedSnapshot(ledgerDir);
        const ahead = yield* countUnpushed(branch);
        const pulledAtMs = yield* Clock.currentTimeMillis;
        const error =
          "Uncommitted edits in the ledger working tree are ignored for routing; commit policy edits explicitly.";
        if (loaded.ok && localHead === remoteHead) {
          yield* writeSyncState({
            lastValidatedCommit: loaded.snapshot.headCommit,
            lastPulledAtMs: pulledAtMs,
            pendingBootstrapCommit: null,
          });
        }
        yield* Ref.update(stateRef, (prev) => ({
          ...prev,
          ...(loaded.ok ? { snapshot: loaded.snapshot } : {}),
          ...(localHead === remoteHead ? { lastPulledAtMs: pulledAtMs } : {}),
          unpushedCount: ahead,
          lastSyncError: error,
        }));
        return { pulled: false, error };
      }

      if (remoteHead !== null && localHead !== remoteHead) {
        const localIsAncestor = yield* runGit(ledgerDir, [
          "merge-base",
          "--is-ancestor",
          localHead,
          remoteHead,
        ]);
        if (localIsAncestor.code === 0) {
          const ffRes = yield* runGit(ledgerDir, ["merge", "--ff-only", remoteRef]);
          if (ffRes.code !== 0) {
            const error = formatGitError(["merge"], ffRes);
            yield* Ref.update(stateRef, (prev) => ({
              ...prev,
              lastSyncError: error,
            }));
            return { pulled: false, error };
          }
        } else {
          const remoteIsAncestor = yield* runGit(ledgerDir, [
            "merge-base",
            "--is-ancestor",
            remoteHead,
            localHead,
          ]);
          if (remoteIsAncestor.code !== 0) {
            const commonBase = yield* runGit(ledgerDir, ["merge-base", localHead, remoteHead]);
            let adoptedBootstrap = false;
            if (commonBase.code !== 0) {
              const persisted = yield* readSyncState;
              const isLosingBootstrap = yield* isUnpublishedServiceBootstrap(
                ledgerDir,
                localHead,
                persisted,
              );
              if (isLosingBootstrap) {
                const remoteSnap = yield* readCommittedSnapshot(ledgerDir, remoteHead);
                if (!remoteSnap.ok) {
                  const ahead = yield* countUnpushed(branch);
                  yield* Ref.update(stateRef, (prev) => ({
                    ...prev,
                    unpushedCount: ahead,
                    lastSyncError: remoteSnap.error,
                  }));
                  return { pulled: false, error: remoteSnap.error };
                }
                const resetRes = yield* runGit(ledgerDir, ["reset", "--hard", remoteRef]);
                if (resetRes.code !== 0) {
                  const error = formatGitError(["reset"], resetRes);
                  yield* Ref.update(stateRef, (prev) => ({
                    ...prev,
                    lastSyncError: error,
                  }));
                  return { pulled: false, error };
                }
                yield* runGit(ledgerDir, ["branch", "--set-upstream-to", remoteRef, branch]);
                adoptedBootstrap = true;
              }
            }

            if (!adoptedBootstrap) {
              const mergeOutcome = yield* resolveDivergentMerge(remoteRef);
              if (!mergeOutcome.ok) {
                const ahead = yield* countUnpushed(branch);
                const localLoaded = yield* readCommittedSnapshot(ledgerDir);
                yield* Ref.update(stateRef, (prev) => ({
                  ...prev,
                  ...(localLoaded.ok ? { snapshot: localLoaded.snapshot } : {}),
                  unpushedCount: ahead,
                  lastSyncError: mergeOutcome.error,
                }));
                return { pulled: false, error: mergeOutcome.error };
              }
            }
          }
        }
      }
    } else if (isDirty) {
      yield* restoreCachedSnapshotIfNeeded();
      const loaded = yield* readCommittedSnapshot(ledgerDir);
      const ahead = yield* countUnpushed(branch);
      const error =
        "Uncommitted edits in the ledger working tree are ignored for routing; commit policy edits explicitly.";
      yield* Ref.update(stateRef, (prev) => ({
        ...prev,
        ...(loaded.ok ? { snapshot: loaded.snapshot } : {}),
        unpushedCount: ahead,
        lastSyncError: error,
      }));
      return { pulled: false, error };
    }

    const loaded = yield* readCommittedSnapshot(ledgerDir);
    if (!loaded.ok) {
      yield* Ref.update(stateRef, (prev) => ({
        ...prev,
        lastSyncError: loaded.error,
      }));
      return { pulled: false, error: loaded.error };
    }

    const persistedBeforePush = yield* readSyncState;
    const isPendingBootstrap =
      remoteRef === null &&
      persistedBeforePush !== null &&
      persistedBeforePush.pendingBootstrapCommit === loaded.snapshot.headCommit;

    const pulledAtMs = yield* Clock.currentTimeMillis;
    const pushResult = yield* pushIfAhead(branch);
    if (!pushResult.ok) {
      if (isPendingBootstrap) {
        yield* Ref.update(stateRef, (prev) => ({
          ...prev,
          unpushedCount: pushResult.unpushedCount,
          lastSyncError: pushResult.error,
        }));
        return { pulled: false, error: pushResult.error };
      }
      yield* writeSyncState({
        lastValidatedCommit: loaded.snapshot.headCommit,
        lastPulledAtMs: pulledAtMs,
        pendingBootstrapCommit: null,
      });
      yield* Ref.update(stateRef, (prev) => ({
        ...prev,
        snapshot: loaded.snapshot,
        lastPulledAtMs: pulledAtMs,
        unpushedCount: pushResult.unpushedCount,
        lastSyncError: pushResult.error,
      }));
      return { pulled: true, error: null };
    }

    yield* writeSyncState({
      lastValidatedCommit: loaded.snapshot.headCommit,
      lastPulledAtMs: pulledAtMs,
      pendingBootstrapCommit: null,
    });
    yield* Ref.update(stateRef, (prev) => ({
      ...prev,
      snapshot: loaded.snapshot,
      lastPulledAtMs: pulledAtMs,
      unpushedCount: pushResult.unpushedCount,
      lastSyncError: null,
    }));
    return { pulled: true, error: null };
  });

  const syncUnlocked = Effect.gen(function* (): Effect.fn.Return<SyncResult> {
    const result = yield* syncOnce;
    if (!result.pulled && (yield* Ref.get(stateRef)).setupStatus === "configured") {
      yield* restoreCachedSnapshotIfNeeded();
    }
    return result;
  });

  const sync = mutex.withPermit(syncUnlocked.pipe(Effect.andThen(buildStatus)));

  const commitRecordUnlocked = Effect.fn("ModelRoutingLedgerService.commitRecordUnlocked")(
    function* (
      record: ModelRoutingRecord,
      commitPrefix: string,
    ): Effect.fn.Return<
      { readonly recordPath: string; readonly record: ModelRoutingRecord },
      ModelRoutingLedgerError
    > {
      const recPath = encodeRecordPath(record);
      const validated = validateRecordAtPath(recPath, record);
      if (Option.isNone(validated)) {
        return yield* new ModelRoutingLedgerError({
          code: "invalid_record",
          detail: `Record failed strict validation for ${recPath}`,
        });
      }

      const mergeHead = yield* runGit(ledgerDir, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]);
      if (mergeHead.code === 0) {
        return yield* new ModelRoutingLedgerError({
          code: "dirty_working_tree",
          detail: "Ledger working tree has a merge in progress; refusing to commit record.",
        });
      }

      const statusRes = yield* runGit(ledgerDir, ["status", "--porcelain"]);
      if (statusRes.code === 0 && statusRes.stdout.trim().length > 0) {
        return yield* new ModelRoutingLedgerError({
          code: "dirty_working_tree",
          detail: "Ledger working tree has uncommitted edits; refusing to commit record.",
        });
      }

      const baseHead = yield* headCommitOf(ledgerDir);
      let finalRecord = validated.value;
      if (baseHead !== null) {
        const existingShow = yield* runGit(ledgerDir, ["show", `${baseHead}:${recPath}`]);
        if (existingShow.code === 0) {
          const parsed = decodeUnknownJson(existingShow.stdout);
          if (Option.isSome(parsed)) {
            const existingValid = validateRecordAtPath(recPath, parsed.value);
            if (Option.isSome(existingValid)) {
              finalRecord = resolveRecordConflict(existingValid.value, finalRecord);
            }
          }
        }
      }

      const absPath = path.join(ledgerDir, ...recPath.split("/"));
      yield* fs.makeDirectory(path.dirname(absPath), { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new ModelRoutingLedgerError({
              code: "git_error",
              detail: `Failed to create records directory: ${String(cause)}`,
            }),
        ),
      );
      yield* fs.writeFileString(absPath, `${canonicalJson(finalRecord)}\n`).pipe(
        Effect.mapError(
          (cause) =>
            new ModelRoutingLedgerError({
              code: "git_error",
              detail: `Failed to write record ${recPath}: ${String(cause)}`,
            }),
        ),
      );

      const addRes = yield* runGit(ledgerDir, ["add", "--", recPath]);
      if (addRes.code !== 0) {
        return yield* new ModelRoutingLedgerError({
          code: "git_error",
          detail: formatGitError(["add"], addRes),
        });
      }

      const diffCached = yield* runGit(ledgerDir, ["diff", "--cached", "--quiet"]);
      if (diffCached.code !== 0) {
        const commitRes = yield* runGit(ledgerDir, ["commit", "-m", `${commitPrefix} ${recPath}`]);
        if (commitRes.code !== 0) {
          return yield* new ModelRoutingLedgerError({
            code: "git_error",
            detail: formatGitError(["commit"], commitRes),
          });
        }
      }

      const loaded = yield* readCommittedSnapshot(ledgerDir);
      if (!loaded.ok) {
        return yield* new ModelRoutingLedgerError({
          code: "git_error",
          detail: loaded.error,
        });
      }

      const branch = yield* currentBranch;
      const pushResult = yield* pushIfAhead(branch);
      const currentState = yield* Ref.get(stateRef);
      if (currentState.lastPulledAtMs !== null) {
        yield* writeSyncState({
          lastValidatedCommit: loaded.snapshot.headCommit,
          lastPulledAtMs: currentState.lastPulledAtMs,
          pendingBootstrapCommit: null,
        });
      }
      yield* Ref.update(stateRef, (prev) => ({
        ...prev,
        snapshot: loaded.snapshot,
        unpushedCount: pushResult.unpushedCount,
        lastSyncError: pushResult.ok ? null : pushResult.error,
      }));

      return { recordPath: recPath, record: finalRecord };
    },
  );

  const writeRecord = Effect.fn("ModelRoutingLedgerService.writeRecord")(function* (
    record: ModelRoutingRecord,
  ): Effect.fn.Return<ModelRoutingWriteRecordResult, ModelRoutingLedgerError> {
    if (record.status === "skipped") {
      return yield* new ModelRoutingLedgerError({
        code: "invalid_record",
        detail: "writeRecord accepts only 'passed' or 'failed' outcomes; use skipRecord for skips.",
      });
    }
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        yield* syncUnlocked;
        const state = yield* Ref.get(stateRef);
        if (state.setupStatus === "ledger_not_configured") {
          return yield* new ModelRoutingLedgerError({
            code: "ledger_not_configured",
            detail: "Model routing ledger remote is not configured.",
          });
        }
        if (state.snapshot === null) {
          return yield* new ModelRoutingLedgerError({
            code: "policy_unavailable",
            detail:
              "Model routing policy is unavailable until the first successful pull or bootstrap.",
          });
        }
        const written = yield* commitRecordUnlocked(omitRecordUsage(record), "Record eval result");
        return {
          status: "written" as const,
          recordPath: written.recordPath,
          record: written.record,
        };
      }),
    );
  });

  const skipRecord = Effect.fn("ModelRoutingLedgerService.skipRecord")(function* (
    record: ModelRoutingRecord,
  ): Effect.fn.Return<ModelRoutingSkipRecordResult, ModelRoutingLedgerError> {
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        if (record.status !== "skipped") {
          return yield* new ModelRoutingLedgerError({
            code: "invalid_record",
            detail: "skipRecord requires a record with status 'skipped'.",
          });
        }
        const recPath = encodeRecordPath(record);
        if (Option.isNone(validateRecordAtPath(recPath, record))) {
          return yield* new ModelRoutingLedgerError({
            code: "invalid_record",
            detail: `Skipped record failed strict validation for ${recPath}`,
          });
        }

        // Pre-skip fetch and pull first.
        const syncResult = yield* syncUnlocked;
        const state = yield* Ref.get(stateRef);
        if (state.setupStatus === "ledger_not_configured") {
          return yield* new ModelRoutingLedgerError({
            code: "ledger_not_configured",
            detail: "Model routing ledger remote is not configured.",
          });
        }
        if (!syncResult.pulled) {
          return yield* new ModelRoutingLedgerError({
            code: "git_error",
            detail:
              syncResult.error ??
              "Pre-skip pull from ledger origin did not succeed; refusing to write skip record.",
          });
        }
        if (state.snapshot === null) {
          return yield* new ModelRoutingLedgerError({
            code: "policy_unavailable",
            detail:
              "Model routing policy is unavailable until the first successful pull or bootstrap.",
          });
        }

        const evalDef = state.snapshot.evals.evals.find(
          (entry) => entry.evalId === record.evalId && entry.evalVersion === record.evalVersion,
        );
        if (evalDef === undefined) {
          return yield* new ModelRoutingLedgerError({
            code: "invalid_record",
            detail: `Cannot skip unknown eval ${record.evalId} v${String(record.evalVersion)} at committed revision ${state.snapshot.headCommit}.`,
          });
        }

        const expectedDigest = yield* computeEvalDigestAtRevision(
          ledgerDir,
          state.snapshot.headCommit,
          {
            command: evalDef.command,
            inputs: evalDef.inputs,
          },
        );
        if (!expectedDigest.ok) {
          return yield* new ModelRoutingLedgerError({
            code: "invalid_record",
            detail: expectedDigest.error,
          });
        }
        if (expectedDigest.digest !== record.evalDigest) {
          return yield* new ModelRoutingLedgerError({
            code: "invalid_record",
            detail: `Skip record evalDigest ${record.evalDigest} does not match committed eval digest ${expectedDigest.digest} at revision ${state.snapshot.headCommit}.`,
          });
        }

        const existing = state.snapshot.records[recPath];
        if (existing !== undefined && existing.status !== "skipped") {
          return {
            status: "aborted" as const,
            reason: "outcome_already_exists" as const,
            recordPath: recPath,
            existingStatus: existing.status,
          };
        }

        const written = yield* commitRecordUnlocked(record, "Skip eval");
        return {
          status: "written" as const,
          recordPath: written.recordPath,
          record: written.record,
        };
      }),
    );
  });

  const start = Effect.gen(function* () {
    const alreadyStarted = yield* Ref.getAndSet(startedRef, true);
    if (alreadyStarted) return;

    yield* sync.pipe(Effect.ignore);
    yield* Deferred.succeed(startupDeferred, undefined).pipe(Effect.ignore);

    const loopReady = yield* Deferred.make<void>();
    const periodicLoop = Effect.gen(function* () {
      yield* Deferred.succeed(loopReady, undefined).pipe(Effect.ignore);
      while (true) {
        yield* Effect.sleep(Duration.millis(MODEL_ROUTING_SYNC_INTERVAL_MS));
        const done = yield* Deferred.make<void>();
        yield* Ref.set(activePeriodicSyncRef, done);
        yield* sync.pipe(
          Effect.ignore,
          Effect.ensuring(
            Ref.set(activePeriodicSyncRef, null).pipe(
              Effect.andThen(Deferred.succeed(done, undefined).pipe(Effect.ignore)),
            ),
          ),
        );
      }
    });

    yield* Effect.forkIn(periodicLoop, serviceScope);
    yield* Deferred.await(loopReady);
    yield* Effect.yieldNow;
  });

  const awaitIdle = Effect.gen(function* () {
    yield* Effect.yieldNow;
    const pending = yield* Ref.get(activePeriodicSyncRef);
    if (pending !== null) {
      yield* Deferred.await(pending);
    }
    yield* mutex.withPermit(Effect.void);
  });

  const decodeRunLogEntry = Schema.decodeUnknownOption(
    Schema.fromJsonString(ModelRoutingRunLogEntry),
  );

  const commitLedgerFileUnlocked = Effect.fn("ModelRoutingLedgerService.commitLedgerFileUnlocked")(
    function* (
      relPath: string,
      content: string,
      commitMessage: string,
    ): Effect.fn.Return<void, ModelRoutingLedgerError> {
      const mergeHead = yield* runGit(ledgerDir, ["rev-parse", "--verify", "-q", "MERGE_HEAD"]);
      if (mergeHead.code === 0) {
        return yield* new ModelRoutingLedgerError({
          code: "dirty_working_tree",
          detail: "Ledger working tree has a merge in progress; refusing to commit.",
        });
      }
      const statusRes = yield* runGit(ledgerDir, ["status", "--porcelain"]);
      if (statusRes.code === 0 && statusRes.stdout.trim().length > 0) {
        return yield* new ModelRoutingLedgerError({
          code: "dirty_working_tree",
          detail: "Ledger working tree has uncommitted edits; refusing to commit.",
        });
      }

      const absPath = path.join(ledgerDir, ...relPath.split("/"));
      yield* fs.makeDirectory(path.dirname(absPath), { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new ModelRoutingLedgerError({
              code: "git_error",
              detail: `Failed to create directory for ${relPath}: ${String(cause)}`,
            }),
        ),
      );
      yield* fs.writeFileString(absPath, content).pipe(
        Effect.mapError(
          (cause) =>
            new ModelRoutingLedgerError({
              code: "git_error",
              detail: `Failed to write ${relPath}: ${String(cause)}`,
            }),
        ),
      );

      const addRes = yield* runGit(ledgerDir, ["add", "--", relPath]);
      if (addRes.code !== 0) {
        return yield* new ModelRoutingLedgerError({
          code: "git_error",
          detail: formatGitError(["add"], addRes),
        });
      }

      const diffCached = yield* runGit(ledgerDir, ["diff", "--cached", "--quiet"]);
      if (diffCached.code !== 0) {
        const commitRes = yield* runGit(ledgerDir, ["commit", "-m", commitMessage]);
        if (commitRes.code !== 0) {
          return yield* new ModelRoutingLedgerError({
            code: "git_error",
            detail: formatGitError(["commit"], commitRes),
          });
        }
      }

      const loaded = yield* readCommittedSnapshot(ledgerDir);
      if (!loaded.ok) {
        return yield* new ModelRoutingLedgerError({
          code: "git_error",
          detail: loaded.error,
        });
      }

      const branch = yield* currentBranch;
      const pushResult = yield* pushIfAhead(branch);
      const currentState = yield* Ref.get(stateRef);
      if (currentState.lastPulledAtMs !== null) {
        yield* writeSyncState({
          lastValidatedCommit: loaded.snapshot.headCommit,
          lastPulledAtMs: currentState.lastPulledAtMs,
          pendingBootstrapCommit: null,
        });
      }
      yield* Ref.update(stateRef, (prev) => ({
        ...prev,
        snapshot: loaded.snapshot,
        unpushedCount: pushResult.unpushedCount,
        lastSyncError: pushResult.ok ? null : pushResult.error,
      }));
    },
  );

  const requireConfiguredSnapshotUnlocked = Effect.gen(function* () {
    yield* syncUnlocked;
    const state = yield* Ref.get(stateRef);
    if (state.setupStatus === "ledger_not_configured") {
      return yield* new ModelRoutingLedgerError({
        code: "ledger_not_configured",
        detail: "Model routing ledger remote is not configured.",
      });
    }
    if (state.snapshot === null) {
      return yield* new ModelRoutingLedgerError({
        code: "policy_unavailable",
        detail: "Model routing policy is unavailable until the first successful pull or bootstrap.",
      });
    }
    return state.snapshot;
  });

  const listRunLogs = Effect.gen(function* (): Effect.fn.Return<
    ReadonlyArray<ModelRoutingRunLogEntry>
  > {
    const runsDir = path.join(ledgerDir, "runs");
    const exists = yield* fs.exists(runsDir).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return [];
    const names = yield* fs.readDirectory(runsDir).pipe(Effect.orElseSucceed(() => []));
    const entries: Array<ModelRoutingRunLogEntry> = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const raw = yield* fs.readFileString(path.join(runsDir, name)).pipe(Effect.option);
      if (Option.isNone(raw)) continue;
      const parsed = decodeRunLogEntry(raw.value);
      if (Option.isSome(parsed)) entries.push(parsed.value);
    }
    entries.sort((a, b) => compareCodeUnits(a.completedAt, b.completedAt));
    return entries;
  });

  const appendRunLog = Effect.fn("ModelRoutingLedgerService.appendRunLog")(function* (
    entry: ModelRoutingRunLogEntry,
  ): Effect.fn.Return<void, ModelRoutingLedgerError> {
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        yield* requireConfiguredSnapshotUnlocked;
        const safeId = entry.evalSessionId.replace(/[^A-Za-z0-9._-]+/g, "-");
        const relPath = `runs/${safeId}.json`;
        yield* commitLedgerFileUnlocked(
          relPath,
          `${canonicalJson(entry)}\n`,
          `Append eval run ${safeId}`,
        );
      }),
    );
  });

  const saveBenchmark = Effect.fn("ModelRoutingLedgerService.saveBenchmark")(function* (
    input: ModelRoutingSaveBenchmarkRequest,
  ): Effect.fn.Return<
    { readonly eval: ModelRoutingEvalDefinition; readonly versionBumped: boolean },
    ModelRoutingLedgerError
  > {
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        const snapshot = yield* requireConfiguredSnapshotUnlocked;
        const existingList = [...snapshot.evals.evals];
        const targetId =
          input.evalId ??
          input.name
            .trim()
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "");
        if (targetId.length === 0) {
          return yield* new ModelRoutingLedgerError({
            code: "invalid_record",
            detail: "Benchmark name must contain at least one letter or digit.",
          });
        }
        const existingIdx = existingList.findIndex((e) => e.evalId === targetId);
        const prevEval = existingIdx >= 0 ? existingList[existingIdx] : undefined;
        let nextDef: ModelRoutingEvalDefinition;
        let versionBumped = false;
        if (prevEval !== undefined) {
          const prev = prevEval;
          const sameCommand =
            prev.command.length === input.command.length &&
            prev.command.every((part, idx) => part === input.command[idx]);
          const sameInputs =
            prev.inputs.length === input.inputs.length &&
            prev.inputs.every((part, idx) => part === input.inputs[idx]);
          versionBumped =
            !sameCommand ||
            !sameInputs ||
            prev.passBar !== input.passBar ||
            prev.harnessAccess !== input.harnessAccess ||
            prev.requiresStructuredOutput !== input.requiresStructuredOutput;
          nextDef = {
            ...prev,
            evalVersion: versionBumped ? prev.evalVersion + 1 : prev.evalVersion,
            name: input.name.trim(),
            command: [...input.command],
            inputs: [...input.inputs],
            passBar: input.passBar,
            harnessAccess: input.harnessAccess,
            requiresStructuredOutput: input.requiresStructuredOutput,
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            ...(input.turnTimeoutMs !== undefined ? { turnTimeoutMs: input.turnTimeoutMs } : {}),
            ...(input.maxConcurrentRuns !== undefined
              ? { maxConcurrentRuns: input.maxConcurrentRuns }
              : {}),
            ...(input.maxConsecutiveTurnFailures !== undefined
              ? { maxConsecutiveTurnFailures: input.maxConsecutiveTurnFailures }
              : {}),
          };
          existingList[existingIdx] = nextDef;
        } else {
          nextDef = {
            evalId: targetId,
            evalVersion: 1,
            name: input.name.trim(),
            command: [...input.command],
            inputs: [...input.inputs],
            passBar: input.passBar,
            harnessAccess: input.harnessAccess,
            requiresStructuredOutput: input.requiresStructuredOutput,
            ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
            ...(input.turnTimeoutMs !== undefined ? { turnTimeoutMs: input.turnTimeoutMs } : {}),
            ...(input.maxConcurrentRuns !== undefined
              ? { maxConcurrentRuns: input.maxConcurrentRuns }
              : {}),
            ...(input.maxConsecutiveTurnFailures !== undefined
              ? { maxConsecutiveTurnFailures: input.maxConsecutiveTurnFailures }
              : {}),
          };
          existingList.push(nextDef);
        }
        const nextFile = { ...snapshot.evals, evals: existingList };
        const validated = validateEvalsFile(nextFile);
        if (Option.isNone(validated)) {
          return yield* new ModelRoutingLedgerError({
            code: "invalid_record",
            detail: `Benchmark ${nextDef.evalId} failed schema validation.`,
          });
        }
        yield* commitLedgerFileUnlocked(
          "evals.json",
          `${canonicalJson(validated.value)}\n`,
          `${existingIdx >= 0 ? "Update" : "Create"} benchmark ${nextDef.evalId} v${String(nextDef.evalVersion)}`,
        );
        return { eval: nextDef, versionBumped };
      }),
    );
  });

  const setBan = Effect.fn("ModelRoutingLedgerService.setBan")(function* (
    ban: ModelRoutingBan,
  ): Effect.fn.Return<void, ModelRoutingLedgerError> {
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        const snapshot = yield* requireConfiguredSnapshotUnlocked;
        const filtered = snapshot.overrides.bans.filter(
          (entry) =>
            !(
              entry.canonicalModel === ban.canonicalModel &&
              (entry.driverKind ?? null) === (ban.driverKind ?? null)
            ),
        );
        const nextFile = { bans: [...filtered, ban] };
        const validated = validateOverridesFile(nextFile);
        if (Option.isNone(validated)) {
          return yield* new ModelRoutingLedgerError({
            code: "invalid_record",
            detail: `Ban for ${ban.canonicalModel} failed schema validation.`,
          });
        }
        yield* commitLedgerFileUnlocked(
          "overrides.json",
          `${canonicalJson(validated.value)}\n`,
          `Ban ${ban.canonicalModel}${ban.driverKind ? ` (${ban.driverKind})` : ""}`,
        );
      }),
    );
  });

  const removeBan = Effect.fn("ModelRoutingLedgerService.removeBan")(function* (
    canonicalModel: string,
    driverKind?: string,
  ): Effect.fn.Return<void, ModelRoutingLedgerError> {
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        const snapshot = yield* requireConfiguredSnapshotUnlocked;
        const nextBans = snapshot.overrides.bans.filter(
          (entry) =>
            !(
              entry.canonicalModel === canonicalModel &&
              (entry.driverKind ?? null) === (driverKind ?? null)
            ),
        );
        const nextFile = { bans: nextBans };
        yield* commitLedgerFileUnlocked(
          "overrides.json",
          `${canonicalJson(nextFile)}\n`,
          `Unban ${canonicalModel}${driverKind ? ` (${driverKind})` : ""}`,
        );
      }),
    );
  });

  const mapCatalogAddition = Effect.fn("ModelRoutingLedgerService.mapCatalogAddition")(function* (
    entry: ModelRoutingCatalogEntry,
  ): Effect.fn.Return<void, ModelRoutingLedgerError> {
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        const snapshot = yield* requireConfiguredSnapshotUnlocked;
        const additions = [...snapshot.catalogAdditions.additions];
        const existingIdx = additions.findIndex(
          (item) =>
            item.driverKind === entry.driverKind && item.providerModelId === entry.providerModelId,
        );
        const prevAddition = existingIdx >= 0 ? additions[existingIdx] : undefined;
        if (prevAddition !== undefined) {
          const prev = prevAddition;
          const mergedRaw = Array.from(
            new Set([...(prev.rawModelIds ?? []), ...(entry.rawModelIds ?? [])]),
          );
          additions[existingIdx] = {
            ...prev,
            canonicalModel: entry.canonicalModel,
            family: entry.family,
            ...(mergedRaw.length > 0 ? { rawModelIds: mergedRaw } : {}),
          };
        } else {
          additions.push(entry);
        }
        const nextFile = { additions };
        const validated = validateCatalogAdditionsFile(nextFile);
        if (Option.isNone(validated)) {
          return yield* new ModelRoutingLedgerError({
            code: "invalid_record",
            detail: `Catalog addition for ${entry.providerModelId} failed schema validation.`,
          });
        }
        yield* commitLedgerFileUnlocked(
          "catalog-additions.json",
          `${canonicalJson(validated.value)}\n`,
          `Map ${entry.providerModelId} -> ${entry.canonicalModel}`,
        );
      }),
    );
  });

  const getConfig = Effect.gen(function* () {
    const cfg = yield* readConfig;
    const branch = yield* currentBranch.pipe(Effect.orElseSucceed(() => "main"));
    return {
      ledgerRemoteUrl: cfg.ledgerRemoteUrl ?? null,
      ledgerBranch: branch,
      maxOfflinePolicyAgeMs: cfg.maxOfflinePolicyAgeMs,
    };
  });

  const updateConfig = Effect.fn("ModelRoutingLedgerService.updateConfig")(function* (input: {
    readonly ledgerRemoteUrl: string;
    readonly ledgerBranch?: string;
  }): Effect.fn.Return<ModelRoutingLedgerStatus, ModelRoutingLedgerError> {
    return yield* mutex.withPermit(
      Effect.gen(function* () {
        const prev = yield* readConfig;
        const nextConfig = {
          ledgerRemoteUrl: input.ledgerRemoteUrl.trim(),
          maxOfflinePolicyAgeMs: prev.maxOfflinePolicyAgeMs,
          failClosedOnSnapshotDrift: prev.failClosedOnSnapshotDrift,
        };
        yield* fs.makeDirectory(rootDir, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new ModelRoutingLedgerError({
                code: "git_error",
                detail: `Failed to create model-routing config directory: ${String(cause)}`,
              }),
          ),
        );
        yield* fs.writeFileString(configPath, `${canonicalJson(nextConfig)}\n`).pipe(
          Effect.mapError(
            (cause) =>
              new ModelRoutingLedgerError({
                code: "git_error",
                detail: `Failed to write ${configPath}: ${String(cause)}`,
              }),
          ),
        );
        const hasClone = yield* fs
          .exists(path.join(ledgerDir, ".git"))
          .pipe(Effect.orElseSucceed(() => false));
        if (hasClone) {
          yield* runGit(ledgerDir, [
            "remote",
            "set-url",
            "origin",
            nextConfig.ledgerRemoteUrl,
          ]).pipe(Effect.ignore);
        }
        yield* syncUnlocked;
        return yield* buildStatus;
      }),
    );
  });

  return ModelRoutingLedgerService.of({
    rootDir,
    ledgerDir,
    configPath,
    start,
    awaitStartup: Deferred.await(startupDeferred),
    awaitIdle,
    sync,
    getStatus: buildStatus,
    getConfig,
    updateConfig,
    getActiveSnapshot: Ref.get(stateRef).pipe(Effect.map((state) => state.snapshot)),
    listRunLogs,
    appendRunLog,
    saveBenchmark,
    setBan,
    removeBan,
    mapCatalogAddition,
    writeRecord,
    skipRecord,
  });
});

export const layer: Layer.Layer<
  ModelRoutingLedgerService,
  never,
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | ServerConfig.ServerConfig
> = Layer.effect(ModelRoutingLedgerService, makeModelRoutingLedgerService);

/** Starts the ledger sync on server startup in the background without blocking HTTP readiness. */
export const layerStartup: Layer.Layer<never, never, ModelRoutingLedgerService> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const ledger = yield* ModelRoutingLedgerService;
      yield* Effect.forkScoped(ledger.start);
    }),
  );
