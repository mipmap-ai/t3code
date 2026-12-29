import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Config from "../config.ts";

const DiskLowLevel = Schema.Literals(["elevated", "severe"]);

/** One stretch of low disk space, from the first low reading until a reading shows it recovered. */
export const DiskLowSpell = Schema.Struct({
  startedAt: Schema.Int,
  /** The latest level, so a restart keeps the recovery margin that goes with it. */
  level: DiskLowLevel,
  /** When this spell first became severe. */
  severeAt: Schema.NullOr(Schema.Int),
  /** The worst level each event trigger was woken for, by task id. */
  woken: Schema.Record(Schema.String, DiskLowLevel),
});
export type DiskLowSpell = typeof DiskLowSpell.Type;

const DiskLowSpellJson = Schema.fromJsonString(DiskLowSpell);
const decodeSpell = Schema.decodeUnknownEffect(DiskLowSpellJson);
const encodeSpell = Schema.encodeEffect(DiskLowSpellJson);

const spellPath = Effect.map(
  Config.ServerConfig,
  (config) => `${config.stateDir}/disk-low-spell.json`,
);

/** Null when no spell is saved. An unreadable file counts as none, which costs at most one wake. */
export const read = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const saved = yield* fs.readFileString(yield* spellPath).pipe(
    Effect.asSome,
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
  );
  return Option.isNone(saved) ? null : yield* decodeSpell(saved.value);
}).pipe(
  Effect.catch((error) =>
    Effect.logWarning("Could not read the saved low disk spell", { reason: error._tag }).pipe(
      Effect.as(null),
    ),
  ),
  Effect.withSpan("DiskLowSpell.read"),
);

/** Saves the current spell; a recovered disk removes the file, which needs no free space. */
export const write = Effect.fn("DiskLowSpell.write")(function* (spell: DiskLowSpell | null) {
  const fs = yield* FileSystem.FileSystem;
  const filePath = yield* spellPath;
  if (spell === null) return yield* fs.remove(filePath, { force: true });
  yield* writeFileStringAtomically({ filePath, contents: yield* encodeSpell(spell) });
});
