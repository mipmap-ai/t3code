import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import {
  DEFAULT_MAX_OFFLINE_POLICY_AGE_MS,
  MODEL_ROUTING_SCHEMA_VERSION,
  MODEL_ROUTING_SYNC_INTERVAL_MS,
  MODEL_ROUTING_UNKNOWN,
  type ModelRoutingCatalogEntry,
  type ModelRoutingRecord,
} from "@t3tools/contracts/modelRouting";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { BUNDLED_MODEL_MANIFEST } from "../provider/ModelManifest.ts";
import {
  BUILTIN_CANONICAL_CATALOG_ENTRIES,
  ModelRoutingLedgerService,
  canonicalJson,
  computeEvalDigest,
  computePolicyDigest,
  computePolicyDigestFromDir,
  createCanonicalCatalog,
  encodeRecordPath,
  encodeRecordPathSegment,
  formatQualificationKey,
  layerModelRoutingLedgerService,
  listHarnessProfiles,
  lookupHarnessProfile,
  normalizeOptions,
  resolveRecordConflict,
  validateCatalogAdditionsFile,
  validateEvalsFile,
  validateOverridesFile,
  validateRecordAtPath,
} from "./index.ts";

const webSha256Hex = Effect.fn("modelRoutingTest.webSha256Hex")(function* (
  data: string | Uint8Array,
) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = yield* Effect.promise(() => globalThis.crypto.subtle.digest("SHA-256", copy));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
});

const collectStreamText = (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
): Effect.Effect<string> =>
  Stream.runCollect(stream).pipe(
    Effect.map((chunks) => {
      const decoder = new TextDecoder();
      let out = "";
      for (const chunk of chunks) out += decoder.decode(chunk, { stream: true });
      return out + decoder.decode();
    }),
    Effect.catchCause(() => Effect.succeed("")),
  );

const GIT_AUTHOR = [
  "-c",
  "user.name=Test Peer",
  "-c",
  "user.email=peer@t3.local",
  "-c",
  "commit.gpgsign=false",
] as const;

const runGit = Effect.fn("modelRoutingTest.runGit")(function* (
  cwd: string | undefined,
  args: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make("git", [...GIT_AUTHOR, ...args], {
          ...(cwd !== undefined ? { cwd } : {}),
          env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" },
          extendEnv: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        }),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [collectStreamText(handle.stdout), collectStreamText(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return { code: Number(exitCode), stdout, stderr };
    }),
  );
});

const runGitOk = Effect.fn("modelRoutingTest.runGitOk")(function* (
  cwd: string | undefined,
  args: ReadonlyArray<string>,
) {
  const res = yield* runGit(cwd, args);
  expect({ code: res.code, stderr: res.code === 0 ? "" : res.stderr }).toEqual({
    code: 0,
    stderr: "",
  });
  return res.stdout.trim();
});

const makeOutcomeRecord = Effect.fn("modelRoutingTest.makeOutcomeRecord")(function* (overrides: {
  readonly status?: "passed" | "failed";
  readonly score?: number;
  readonly sampleCount?: number;
  readonly servedModelIds?: ReadonlyArray<string>;
  readonly evaluatedAt?: string;
  readonly evaluatedOnMachine?: string;
  readonly evalDigest?: string;
  readonly options?: Readonly<Record<string, string | boolean>>;
}): Effect.fn.Return<ModelRoutingRecord> {
  const options = overrides.options ?? { effort: "high", fastMode: false };
  const optionsHash = yield* webSha256Hex(canonicalJson(options));
  return {
    schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
    driverKind: "claudeAgent",
    harnessProfileVersion: "claudeAgent:v1",
    canonicalModel: "claude-opus-5-5",
    family: "anthropic",
    options,
    optionsHash,
    evalId: "coding_eval",
    evalVersion: 1,
    evalDigest: overrides.evalDigest ?? "a".repeat(64),
    status: overrides.status ?? "passed",
    score: overrides.score ?? 0.92,
    sampleCount: overrides.sampleCount ?? 4,
    servedModelIds: [...(overrides.servedModelIds ?? ["claude-opus-5-5-20261101"])],
    evaluatedAt: overrides.evaluatedAt ?? "2026-11-15T12:00:00.000Z",
    evaluatedOnMachine: overrides.evaluatedOnMachine ?? "machine-a",
  };
});

const makeSkippedRecord = Effect.fn("modelRoutingTest.makeSkippedRecord")(function* (overrides: {
  readonly evalId?: string;
  readonly evaluatedAt?: string;
  readonly evaluatedOnMachine?: string;
  readonly evalDigest?: string;
  readonly options?: Readonly<Record<string, string | boolean>>;
}): Effect.fn.Return<ModelRoutingRecord> {
  const options = overrides.options ?? { effort: "high", fastMode: false };
  const optionsHash = yield* webSha256Hex(canonicalJson(options));
  return {
    schemaVersion: MODEL_ROUTING_SCHEMA_VERSION,
    driverKind: "claudeAgent",
    harnessProfileVersion: "claudeAgent:v1",
    canonicalModel: "claude-opus-5-5",
    family: "anthropic",
    options,
    optionsHash,
    evalId: overrides.evalId ?? "coding_eval",
    evalVersion: 1,
    evalDigest: overrides.evalDigest ?? "a".repeat(64),
    status: "skipped",
    score: null,
    sampleCount: 0,
    servedModelIds: [],
    evaluatedAt: overrides.evaluatedAt ?? "2026-11-16T12:00:00.000Z",
    evaluatedOnMachine: overrides.evaluatedOnMachine ?? "machine-z",
  };
});

it.effect("resolves built-in and extended catalog, harness profiles, and normalized options", () =>
  Effect.gen(function* () {
    const builtin = createCanonicalCatalog();
    for (const driver of ["claudeAgent", "codex", "antigravity"] as const) {
      const slugs = new Set([
        ...(BUNDLED_MODEL_MANIFEST.providers?.[driver]?.models.map((m) => m.slug) ?? []),
        ...(BUNDLED_MODEL_MANIFEST.currentModels[driver] ?? []),
      ]);
      for (const slug of slugs) {
        const resolved = builtin.resolveProviderModel(driver, slug);
        expect(resolved.mapped).toBe(true);
        expect(resolved.family === "" || resolved.family === MODEL_ROUTING_UNKNOWN).toBe(false);
      }
    }
    expect(
      BUILTIN_CANONICAL_CATALOG_ENTRIES.every(
        (entry) =>
          entry.family !== "" &&
          entry.family !== MODEL_ROUTING_UNKNOWN &&
          new Set(entry.harnessCapabilities.access).size ===
            entry.harnessCapabilities.access.length,
      ),
    ).toBe(true);

    // Additions extend and win on exact (driverKind, providerModelId); no substring family inference.
    const additions: ReadonlyArray<ModelRoutingCatalogEntry> = [
      {
        driverKind: "claudeAgent",
        providerModelId: "claude-opus-5-5",
        canonicalModel: "claude-opus-5-5-override",
        family: "anthropic-custom",
        harnessCapabilities: { access: ["read_only"], structuredOutput: false },
        rawModelIds: ["fixture-opus-raw"],
        datedSuffixPrefix: "fixture-dated-",
      },
      {
        driverKind: "codex",
        providerModelId: "fixture-codex-1",
        canonicalModel: "fixture-codex",
        family: "openai-custom",
        harnessCapabilities: { access: ["worktree_write", "read_only"], structuredOutput: true },
        rawModelIds: ["fixture-codex-raw"],
      },
    ];
    const extended = createCanonicalCatalog(additions);
    expect(extended.resolveProviderModel("claudeAgent", "claude-opus-5-5")).toEqual({
      mapped: true,
      canonicalModel: "claude-opus-5-5-override",
      family: "anthropic-custom",
      harnessCapabilities: { access: ["read_only"], structuredOutput: false },
    });
    expect(extended.resolveProviderModel("codex", "fixture-codex-1")).toEqual({
      mapped: true,
      canonicalModel: "fixture-codex",
      family: "openai-custom",
      harnessCapabilities: { access: ["worktree_write", "read_only"], structuredOutput: true },
    });
    expect(extended.resolveProviderModel("claudeAgent", "fixture-codex-1")).toEqual({
      mapped: false,
      canonicalModel: "unknown",
      family: "unknown",
    });
    expect(extended.resolveServedModel("claude-unmapped-99")).toEqual({
      mapped: false,
      canonicalModel: "unknown",
      family: "unknown",
    });

    // Dated suffix rule: valid Gregorian dates including leap years vs invalid dates.
    expect(extended.resolveServedModel("fixture-dated-20240229")).toEqual({
      mapped: true,
      canonicalModel: "claude-opus-5-5-override",
      family: "anthropic-custom",
    });
    expect(extended.resolveServedModel("fixture-dated-20000229")).toEqual({
      mapped: true,
      canonicalModel: "claude-opus-5-5-override",
      family: "anthropic-custom",
    });
    for (const invalidRaw of [
      "fixture-dated-",
      "fixture-dated-20230229",
      "fixture-dated-19000229",
      "fixture-dated-20251301",
      "fixture-dated-20250431",
      "fixture-dated-2025011",
      "fixture-dated-202501011",
      "fixture-dated-20250101x",
    ]) {
      expect(extended.resolveServedModel(invalidRaw)).toEqual({
        mapped: false,
        canonicalModel: "unknown",
        family: "unknown",
      });
    }

    // A mapping saved before the model was built in still resolves its dated snapshots.
    const mappedEarly = createCanonicalCatalog([
      {
        driverKind: "claudeAgent",
        providerModelId: "claude-opus-5-5",
        canonicalModel: "claude-opus-5-5",
        family: "anthropic",
        harnessCapabilities: { access: ["read_only", "worktree_write"], structuredOutput: true },
        rawModelIds: ["claude-opus-5-5"],
      },
    ]);
    expect(mappedEarly.resolveServedModel("claude-opus-5-5-20261101").canonicalModel).toBe(
      "claude-opus-5-5",
    );

    // Harness profiles registry: exact lookup, evidenceComplete=true, subagent pinning contract.
    expect(listHarnessProfiles().map((p) => p.harnessProfileVersion)).toEqual([
      "claudeAgent:v1",
      "codex:v1",
      "antigravity:v1",
    ]);
    expect(listHarnessProfiles().map((p) => p.evidenceComplete)).toEqual([true, true, true]);
    expect(lookupHarnessProfile("claudeAgent:v1")?.subagentPinningContract.supported).toBe(true);
    expect(lookupHarnessProfile("codex:v1")?.subagentPinningContract.supported).toBe(false);
    expect(lookupHarnessProfile("antigravity:v1")?.subagentPinningContract.supported).toBe(false);
    expect(
      listHarnessProfiles().map((p) => [p.harnessProfileVersion, p.smallFastPinningContract]),
    ).toEqual([
      [
        "claudeAgent:v1",
        {
          supported: true,
          rule: "Pin ANTHROPIC_DEFAULT_HAIKU_MODEL / ANTHROPIC_SMALL_FAST_MODEL to the assigned route's provider model with the assigned effort/options; any other small-fast request must be an auxiliaryAllowlist helper within the assigned family.",
        },
      ],
      [
        "codex:v1",
        {
          supported: false,
          rule: "Codex driver exposes no small-fast model or options pinning mechanism.",
        },
      ],
      [
        "antigravity:v1",
        {
          supported: false,
          rule: "Antigravity ACP driver exposes no small-fast model or options pinning mechanism.",
        },
      ],
    ]);
    expect(lookupHarnessProfile("claudeAgent:v2")).toBe(undefined);
    expect(lookupHarnessProfile(" claudeAgent:v1")).toBe(undefined);

    // Options normalization & SHA-256 optionsHash verified against WebCrypto.
    // Explicit isDefault choice on select descriptors takes precedence over currentValue.
    const schema: ReadonlyArray<ProviderOptionDescriptor> = [
      {
        id: "fastMode",
        label: "Fast Mode",
        type: "boolean",
        currentValue: true,
      },
      {
        id: "effort",
        label: "Effort",
        type: "select",
        currentValue: "high",
        options: [
          { id: "low", label: "Low" },
          { id: "medium", label: "Medium", isDefault: true },
          { id: "high", label: "High" },
        ],
      },
    ];
    const normalized = normalizeOptions(schema, { effort: null, fastMode: false });
    const expectedJson = '{"effort":"medium","fastMode":false}';
    const expectedHash = yield* webSha256Hex(expectedJson);
    expect(normalized).toEqual({
      normalizedOptions: { effort: "medium", fastMode: false },
      canonicalJson: expectedJson,
      optionsHash: expectedHash,
    });
    expect(
      formatQualificationKey({
        driverKind: "claudeAgent",
        harnessProfileVersion: "claudeAgent:v1",
        canonicalModel: "claude-opus-5-5",
        optionsHash: expectedHash,
        evalId: "coding_eval",
        evalVersion: 1,
        evalDigest: "b".repeat(64),
      }),
    ).toBe(
      `{"canonicalModel":"claude-opus-5-5","driverKind":"claudeAgent","evalDigest":"${"b".repeat(64)}","evalId":"coding_eval","evalVersion":1,"harnessProfileVersion":"claudeAgent:v1","optionsHash":"${expectedHash}"}`,
    );
  }),
);

it.effect("computes evalDigest, injective record paths, strict validation, and policyDigest", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempBase = yield* fs.makeTempDirectoryScoped({ prefix: "mr-eval-digest-" });
    const ledgerDir = path.join(tempBase, "ledger");
    const outsideFile = path.join(tempBase, "secret.txt");
    yield* fs.makeDirectory(path.join(ledgerDir, "evals"), { recursive: true });
    yield* fs.writeFileString(path.join(ledgerDir, "evals", "run.mjs"), "console.log(1);\n");
    yield* fs.writeFileString(path.join(ledgerDir, "evals", "prompt.txt"), "hello\n");
    yield* fs.writeFileString(outsideFile, "outside\n");
    yield* fs.symlink(outsideFile, path.join(ledgerDir, "evals", "escape.txt"));

    const digestAB = yield* computeEvalDigest(ledgerDir, {
      command: ["node", "evals/run.mjs"],
      inputs: ["evals/run.mjs", "evals/prompt.txt"],
    });
    const digestBA = yield* computeEvalDigest(ledgerDir, {
      command: ["node", "evals/run.mjs"],
      inputs: ["evals/prompt.txt", "evals/run.mjs"],
    });
    const expectedPromptHash = yield* webSha256Hex("hello\n");
    const expectedRunHash = yield* webSha256Hex("console.log(1);\n");
    const expectedEvalDigest = yield* webSha256Hex(
      JSON.stringify({
        command: ["node", "evals/run.mjs"],
        inputs: [
          { path: "evals/prompt.txt", sha256: expectedPromptHash },
          { path: "evals/run.mjs", sha256: expectedRunHash },
        ],
      }),
    );
    expect(digestAB).toBe(expectedEvalDigest);
    expect(digestBA).toBe(expectedEvalDigest);

    // Changing a single CR byte or command argv changes evalDigest.
    yield* fs.writeFileString(path.join(ledgerDir, "evals", "prompt.txt"), "hello\r\n");
    const digestCrLf = yield* computeEvalDigest(ledgerDir, {
      command: ["node", "evals/run.mjs"],
      inputs: ["evals/run.mjs", "evals/prompt.txt"],
    });
    expect(digestCrLf === digestAB).toBe(false);
    const digestDifferentCmd = yield* computeEvalDigest(ledgerDir, {
      command: ["node", "evals/run.mjs", "--strict"],
      inputs: ["evals/run.mjs", "evals/prompt.txt"],
    });
    expect(digestDifferentCmd === digestCrLf).toBe(false);

    // Rejects escape paths, symlinks leaving checkout, and missing/directory inputs.
    for (const badInputs of [
      ["/etc/passwd"],
      ["../secret.txt"],
      ["evals/../evals/run.mjs"],
      ["evals/escape.txt"],
      ["evals/missing.txt"],
      ["evals"],
    ]) {
      const exit = yield* Effect.exit(
        computeEvalDigest(ledgerDir, { command: ["node"], inputs: badInputs }),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }

    // A ledger runner named in command must be a declared input.
    for (const runnerArg of ["evals/run.mjs", "./evals/run.mjs"]) {
      const uncovered = yield* Effect.flip(
        computeEvalDigest(ledgerDir, {
          command: ["node", runnerArg],
          inputs: ["evals/prompt.txt"],
        }),
      );
      expect(uncovered.detail).toBe(
        "Eval command names ledger path evals/run.mjs that is not declared in inputs.",
      );
    }

    // Record path encoding injectivity: underscore, percent, slash, colon, non-BMP Unicode.
    expect(encodeRecordPathSegment("a_b%c/d:e")).toBe("a%5fb%25c%2fd%3ae");
    expect(encodeRecordPathSegment("🚀")).toBe("%f0%9f%9a%80");
    const pathOne = encodeRecordPath({
      driverKind: "a_b",
      harnessProfileVersion: "c:v1",
      canonicalModel: "m",
      optionsHash: "0".repeat(64),
      evalId: "e__1",
      evalVersion: 2,
    });
    const pathTwo = encodeRecordPath({
      driverKind: "a",
      harnessProfileVersion: "b__c:v1",
      canonicalModel: "m",
      optionsHash: "0".repeat(64),
      evalId: "e%5f%5f1",
      evalVersion: 2,
    });
    expect(pathOne === pathTwo).toBe(false);
    expect(pathOne).toBe(`records/a%5fb__c%3av1__m__${"0".repeat(64)}__e%5f%5f1__v2.json`);

    // Strict record & config validation.
    const validOutcome = yield* makeOutcomeRecord({});
    const validOutcomePath = encodeRecordPath(validOutcome);
    expect(Option.isSome(validateRecordAtPath(validOutcomePath, validOutcome))).toBe(true);
    expect(Option.isNone(validateRecordAtPath(`${validOutcomePath}.bad`, validOutcome))).toBe(true);
    const usage = { meanInputTokens: 1200, meanOutputTokens: 80, meanCachedInputTokens: 0 };
    expect(
      Option.isSome(validateRecordAtPath(validOutcomePath, { ...validOutcome, ...usage })),
    ).toBe(true);
    expect(
      Option.isNone(validateRecordAtPath(validOutcomePath, { ...validOutcome, unknownField: 1 })),
    ).toBe(true);
    expect(
      Option.isNone(
        validateRecordAtPath(validOutcomePath, {
          ...validOutcome,
          evaluatedAt: "2026-02-30T12:00:00.000Z",
        }),
      ),
    ).toBe(true);
    expect(
      Option.isNone(
        validateRecordAtPath(validOutcomePath, {
          ...validOutcome,
          servedModelIds: ["b", "a"],
        }),
      ),
    ).toBe(true);
    const validSkip = yield* makeSkippedRecord({});
    const validSkipPath = encodeRecordPath(validSkip);
    expect(Option.isSome(validateRecordAtPath(validSkipPath, validSkip))).toBe(true);
    expect(Option.isNone(validateRecordAtPath(validSkipPath, { ...validSkip, score: 0 }))).toBe(
      true,
    );
    expect(
      Option.isSome(
        validateEvalsFile({
          defaultOptionTargets: [{ effort: "high" }],
          evals: [
            {
              evalId: "e1",
              evalVersion: 1,
              name: "Eval 1",
              command: ["node", "evals/run.mjs"],
              inputs: ["evals/run.mjs"],
              passBar: 0.8,
              harnessAccess: "read_only",
              requiresStructuredOutput: false,
            },
          ],
        }),
      ),
    ).toBe(true);
    expect(Option.isNone(validateEvalsFile({ defaultOptionTargets: [], evals: "bad" }))).toBe(true);
    expect(
      Option.isNone(
        validateOverridesFile({
          bans: [{ canonicalModel: "m", reason: "broken", since: "not-a-date" }],
        }),
      ),
    ).toBe(true);

    // policyDigest canonical invariance and sensitivity.
    const digest1 = computePolicyDigest({
      evals: { defaultOptionTargets: [], evals: [] },
      catalogAdditions: { additions: [] },
      overrides: { bans: [] },
      records: { [validOutcomePath]: validOutcome },
    });
    const digest2 = computePolicyDigest({
      evals: { evals: [], defaultOptionTargets: [] },
      catalogAdditions: { additions: [] },
      overrides: { bans: [] },
      records: { [validOutcomePath]: { ...validOutcome } },
    });
    const digest3 = computePolicyDigest({
      evals: { defaultOptionTargets: [], evals: [] },
      catalogAdditions: { additions: [] },
      overrides: {
        bans: [
          { canonicalModel: "claude-opus-5-5", reason: "ban", since: "2026-11-01T00:00:00.000Z" },
        ],
      },
      records: { [validOutcomePath]: validOutcome },
    });
    expect(digest1).toBe(digest2);
    expect(digest1 === digest3).toBe(false);
    expect(/^[0-9a-f]{64}$/.test(digest1)).toBe(true);
    expect(Option.isSome(validateCatalogAdditionsFile({ additions: [] }))).toBe(true);

    // computePolicyDigestFromDir ignores non-policy files and matches computePolicyDigest.
    const policyDir = path.join(tempBase, "policy-dir");
    yield* fs.makeDirectory(path.join(policyDir, "records"), { recursive: true });
    yield* fs.writeFileString(
      path.join(policyDir, "evals.json"),
      JSON.stringify({ defaultOptionTargets: [], evals: [] }),
    );
    yield* fs.writeFileString(
      path.join(policyDir, "catalog-additions.json"),
      JSON.stringify({ additions: [] }),
    );
    yield* fs.writeFileString(path.join(policyDir, "overrides.json"), JSON.stringify({ bans: [] }));
    yield* fs.writeFileString(
      path.join(policyDir, ...validOutcomePath.split("/")),
      JSON.stringify(validOutcome),
    );
    yield* fs.writeFileString(path.join(policyDir, "README.md"), "ignored\n");
    expect(yield* computePolicyDigestFromDir(policyDir)).toBe(digest1);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "resolves record conflicts with total, commutative order across Skip-vs-Pass and tie-breaks",
  () =>
    Effect.gen(function* () {
      const passEarly = yield* makeOutcomeRecord({
        status: "passed",
        score: 0.85,
        evaluatedAt: "2026-11-01T00:00:00.000Z",
        evaluatedOnMachine: "machine-a",
      });
      const skipLate = yield* makeSkippedRecord({
        evaluatedAt: "2026-11-30T23:59:59.000Z",
        evaluatedOnMachine: "machine-z",
      });
      // Outcome beats skipped in both orders regardless of timestamp.
      expect(resolveRecordConflict(passEarly, skipLate)).toEqual(passEarly);
      expect(resolveRecordConflict(skipLate, passEarly)).toEqual(passEarly);

      // Newer evaluatedAt wins; ties go to evaluatedOnMachine, then score, then canonical JSON bytes.
      const newerTime = yield* makeOutcomeRecord({
        evaluatedAt: "2026-11-02T00:00:00.000Z",
        evaluatedOnMachine: "machine-a",
        score: 0.5,
      });
      expect(resolveRecordConflict(passEarly, newerTime)).toEqual(newerTime);
      expect(resolveRecordConflict(newerTime, passEarly)).toEqual(newerTime);

      const higherMachine = yield* makeOutcomeRecord({
        evaluatedAt: "2026-11-02T00:00:00.000Z",
        evaluatedOnMachine: "machine-b",
        score: 0.1,
      });
      expect(resolveRecordConflict(newerTime, higherMachine)).toEqual(higherMachine);
      expect(resolveRecordConflict(higherMachine, newerTime)).toEqual(higherMachine);

      const higherScore = yield* makeOutcomeRecord({
        evaluatedAt: "2026-11-02T00:00:00.000Z",
        evaluatedOnMachine: "machine-b",
        score: 0.9,
      });
      expect(resolveRecordConflict(higherMachine, higherScore)).toEqual(higherScore);
      expect(resolveRecordConflict(higherScore, higherMachine)).toEqual(higherScore);

      const greaterCanonicalBytes = yield* makeOutcomeRecord({
        status: "passed",
        evaluatedAt: "2026-11-02T00:00:00.000Z",
        evaluatedOnMachine: "machine-b",
        score: 0.9,
        sampleCount: 9,
      });
      expect(resolveRecordConflict(higherScore, greaterCanonicalBytes)).toEqual(
        greaterCanonicalBytes,
      );
      expect(resolveRecordConflict(greaterCanonicalBytes, higherScore)).toEqual(
        greaterCanonicalBytes,
      );

      // Property test: 150 pseudo-random triples verifying commutativity, idempotency, and transitivity.
      let seed = 0x51a7c3d9;
      const nextInt = (max: number): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % max;
      };
      const pool: Array<ModelRoutingRecord> = [];
      const statuses = ["passed", "failed", "skipped"] as const;
      const timestamps = [
        "2026-11-01T00:00:00.000Z",
        "2026-11-02T00:00:00.000Z",
        "2026-11-03T00:00:00.000Z",
      ] as const;
      const machines = ["host-a", "host-b", "host-c"] as const;
      for (let i = 0; i < 40; i += 1) {
        const status = statuses[nextInt(statuses.length)] ?? "passed";
        const evaluatedAt = timestamps[nextInt(timestamps.length)] ?? "2026-11-01T00:00:00.000Z";
        const evaluatedOnMachine = machines[nextInt(machines.length)] ?? "host-a";
        if (status === "skipped") {
          pool.push(yield* makeSkippedRecord({ evaluatedAt, evaluatedOnMachine }));
        } else {
          const score = Number((nextInt(101) / 100).toFixed(2));
          const sampleCount = 1 + nextInt(5);
          pool.push(
            yield* makeOutcomeRecord({
              status,
              score,
              sampleCount,
              evaluatedAt,
              evaluatedOnMachine,
            }),
          );
        }
      }

      for (let trial = 0; trial < 150; trial += 1) {
        const a = pool[nextInt(pool.length)];
        const b = pool[nextInt(pool.length)];
        const c = pool[nextInt(pool.length)];
        if (!a || !b || !c) continue;
        expect(resolveRecordConflict(a, a)).toEqual(a);
        const ab = resolveRecordConflict(a, b);
        const ba = resolveRecordConflict(b, a);
        expect(ab).toEqual(ba);
        const bc = resolveRecordConflict(b, c);
        const ac = resolveRecordConflict(a, c);
        if (ab === a && bc === b) {
          expect(ac).toEqual(a);
        }
      }
    }),
);

it.effect(
  "syncs ledger against local bare git fixtures across bootstrap, conflicts, offline retry, staleness, pre-skip abort, and not-configured",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* TestClock.setTime(1_794_000_000_000);
      const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "mr-ledger-sync-" });

      const startLedger = (homeDir: string) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const layer = layerModelRoutingLedgerService.pipe(
            Layer.provide(ServerConfig.layerTest(sandbox, homeDir)),
          );
          const ctx = yield* Layer.buildWithScope(layer, scope);
          const service = Context.get(ctx, ModelRoutingLedgerService);
          yield* service.start;
          return { service, close: Scope.close(scope, Exit.void) };
        });

      // 1. Not configured: inactive, never creates ledger directory, no sync error.
      const unconfiguredHome = path.join(sandbox, "home-unconfigured");
      const unconf = yield* startLedger(unconfiguredHome);
      const unconfStatus = yield* unconf.service.sync;
      expect({
        setupStatus: unconfStatus.setupStatus,
        policyAvailable: unconfStatus.policyAvailable,
        lastSyncError: unconfStatus.lastSyncError,
        lastPulledAt: unconfStatus.lastPulledAt,
        ledgerExists: yield* fs.exists(unconf.service.ledgerDir),
      }).toEqual({
        setupStatus: "ledger_not_configured",
        policyAvailable: false,
        lastSyncError: null,
        lastPulledAt: null,
        ledgerExists: false,
      });
      yield* unconf.close;

      // 2. Bootstrap empty bare remote + core.autocrlf=false.
      const emptyOrigin = path.join(sandbox, "origin-empty.git");
      yield* fs.makeDirectory(emptyOrigin, { recursive: true });
      yield* runGitOk(emptyOrigin, ["init", "--bare", "-b", "main"]);

      const homeBoot = path.join(sandbox, "home-boot");
      const bootRoot = path.join(homeBoot, "userdata", "patches", "model-routing");
      yield* fs.makeDirectory(bootRoot, { recursive: true });
      yield* fs.writeFileString(
        path.join(bootRoot, "config.json"),
        JSON.stringify({ ledgerRemoteUrl: emptyOrigin, maxOfflinePolicyAgeMs: 1_000 }),
      );

      const booted = yield* startLedger(homeBoot);
      const bootStatus = yield* booted.service.getStatus;
      const originHead = yield* runGitOk(emptyOrigin, ["rev-parse", "refs/heads/main"]);
      const cloneHead = yield* runGitOk(booted.service.ledgerDir, ["rev-parse", "HEAD"]);
      const autocrlf = yield* runGitOk(booted.service.ledgerDir, ["config", "core.autocrlf"]);
      expect({
        setupStatus: bootStatus.setupStatus,
        policyAvailable: bootStatus.policyAvailable,
        unpushedCount: bootStatus.unpushedCount,
        lastSyncError: bootStatus.lastSyncError,
        headMatches: cloneHead === originHead,
        autocrlf,
        maxOfflinePolicyAgeMs: bootStatus.maxOfflinePolicyAgeMs,
      }).toEqual({
        setupStatus: "configured",
        policyAvailable: true,
        unpushedCount: 0,
        lastSyncError: null,
        headMatches: true,
        autocrlf: "false",
        maxOfflinePolicyAgeMs: 1_000,
      });

      // 3. Skip on empty ledger rejects nonexistent eval; seed real eval and verify stale digest rejection.
      const unseededSkip = yield* makeSkippedRecord({
        evaluatedAt: "2026-11-30T00:00:00.000Z",
        evaluatedOnMachine: "machine-z",
      });
      const unseededExit = yield* Effect.exit(booted.service.skipRecord(unseededSkip));
      expect(Exit.isFailure(unseededExit)).toBe(true);

      const peerDir = path.join(sandbox, "peer");
      yield* runGitOk(undefined, ["clone", emptyOrigin, peerDir]);
      yield* fs.makeDirectory(path.join(peerDir, "evals"), { recursive: true });
      yield* fs.writeFileString(path.join(peerDir, "evals", "run.mjs"), "console.log('ok');\n");
      yield* fs.writeFileString(path.join(peerDir, "evals", "data.json"), "{}\n");
      yield* fs.symlink("evals", path.join(peerDir, "runner"));
      yield* fs.writeFileString(
        path.join(peerDir, "evals.json"),
        `${canonicalJson({
          defaultOptionTargets: [],
          evals: [
            {
              evalId: "coding_eval",
              evalVersion: 1,
              name: "Coding Eval",
              command: ["node", "evals/run.mjs"],
              inputs: ["evals/run.mjs"],
              passBar: 0.8,
              harnessAccess: "read_only",
              requiresStructuredOutput: false,
            },
            {
              evalId: "linked_eval",
              evalVersion: 1,
              name: "Linked Eval",
              command: ["node", "runner/run.mjs"],
              inputs: ["runner/run.mjs"],
              passBar: 0.8,
              harnessAccess: "read_only",
              requiresStructuredOutput: false,
            },
            {
              evalId: "uncovered_eval",
              evalVersion: 1,
              name: "Uncovered Eval",
              command: ["node", "evals/run.mjs"],
              inputs: ["evals/data.json"],
              passBar: 0.8,
              harnessAccess: "read_only",
              requiresStructuredOutput: false,
            },
          ],
        })}\n`,
      );
      yield* runGitOk(peerDir, [
        "add",
        "--",
        "evals/run.mjs",
        "evals/data.json",
        "runner",
        "evals.json",
      ]);
      yield* runGitOk(peerDir, [...GIT_AUTHOR, "commit", "-m", "Seed coding_eval"]);
      yield* runGitOk(peerDir, ["push", "origin", "HEAD:main"]);

      const realEvalDigest = yield* computeEvalDigest(peerDir, {
        command: ["node", "evals/run.mjs"],
        inputs: ["evals/run.mjs"],
      });
      const staleSkipExit = yield* Effect.exit(booted.service.skipRecord(unseededSkip));
      expect(Exit.isFailure(staleSkipExit)).toBe(true);

      // Inputs under a committed in-ledger directory symlink hash identically in the working tree and the commit.
      const linkedDigest = yield* computeEvalDigest(peerDir, {
        command: ["node", "runner/run.mjs"],
        inputs: ["runner/run.mjs"],
      });
      const linkedSkip = yield* makeSkippedRecord({
        evalId: "linked_eval",
        evalDigest: linkedDigest,
        evaluatedAt: "2026-11-30T00:00:00.000Z",
        evaluatedOnMachine: "machine-z",
      });
      expect((yield* booted.service.skipRecord(linkedSkip)).status).toBe("written");
      yield* runGitOk(peerDir, ["pull", "--ff-only", "origin", "main"]);

      // A committed eval whose runner is missing from inputs never yields a digest.
      const uncoveredSkipError = yield* Effect.flip(
        booted.service.skipRecord(
          yield* makeSkippedRecord({
            evalId: "uncovered_eval",
            evaluatedAt: "2026-11-30T00:00:00.000Z",
            evaluatedOnMachine: "machine-z",
          }),
        ),
      );
      expect({ code: uncoveredSkipError.code, detail: uncoveredSkipError.detail }).toEqual({
        code: "invalid_record",
        detail: "Eval command names ledger path evals/run.mjs that is not declared in inputs.",
      });

      // Divergent Skip-vs-Pass history merge (Pass beats Skip regardless of timestamp).
      const preReceiveHook = path.join(emptyOrigin, "hooks", "pre-receive");
      yield* fs.writeFileString(preReceiveHook, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(preReceiveHook, 0o755);

      const localSkip = yield* makeSkippedRecord({
        evalDigest: realEvalDigest,
        evaluatedAt: "2026-11-30T00:00:00.000Z",
        evaluatedOnMachine: "machine-z",
      });
      const skipRes = yield* booted.service.skipRecord(localSkip);
      expect(skipRes.status).toBe("written");
      expect((yield* booted.service.getStatus).unpushedCount).toBe(1);

      yield* fs.remove(preReceiveHook, { force: true });

      const remotePass = yield* makeOutcomeRecord({
        evalDigest: realEvalDigest,
        status: "passed",
        score: 0.91,
        evaluatedAt: "2026-11-10T00:00:00.000Z",
        evaluatedOnMachine: "machine-a",
      });
      const recPath = encodeRecordPath(remotePass);
      yield* fs.makeDirectory(path.join(peerDir, "records"), { recursive: true });
      yield* fs.writeFileString(
        path.join(peerDir, ...recPath.split("/")),
        `${canonicalJson(remotePass)}\n`,
      );
      yield* runGitOk(peerDir, ["add", "--", recPath]);
      yield* runGitOk(peerDir, [...GIT_AUTHOR, "commit", "-m", "Peer pass record"]);
      yield* runGitOk(peerDir, ["push", "origin", "HEAD:main"]);

      const mergedStatus = yield* booted.service.sync;
      const mergedSnap = yield* booted.service.getActiveSnapshot;
      expect({
        unpushedCount: mergedStatus.unpushedCount,
        lastSyncError: mergedStatus.lastSyncError,
        winnerStatus: mergedSnap?.records[recPath]?.status,
        headMatches:
          (yield* runGitOk(booted.service.ledgerDir, ["rev-parse", "HEAD"])) ===
          (yield* runGitOk(emptyOrigin, ["rev-parse", "refs/heads/main"])),
      }).toEqual({
        unpushedCount: 0,
        lastSyncError: null,
        winnerStatus: "passed",
        headMatches: true,
      });

      // 3b. Clean-mergeable non-overlapping line edits in same record path pick newer whole record.
      const baseMultiRec = yield* makeOutcomeRecord({
        evalDigest: "1".repeat(64),
        score: 0.8,
        evaluatedAt: "2026-11-01T00:00:00.000Z",
        evaluatedOnMachine: "machine-a",
        options: { effort: "low", fastMode: false },
      });
      const multiRecPath = encodeRecordPath(baseMultiRec);
      yield* runGitOk(peerDir, ["pull", "--ff-only", "origin", "main"]);
      yield* fs.writeFileString(
        path.join(peerDir, ...multiRecPath.split("/")),
        `${JSON.stringify(baseMultiRec, null, 2)}\n`,
      );
      yield* runGitOk(peerDir, ["add", "--", multiRecPath]);
      yield* runGitOk(peerDir, [...GIT_AUTHOR, "commit", "-m", "Seed multiline record"]);
      yield* runGitOk(peerDir, ["push", "origin", "HEAD:main"]);
      yield* booted.service.sync;

      // Local edits evalDigest only (older evaluatedAt); peer edits evaluatedAt + score only (newer).
      const localOlderRec = { ...baseMultiRec, evalDigest: "2".repeat(64) };
      const remoteNewerRec = {
        ...baseMultiRec,
        score: 0.97,
        evaluatedAt: "2026-11-20T00:00:00.000Z",
      };
      yield* fs.writeFileString(
        path.join(booted.service.ledgerDir, ...multiRecPath.split("/")),
        `${JSON.stringify(localOlderRec, null, 2)}\n`,
      );
      yield* runGitOk(booted.service.ledgerDir, ["add", "--", multiRecPath]);
      yield* runGitOk(booted.service.ledgerDir, [
        ...GIT_AUTHOR,
        "commit",
        "-m",
        "Local older digest edit",
      ]);

      yield* fs.writeFileString(
        path.join(peerDir, ...multiRecPath.split("/")),
        `${JSON.stringify(remoteNewerRec, null, 2)}\n`,
      );
      yield* runGitOk(peerDir, ["add", "--", multiRecPath]);
      yield* runGitOk(peerDir, [...GIT_AUTHOR, "commit", "-m", "Peer newer score edit"]);
      yield* runGitOk(peerDir, ["push", "origin", "HEAD:main"]);

      const cleanMergeStatus = yield* booted.service.sync;
      const cleanMergeSnap = yield* booted.service.getActiveSnapshot;
      expect({
        unpushedCount: cleanMergeStatus.unpushedCount,
        lastSyncError: cleanMergeStatus.lastSyncError,
        resolvedRecord: cleanMergeSnap?.records[multiRecPath],
      }).toEqual({
        unpushedCount: 0,
        lastSyncError: null,
        resolvedRecord: remoteNewerRec,
      });

      // 4. Pre-skip abort when outcome already exists at recordPath.
      const abortRes = yield* booted.service.skipRecord(localSkip);
      expect(abortRes).toEqual({
        status: "aborted",
        reason: "outcome_already_exists",
        recordPath: recPath,
        existingStatus: "passed",
      });

      // Eval turns report usage; the shared file must stay readable by builds that reject it.
      const readLedgerFile = (recordPath: string) =>
        fs.readFileString(path.join(booted.service.ledgerDir, ...recordPath.split("/")));
      const measuredPass = yield* makeOutcomeRecord({
        evalDigest: realEvalDigest,
        options: { effort: "max", fastMode: false },
      });
      const measuredWritten = yield* booted.service.writeRecord({
        ...measuredPass,
        meanInputTokens: 1200,
        meanOutputTokens: 80,
        meanCachedInputTokens: 0,
        meanCostUsd: 0.01,
      });
      expect(yield* readLedgerFile(measuredWritten.recordPath)).toBe(
        `${canonicalJson(measuredPass)}\n`,
      );
      expect((yield* booted.service.getStatus).unpushedCount).toBe(0);

      for (const [driverKind, canonicalModel, family, evalId, options] of [
        [
          "antigravity",
          "gemini-4-neon",
          "google",
          "disk-cleanup-judgment",
          { thought_level: "medium" },
        ],
        ["codex", "gpt-6.3-astra", "openai", "post-layout", { reasoningEffort: "high" }],
      ] as const) {
        const outcome = {
          ...(yield* makeOutcomeRecord({
            options,
            evalDigest: realEvalDigest,
            servedModelIds: [canonicalModel],
          })),
          driverKind,
          harnessProfileVersion: `${driverKind}:v1`,
          canonicalModel,
          family,
          evalId,
        };
        const written = yield* booted.service.writeRecord({
          ...outcome,
          meanInputTokens: 1200,
          meanOutputTokens: 80,
          meanCachedInputTokens: 0,
        });
        expect(yield* readLedgerFile(written.recordPath)).toBe(`${canonicalJson(outcome)}\n`);
        expect((yield* booted.service.getActiveSnapshot)?.records[written.recordPath]).toEqual(
          outcome,
        );
      }

      // 5. Offline write, offline skip rejection, offline restart restores snapshot/lastPulledAt/staleness, and retry on reconnect.
      const parkedOrigin = path.join(sandbox, "origin-offline.git");
      yield* fs.rename(emptyOrigin, parkedOrigin);

      const offlinePass = yield* makeOutcomeRecord({
        evalDigest: realEvalDigest,
        status: "passed",
        score: 0.99,
        evaluatedAt: "2026-12-01T00:00:00.000Z",
        evaluatedOnMachine: "machine-a",
      });
      const offlineWritten = yield* booted.service.writeRecord(offlinePass);
      expect(yield* readLedgerFile(offlineWritten.recordPath)).toBe(
        `${canonicalJson(offlinePass)}\n`,
      );

      const offlineSkip = yield* makeSkippedRecord({
        evalDigest: realEvalDigest,
        evaluatedAt: "2026-12-02T00:00:00.000Z",
        evaluatedOnMachine: "machine-z",
        options: { effort: "medium", fastMode: false },
      });
      const offlineSkipExit = yield* Effect.exit(booted.service.skipRecord(offlineSkip));
      expect(Exit.isFailure(offlineSkipExit)).toBe(true);
      const offlineWriteSkipError = yield* Effect.flip(booted.service.writeRecord(offlineSkip));
      expect({ code: offlineWriteSkipError.code, detail: offlineWriteSkipError.detail }).toEqual({
        code: "invalid_record",
        detail: "writeRecord accepts only 'passed' or 'failed' outcomes; use skipRecord for skips.",
      });

      yield* TestClock.adjust(Duration.millis(1_500));
      const offlineStatus = yield* booted.service.getStatus;
      expect({
        policyAvailable: offlineStatus.policyAvailable,
        policyStale: offlineStatus.policyStale,
        unpushedCount: offlineStatus.unpushedCount,
        hasError: offlineStatus.lastSyncError !== null,
      }).toEqual({
        policyAvailable: true,
        policyStale: true,
        unpushedCount: 1,
        hasError: true,
      });
      yield* booted.close;

      // Restart while origin is STILL offline -> restores persisted validated snapshot, lastPulledAt, and staleness.
      const restartedOffline = yield* startLedger(homeBoot);
      const restartedOfflineStatus = yield* restartedOffline.service.getStatus;
      expect({
        policyAvailable: restartedOfflineStatus.policyAvailable,
        hasLastPulledAt: restartedOfflineStatus.lastPulledAt !== null,
        policyStale: restartedOfflineStatus.policyStale,
        unpushedCount: restartedOfflineStatus.unpushedCount,
        hasError: restartedOfflineStatus.lastSyncError !== null,
      }).toEqual({
        policyAvailable: true,
        hasLastPulledAt: true,
        policyStale: true,
        unpushedCount: 1,
        hasError: true,
      });
      yield* restartedOffline.close;

      // Bring origin back and restart service -> retries and clears queue.
      yield* fs.rename(parkedOrigin, emptyOrigin);
      const restarted = yield* startLedger(homeBoot);
      const onlineStatus = yield* restarted.service.getStatus;
      expect({
        policyAvailable: onlineStatus.policyAvailable,
        policyStale: onlineStatus.policyStale,
        unpushedCount: onlineStatus.unpushedCount,
        lastSyncError: onlineStatus.lastSyncError,
        headMatches:
          (yield* runGitOk(restarted.service.ledgerDir, ["rev-parse", "HEAD"])) ===
          (yield* runGitOk(emptyOrigin, ["rev-parse", "refs/heads/main"])),
      }).toEqual({
        policyAvailable: true,
        policyStale: false,
        unpushedCount: 0,
        lastSyncError: null,
        headMatches: true,
      });

      // 6. Periodic 15m pull picks up peer changes without manual sync.
      yield* runGitOk(peerDir, ["pull", "--ff-only", "origin", "main"]);
      yield* fs.writeFileString(
        path.join(peerDir, "overrides.json"),
        `${canonicalJson({
          bans: [
            {
              canonicalModel: "claude-opus-5-5",
              reason: "periodic-test",
              since: "2026-12-01T00:00:00.000Z",
            },
          ],
        })}\n`,
      );
      yield* runGitOk(peerDir, ["add", "--", "overrides.json"]);
      yield* runGitOk(peerDir, [...GIT_AUTHOR, "commit", "-m", "Add ban"]);
      yield* runGitOk(peerDir, ["push", "origin", "HEAD:main"]);

      yield* TestClock.adjust(Duration.millis(MODEL_ROUTING_SYNC_INTERVAL_MS));
      yield* restarted.service.awaitIdle;
      const periodicSnap = yield* restarted.service.getActiveSnapshot;
      expect(periodicSnap?.overrides.bans.length).toBe(1);
      expect(DEFAULT_MAX_OFFLINE_POLICY_AGE_MS).toBe(86_400_000);

      // 7. User-initiated in-progress merge (MERGE_HEAD) is preserved across sync.
      yield* runGitOk(restarted.service.ledgerDir, ["checkout", "-b", "user-conflict-branch"]);
      yield* fs.writeFileString(
        path.join(restarted.service.ledgerDir, "overrides.json"),
        `${canonicalJson({
          bans: [
            {
              canonicalModel: "user-side-model",
              reason: "user-branch-ban",
              since: "2026-12-05T00:00:00.000Z",
            },
          ],
        })}\n`,
      );
      yield* runGitOk(restarted.service.ledgerDir, ["add", "--", "overrides.json"]);
      yield* runGitOk(restarted.service.ledgerDir, [
        ...GIT_AUTHOR,
        "commit",
        "-m",
        "User branch ban",
      ]);
      yield* runGitOk(restarted.service.ledgerDir, ["checkout", "main"]);
      yield* fs.writeFileString(
        path.join(restarted.service.ledgerDir, "overrides.json"),
        `${canonicalJson({
          bans: [
            {
              canonicalModel: "main-side-model",
              reason: "main-branch-ban",
              since: "2026-12-06T00:00:00.000Z",
            },
          ],
        })}\n`,
      );
      yield* runGitOk(restarted.service.ledgerDir, ["add", "--", "overrides.json"]);
      yield* runGitOk(restarted.service.ledgerDir, [...GIT_AUTHOR, "commit", "-m", "Main ban"]);
      const userMergeRes = yield* runGit(restarted.service.ledgerDir, [
        "merge",
        "user-conflict-branch",
      ]);
      expect(userMergeRes.code !== 0).toBe(true);
      const userMergeSync = yield* restarted.service.sync;
      const mergeHeadStillPresent = yield* runGit(restarted.service.ledgerDir, [
        "rev-parse",
        "--verify",
        "-q",
        "MERGE_HEAD",
      ]);
      expect({
        mergeHeadCode: mergeHeadStillPresent.code,
        policyAvailable: userMergeSync.policyAvailable,
        hasError: userMergeSync.lastSyncError !== null,
      }).toEqual({
        mergeHeadCode: 0,
        policyAvailable: true,
        hasError: true,
      });

      // 7b. Both sides edit different lines of one policy file: the service never merges or publishes it,
      // and a restart whose first sync hits that conflict keeps the persisted snapshot and pull time.
      yield* runGitOk(restarted.service.ledgerDir, ["merge", "--abort"]);
      yield* runGitOk(restarted.service.ledgerDir, ["reset", "--hard", "origin/main"]);
      yield* runGitOk(peerDir, ["pull", "--ff-only", "origin", "main"]);
      const twoBans = (firstReason: string, secondReason: string) =>
        `${JSON.stringify(
          {
            bans: [
              {
                canonicalModel: "model-one",
                reason: firstReason,
                since: "2026-12-01T00:00:00.000Z",
              },
              {
                canonicalModel: "model-two",
                reason: secondReason,
                since: "2026-12-01T00:00:00.000Z",
              },
            ],
          },
          null,
          2,
        )}\n`;
      yield* fs.writeFileString(path.join(peerDir, "overrides.json"), twoBans("one", "two"));
      yield* runGitOk(peerDir, ["add", "--", "overrides.json"]);
      yield* runGitOk(peerDir, [...GIT_AUTHOR, "commit", "-m", "Two bans"]);
      yield* runGitOk(peerDir, ["push", "origin", "HEAD:main"]);
      const twoBansStatus = yield* restarted.service.sync;

      yield* fs.writeFileString(
        path.join(restarted.service.ledgerDir, "overrides.json"),
        twoBans("one-local", "two"),
      );
      yield* runGitOk(restarted.service.ledgerDir, ["add", "--", "overrides.json"]);
      yield* runGitOk(restarted.service.ledgerDir, [
        ...GIT_AUTHOR,
        "commit",
        "-m",
        "Local ban edit",
      ]);
      const localPolicyHead = yield* runGitOk(restarted.service.ledgerDir, ["rev-parse", "HEAD"]);
      yield* fs.writeFileString(path.join(peerDir, "overrides.json"), twoBans("one", "two-peer"));
      yield* runGitOk(peerDir, ["add", "--", "overrides.json"]);
      yield* runGitOk(peerDir, [...GIT_AUTHOR, "commit", "-m", "Peer ban edit"]);
      yield* runGitOk(peerDir, ["push", "origin", "HEAD:main"]);
      const peerPolicyHead = yield* runGitOk(peerDir, ["rev-parse", "HEAD"]);

      const policyConflictStatus = yield* restarted.service.sync;
      const expectedPolicyConflict = {
        policyAvailable: true,
        headCommit: localPolicyHead,
        lastPulledAt: twoBansStatus.lastPulledAt,
        lastSyncError: "Unresolvable policy-file conflict on: overrides.json",
        cloneHead: localPolicyHead,
        originHead: peerPolicyHead,
      };
      expect({
        policyAvailable: policyConflictStatus.policyAvailable,
        headCommit: policyConflictStatus.headCommit,
        lastPulledAt: policyConflictStatus.lastPulledAt,
        lastSyncError: policyConflictStatus.lastSyncError,
        cloneHead: yield* runGitOk(restarted.service.ledgerDir, ["rev-parse", "HEAD"]),
        originHead: yield* runGitOk(emptyOrigin, ["rev-parse", "refs/heads/main"]),
      }).toEqual(expectedPolicyConflict);
      yield* restarted.close;

      const restartedConflict = yield* startLedger(homeBoot);
      const restartedConflictStatus = yield* restartedConflict.service.getStatus;
      expect({
        policyAvailable: restartedConflictStatus.policyAvailable,
        headCommit: restartedConflictStatus.headCommit,
        lastPulledAt: restartedConflictStatus.lastPulledAt,
        lastSyncError: restartedConflictStatus.lastSyncError,
        cloneHead: yield* runGitOk(restartedConflict.service.ledgerDir, ["rev-parse", "HEAD"]),
        originHead: yield* runGitOk(emptyOrigin, ["rev-parse", "refs/heads/main"]),
      }).toEqual(expectedPolicyConflict);
      yield* restartedConflict.close;

      // 8. Losing bootstrap race adopts peer's valid bootstrap cleanly.
      const raceOrigin = path.join(sandbox, "origin-race.git");
      yield* fs.makeDirectory(raceOrigin, { recursive: true });
      yield* runGitOk(raceOrigin, ["init", "--bare", "-b", "main"]);
      const raceHook = path.join(raceOrigin, "hooks", "pre-receive");
      yield* fs.writeFileString(raceHook, "#!/bin/sh\nexit 1\n");
      yield* fs.chmod(raceHook, 0o755);

      const raceHome = path.join(sandbox, "home-race");
      const raceRoot = path.join(raceHome, "userdata", "patches", "model-routing");
      yield* fs.makeDirectory(raceRoot, { recursive: true });
      yield* fs.writeFileString(
        path.join(raceRoot, "config.json"),
        JSON.stringify({ ledgerRemoteUrl: raceOrigin, maxOfflinePolicyAgeMs: 1_000 }),
      );
      const racer = yield* startLedger(raceHome);
      const failedBootStatus = yield* racer.service.getStatus;
      expect({
        policyAvailable: failedBootStatus.policyAvailable,
        policyStale: failedBootStatus.policyStale,
        unpushedCount: failedBootStatus.unpushedCount,
        hasError: failedBootStatus.lastSyncError !== null,
      }).toEqual({
        policyAvailable: false,
        policyStale: false,
        unpushedCount: 1,
        hasError: true,
      });
      // A configured ledger that never pulled within maxOfflinePolicyAgeMs reports staleness.
      yield* TestClock.adjust(Duration.millis(1_500));
      const neverPulledStatus = yield* racer.service.getStatus;
      expect({
        policyAvailable: neverPulledStatus.policyAvailable,
        policyStale: neverPulledStatus.policyStale,
        lastPulledAt: neverPulledStatus.lastPulledAt,
      }).toEqual({
        policyAvailable: false,
        policyStale: true,
        lastPulledAt: null,
      });

      yield* fs.remove(raceHook, { force: true });
      const racePeer = path.join(sandbox, "race-peer");
      yield* runGitOk(undefined, ["clone", raceOrigin, racePeer]);
      yield* fs.makeDirectory(path.join(racePeer, "records"), { recursive: true });
      yield* fs.writeFileString(
        path.join(racePeer, "evals.json"),
        `${canonicalJson({ defaultOptionTargets: [], evals: [] })}\n`,
      );
      yield* fs.writeFileString(
        path.join(racePeer, "catalog-additions.json"),
        `${canonicalJson({ additions: [] })}\n`,
      );
      yield* fs.writeFileString(
        path.join(racePeer, "overrides.json"),
        `${canonicalJson({ bans: [] })}\n`,
      );
      yield* fs.writeFileString(path.join(racePeer, "records", ".gitkeep"), "");
      yield* runGitOk(racePeer, ["add", "."]);
      yield* runGitOk(racePeer, [...GIT_AUTHOR, "commit", "-m", "Peer bootstrap"]);
      yield* runGitOk(racePeer, ["push", "-u", "origin", "HEAD:main"]);

      const adoptedStatus = yield* racer.service.sync;
      expect({
        policyStale: adoptedStatus.policyStale,
        policyAvailable: adoptedStatus.policyAvailable,
        unpushedCount: adoptedStatus.unpushedCount,
        lastSyncError: adoptedStatus.lastSyncError,
        headMatches:
          (yield* runGitOk(racer.service.ledgerDir, ["rev-parse", "HEAD"])) ===
          (yield* runGitOk(raceOrigin, ["rev-parse", "refs/heads/main"])),
      }).toEqual({
        policyStale: false,
        policyAvailable: true,
        unpushedCount: 0,
        lastSyncError: null,
        headMatches: true,
      });
      yield* racer.close;

      // 9. Origin whose symbolic HEAD names an unborn branch while the ledger lives on another branch.
      const offHeadOrigin = path.join(sandbox, "origin-off-head.git");
      yield* fs.makeDirectory(offHeadOrigin, { recursive: true });
      yield* runGitOk(offHeadOrigin, ["init", "--bare", "-b", "master"]);
      yield* runGitOk(racePeer, ["push", offHeadOrigin, "HEAD:refs/heads/main"]);
      const offHeadHome = path.join(sandbox, "home-off-head");
      const offHeadRoot = path.join(offHeadHome, "userdata", "patches", "model-routing");
      yield* fs.makeDirectory(offHeadRoot, { recursive: true });
      yield* fs.writeFileString(
        path.join(offHeadRoot, "config.json"),
        JSON.stringify({ ledgerRemoteUrl: offHeadOrigin }),
      );
      const offHead = yield* startLedger(offHeadHome);
      const offHeadStatus = yield* offHead.service.getStatus;
      const peerBootstrapHead = yield* runGitOk(racePeer, ["rev-parse", "HEAD"]);
      expect({
        policyAvailable: offHeadStatus.policyAvailable,
        lastSyncError: offHeadStatus.lastSyncError,
        headCommit: offHeadStatus.headCommit,
        cloneBranch: yield* runGitOk(offHead.service.ledgerDir, [
          "symbolic-ref",
          "--short",
          "HEAD",
        ]),
        cloneHead: yield* runGitOk(offHead.service.ledgerDir, ["rev-parse", "HEAD"]),
        originBranches: yield* runGitOk(offHeadOrigin, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/heads/",
        ]),
      }).toEqual({
        policyAvailable: true,
        lastSyncError: null,
        headCommit: peerBootstrapHead,
        cloneBranch: "main",
        cloneHead: peerBootstrapHead,
        originBranches: "refs/heads/main",
      });
      yield* offHead.close;
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
);

it.effect("merges divergent ledger updates when the environment has no git identity", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const sandbox = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mr-no-ident-" });
    const emptyHome = path.join(sandbox, "empty-home");
    yield* fs.makeDirectory(emptyHome, { recursive: true });

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        vi.stubEnv("HOME", emptyHome);
        vi.stubEnv("XDG_CONFIG_HOME", emptyHome);
        vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
        vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
        vi.stubEnv("GIT_CONFIG_COUNT", "1");
        vi.stubEnv("GIT_CONFIG_KEY_0", "user.useConfigOnly");
        vi.stubEnv("GIT_CONFIG_VALUE_0", "true");
        for (const name of [
          "GIT_AUTHOR_NAME",
          "GIT_AUTHOR_EMAIL",
          "GIT_AUTHOR_DATE",
          "GIT_COMMITTER_NAME",
          "GIT_COMMITTER_EMAIL",
          "GIT_COMMITTER_DATE",
        ]) {
          vi.stubEnv(name, undefined);
        }
      }),
      () => Effect.sync(() => vi.unstubAllEnvs()),
    );

    const originDir = path.join(sandbox, "origin.git");
    yield* fs.makeDirectory(originDir, { recursive: true });
    yield* runGitOk(originDir, ["init", "--bare", "-b", "main"]);

    const homeDir = path.join(sandbox, "home");
    const mrRoot = path.join(homeDir, "userdata", "patches", "model-routing");
    yield* fs.makeDirectory(mrRoot, { recursive: true });
    yield* fs.writeFileString(
      path.join(mrRoot, "config.json"),
      JSON.stringify({ ledgerRemoteUrl: originDir }),
    );

    const ledgerScope = yield* Scope.make();
    const ctx = yield* Layer.buildWithScope(
      layerModelRoutingLedgerService.pipe(Layer.provide(ServerConfig.layerTest(sandbox, homeDir))),
      ledgerScope,
    );
    const service = Context.get(ctx, ModelRoutingLedgerService);
    yield* service.start;
    yield* service.awaitStartup;

    const peerDir = path.join(sandbox, "peer");
    yield* runGitOk(undefined, ["clone", originDir, peerDir]);
    yield* fs.makeDirectory(path.join(peerDir, "evals"), { recursive: true });
    yield* fs.writeFileString(path.join(peerDir, "evals", "run.mjs"), "console.log('ok');\n");
    yield* fs.writeFileString(
      path.join(peerDir, "evals.json"),
      `${canonicalJson({
        defaultOptionTargets: [],
        evals: [
          {
            evalId: "coding_eval",
            evalVersion: 1,
            name: "Coding Eval",
            command: ["node", "evals/run.mjs"],
            inputs: ["evals/run.mjs"],
            passBar: 0.8,
            harnessAccess: "read_only",
            requiresStructuredOutput: false,
          },
        ],
      })}\n`,
    );
    yield* runGitOk(peerDir, ["add", "."]);
    yield* runGitOk(peerDir, ["commit", "-m", "Seed eval"]);
    yield* runGitOk(peerDir, ["push", "origin", "HEAD:main"]);
    yield* service.sync;

    const evalDigest = yield* computeEvalDigest(peerDir, {
      command: ["node", "evals/run.mjs"],
      inputs: ["evals/run.mjs"],
    });
    const localRecord = yield* makeOutcomeRecord({
      evalDigest,
      status: "failed",
      score: 0.4,
      sampleCount: 1,
      evaluatedAt: "2026-12-01T00:00:00.000Z",
      evaluatedOnMachine: "machine-a",
    });
    const peerRecord = yield* makeOutcomeRecord({
      evalDigest,
      status: "passed",
      score: 0.95,
      sampleCount: 3,
      evaluatedAt: "2026-12-01T01:00:00.000Z",
      evaluatedOnMachine: "machine-b",
    });
    const recordPath = encodeRecordPath(localRecord);

    yield* fs.writeFileString(
      path.join(service.ledgerDir, recordPath),
      `${canonicalJson(localRecord)}\n`,
    );
    yield* runGitOk(service.ledgerDir, ["add", "--", recordPath]);
    yield* runGitOk(service.ledgerDir, ["commit", "-m", "Local record"]);

    yield* fs.writeFileString(path.join(peerDir, recordPath), `${canonicalJson(peerRecord)}\n`);
    yield* runGitOk(peerDir, ["add", "--", recordPath]);
    yield* runGitOk(peerDir, ["commit", "-m", "Peer pass record"]);
    yield* runGitOk(peerDir, ["push", "origin", "HEAD:main"]);

    const syncStatus = yield* service.sync;
    const mergedHead = yield* runGitOk(service.ledgerDir, ["rev-parse", "HEAD"]);
    const originHead = yield* runGitOk(originDir, ["rev-parse", "refs/heads/main"]);
    const snapshot = yield* service.getActiveSnapshot;

    expect(syncStatus).toEqual({
      setupStatus: "configured",
      policyAvailable: true,
      lastPulledAt: "1970-01-01T00:00:00.000Z",
      unpushedCount: 0,
      lastSyncError: null,
      policyStale: false,
      policyDigest: snapshot?.policyDigest ?? null,
      headCommit: mergedHead,
      maxOfflinePolicyAgeMs: DEFAULT_MAX_OFFLINE_POLICY_AGE_MS,
      failClosedOnSnapshotDrift: true,
    });
    expect(mergedHead).toEqual(originHead);
    expect(snapshot?.records[recordPath]?.status).toEqual("passed");

    yield* Scope.close(ledgerScope, Exit.void);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, TestClock.layer()))),
);
