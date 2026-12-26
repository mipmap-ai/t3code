import type {
  ModelRoutingCatalogAdditionsFile,
  ModelRoutingEvalsFile,
  ModelRoutingOverridesFile,
  ModelRoutingRecord,
  Sha256Hex,
} from "@t3tools/contracts/modelRouting";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { canonicalJson, sha256Hex } from "./canonicalJson.ts";
import {
  ModelRoutingValidationError,
  validateCatalogAdditionsFile,
  validateEvalsFile,
  validateOverridesFile,
} from "./evals.ts";
import { validateRecordAtPath } from "./records.ts";

export interface PolicyDigestInput {
  readonly evals: ModelRoutingEvalsFile;
  readonly catalogAdditions: ModelRoutingCatalogAdditionsFile;
  readonly overrides: ModelRoutingOverridesFile;
  readonly records: Readonly<Record<string, ModelRoutingRecord>>;
}

export function computePolicyDigest(input: PolicyDigestInput): Sha256Hex {
  return sha256Hex(
    canonicalJson({
      catalogAdditions: input.catalogAdditions,
      evals: input.evals,
      overrides: input.overrides,
      records: input.records,
    }),
  );
}

const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export const computePolicyDigestFromDir = Effect.fn("modelRouting.computePolicyDigestFromDir")(
  function* (ledgerDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const readJson = Effect.fn("modelRouting.computePolicyDigestFromDir.readJson")(function* (
      relPath: string,
    ) {
      const fullPath = path.join(ledgerDir, ...relPath.split("/"));
      const raw = yield* fs.readFileString(fullPath).pipe(
        Effect.mapError(
          (cause) =>
            new ModelRoutingValidationError({
              cause,
              subject: relPath,
              detail: `Could not read ${relPath}`,
            }),
        ),
      );
      const parsed = decodeUnknownJson(raw);
      if (Option.isNone(parsed)) {
        return yield* new ModelRoutingValidationError({
          subject: relPath,
          detail: `Invalid JSON in ${relPath}`,
        });
      }
      return parsed.value;
    });

    const evals = validateEvalsFile(yield* readJson("evals.json"));
    if (Option.isNone(evals)) {
      return yield* new ModelRoutingValidationError({
        subject: "evals.json",
        detail: "Invalid evals.json",
      });
    }

    const catalogAdditions = validateCatalogAdditionsFile(
      yield* readJson("catalog-additions.json"),
    );
    if (Option.isNone(catalogAdditions)) {
      return yield* new ModelRoutingValidationError({
        subject: "catalog-additions.json",
        detail: "Invalid catalog-additions.json",
      });
    }

    const overrides = validateOverridesFile(yield* readJson("overrides.json"));
    if (Option.isNone(overrides)) {
      return yield* new ModelRoutingValidationError({
        subject: "overrides.json",
        detail: "Invalid overrides.json",
      });
    }

    const records: Record<string, ModelRoutingRecord> = {};
    const recordsDir = path.join(ledgerDir, "records");
    if (yield* fs.exists(recordsDir).pipe(Effect.orElseSucceed(() => false))) {
      const entries = yield* fs.readDirectory(recordsDir).pipe(Effect.orElseSucceed(() => []));
      for (const name of entries) {
        if (!name.endsWith(".json")) continue;
        const recPath = `records/${name}`;
        const validated = validateRecordAtPath(recPath, yield* readJson(recPath));
        if (Option.isNone(validated)) {
          return yield* new ModelRoutingValidationError({
            subject: recPath,
            detail: `Invalid record at ${recPath}`,
          });
        }
        records[recPath] = validated.value;
      }
    }

    return computePolicyDigest({
      evals: evals.value,
      catalogAdditions: catalogAdditions.value,
      overrides: overrides.value,
      records,
    });
  },
);
