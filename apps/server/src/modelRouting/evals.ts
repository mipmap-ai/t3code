import {
  ModelRoutingCatalogAdditionsFile,
  ModelRoutingEvalsFile,
  ModelRoutingOverridesFile,
  isPlainObject,
  isSafeLedgerRelativePath,
  type Sha256Hex,
} from "@t3tools/contracts/modelRouting";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { canonicalJson, compareCodeUnits, sha256Hex } from "./canonicalJson.ts";

export class ModelRoutingValidationError extends Schema.TaggedError<ModelRoutingValidationError>()(
  "ModelRoutingValidationError",
  {
    subject: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `${this.subject}: ${this.detail}`;
  }
}

export class ModelRoutingEvalDigestError extends Schema.TaggedError<ModelRoutingEvalDigestError>()(
  "ModelRoutingEvalDigestError",
  {
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

const decodeEvalsOption = Schema.decodeUnknownOption(ModelRoutingEvalsFile);
const decodeOverridesOption = Schema.decodeUnknownOption(ModelRoutingOverridesFile);
const decodeCatalogAdditionsOption = Schema.decodeUnknownOption(ModelRoutingCatalogAdditionsFile);

const STRICT_OPTIONS = { onExcessProperty: "error" } as const;

export function validateEvalsFile(raw: unknown): Option.Option<ModelRoutingEvalsFile> {
  if (!isPlainObject(raw)) return Option.none();
  const decoded = decodeEvalsOption(raw, STRICT_OPTIONS);
  if (Option.isNone(decoded)) return Option.none();
  // Re-verify plain-object checks on raw targets/grader options in case of non-plain inputs.
  if (
    !Array.isArray(raw.defaultOptionTargets) ||
    !raw.defaultOptionTargets.every((item) => isPlainObject(item))
  ) {
    return Option.none();
  }
  if (!Array.isArray(raw.evals)) return Option.none();
  for (const entry of raw.evals) {
    if (!isPlainObject(entry)) return Option.none();
    if (entry.grader !== undefined) {
      if (!isPlainObject(entry.grader) || !isPlainObject(entry.grader.options)) {
        return Option.none();
      }
    }
  }
  return decoded;
}

export function validateOverridesFile(raw: unknown): Option.Option<ModelRoutingOverridesFile> {
  if (!isPlainObject(raw)) return Option.none();
  if (!Array.isArray(raw.bans) || !raw.bans.every((ban) => isPlainObject(ban))) {
    return Option.none();
  }
  return decodeOverridesOption(raw, STRICT_OPTIONS);
}

export function validateCatalogAdditionsFile(
  raw: unknown,
): Option.Option<ModelRoutingCatalogAdditionsFile> {
  if (!isPlainObject(raw)) return Option.none();
  return decodeCatalogAdditionsOption(raw, STRICT_OPTIONS);
}

export interface EvalDigestSpec {
  readonly command: ReadonlyArray<string>;
  readonly inputs: ReadonlyArray<string>;
}

/** Command arguments that name a ledger-relative path; any that exists in the ledger must be a declared input. */
export function commandLedgerPathCandidates(command: ReadonlyArray<string>): ReadonlyArray<string> {
  const candidates: Array<string> = [];
  for (const arg of command) {
    let candidate = arg;
    while (candidate.startsWith("./")) candidate = candidate.slice(2);
    if (isSafeLedgerRelativePath(candidate) && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
  }
  return candidates;
}

export const uncoveredCommandPathError = (ledgerPath: string): string =>
  `Eval command names ledger path ${ledgerPath} that is not declared in inputs.`;

export const computeEvalDigest = Effect.fn("modelRouting.computeEvalDigest")(function* (
  ledgerRootDir: string,
  spec: EvalDigestSpec,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  if (spec.command.length === 0 || spec.command.some((part) => part.length === 0)) {
    return yield* new ModelRoutingEvalDigestError({
      detail: "Eval command must be a non-empty argv array of non-empty strings.",
    });
  }
  if (spec.inputs.length === 0) {
    return yield* new ModelRoutingEvalDigestError({
      detail: "Eval inputs must list at least one ledger-relative file path.",
    });
  }

  const realRoot = yield* fs.realPath(ledgerRootDir).pipe(
    Effect.mapError(
      (cause) =>
        new ModelRoutingEvalDigestError({
          cause,
          detail: `Ledger root directory is not accessible: ${ledgerRootDir}`,
        }),
    ),
  );

  const seenPaths = new Set<string>();
  const hashedInputs: Array<{ readonly path: string; readonly sha256: Sha256Hex }> = [];

  for (const inputPath of spec.inputs) {
    if (!isSafeLedgerRelativePath(inputPath)) {
      return yield* new ModelRoutingEvalDigestError({
        detail: `Eval input path escapes or is not a safe ledger-relative path: ${inputPath}`,
      });
    }
    if (seenPaths.has(inputPath)) {
      return yield* new ModelRoutingEvalDigestError({
        detail: `Duplicate eval input path: ${inputPath}`,
      });
    }
    seenPaths.add(inputPath);

    const candidate = path.join(realRoot, ...inputPath.split("/"));
    const realCandidate = yield* fs.realPath(candidate).pipe(
      Effect.mapError(
        (cause) =>
          new ModelRoutingEvalDigestError({
            cause,
            detail: `Eval input is missing or unreadable: ${inputPath}`,
          }),
      ),
    );
    const relative = path.relative(realRoot, realCandidate);
    if (
      relative.length === 0 ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      relative.startsWith("../") ||
      path.isAbsolute(relative)
    ) {
      return yield* new ModelRoutingEvalDigestError({
        detail: `Eval input resolves outside ledger checkout: ${inputPath}`,
      });
    }

    const stat = yield* fs.stat(realCandidate).pipe(
      Effect.mapError(
        (cause) =>
          new ModelRoutingEvalDigestError({
            cause,
            detail: `Could not stat eval input: ${inputPath}`,
          }),
      ),
    );
    if (stat.type !== "File") {
      return yield* new ModelRoutingEvalDigestError({
        detail: `Eval input is not a regular file: ${inputPath}`,
      });
    }

    const rawBytes = yield* fs.readFile(realCandidate).pipe(
      Effect.mapError(
        (cause) =>
          new ModelRoutingEvalDigestError({
            cause,
            detail: `Could not read eval input: ${inputPath}`,
          }),
      ),
    );
    hashedInputs.push({
      path: inputPath,
      sha256: sha256Hex(rawBytes),
    });
  }

  for (const candidate of commandLedgerPathCandidates(spec.command)) {
    if (seenPaths.has(candidate)) continue;
    const existsInLedger = yield* fs.stat(path.join(realRoot, ...candidate.split("/"))).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    const isLink = yield* fs.readLink(path.join(realRoot, ...candidate.split("/"))).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (existsInLedger || isLink) {
      return yield* new ModelRoutingEvalDigestError({
        detail: uncoveredCommandPathError(candidate),
      });
    }
  }

  hashedInputs.sort((left, right) => compareCodeUnits(left.path, right.path));

  const digestPayload = canonicalJson({
    command: [...spec.command],
    inputs: hashedInputs,
  });
  return sha256Hex(digestPayload);
});
