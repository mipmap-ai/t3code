import { ModelRoutingRecord, isPlainObject, type Sha256Hex } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  canonicalJson,
  compareCodeUnits,
  compareUtf8Bytes,
  sha256Hex,
  utf8Bytes,
} from "./canonicalJson.ts";

export interface RecordPathFields {
  readonly driverKind: string;
  readonly harnessProfileVersion: string;
  readonly canonicalModel: string;
  readonly optionsHash: Sha256Hex;
  readonly evalId: string;
  readonly evalVersion: number;
}

function isUnencodedRecordPathByte(byte: number): boolean {
  return (
    (byte >= 0x41 && byte <= 0x5a) || // A-Z
    (byte >= 0x61 && byte <= 0x7a) || // a-z
    (byte >= 0x30 && byte <= 0x39) || // 0-9
    byte === 0x2e || // .
    byte === 0x2d // -
  );
}

export function encodeRecordPathSegment(segment: string): string {
  const bytes = utf8Bytes(segment);
  let out = "";
  for (const byte of bytes) {
    if (isUnencodedRecordPathByte(byte)) {
      out += String.fromCharCode(byte);
    } else {
      out += `%${byte.toString(16).padStart(2, "0")}`;
    }
  }
  return out;
}

export function encodeRecordPath(fields: RecordPathFields): string {
  return (
    `records/${encodeRecordPathSegment(fields.driverKind)}` +
    `__${encodeRecordPathSegment(fields.harnessProfileVersion)}` +
    `__${encodeRecordPathSegment(fields.canonicalModel)}` +
    `__${fields.optionsHash}` +
    `__${encodeRecordPathSegment(fields.evalId)}` +
    `__v${String(fields.evalVersion)}.json`
  );
}

const decodeRecordOption = Schema.decodeUnknownOption(ModelRoutingRecord);

const REQUIRED_RECORD_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "driverKind",
  "harnessProfileVersion",
  "canonicalModel",
  "family",
  "options",
  "optionsHash",
  "evalId",
  "evalVersion",
  "evalDigest",
  "status",
  "score",
  "sampleCount",
  "servedModelIds",
  "evaluatedAt",
  "evaluatedOnMachine",
]);

export function validateRecordAtPath(
  recordPath: string,
  rawRecord: unknown,
): Option.Option<ModelRoutingRecord> {
  if (!isPlainObject(rawRecord)) return Option.none();
  const keys = Object.keys(rawRecord);
  if (keys.length !== REQUIRED_RECORD_KEYS.size) return Option.none();
  for (const key of keys) {
    if (!REQUIRED_RECORD_KEYS.has(key)) return Option.none();
  }
  if (!isPlainObject(rawRecord.options)) return Option.none();

  const decoded = decodeRecordOption(rawRecord, { onExcessProperty: "error" });
  if (Option.isNone(decoded)) return Option.none();

  const record = decoded.value;
  const computedOptionsHash = sha256Hex(canonicalJson(record.options));
  if (record.optionsHash !== computedOptionsHash) {
    return Option.none();
  }
  const expectedPath = encodeRecordPath(record);
  if (recordPath !== expectedPath) {
    return Option.none();
  }
  return decoded;
}

const UTC_ISO_CAPTURE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

function parseUtcInstantTuple(
  iso: string,
): readonly [number, number, number, number, number, number, number] {
  const match = UTC_ISO_CAPTURE.exec(iso);
  if (!match) {
    return [0, 0, 0, 0, 0, 0, 0];
  }
  const frac = (match[7] ?? "").padEnd(9, "0");
  return [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
    Number(frac),
  ];
}

function compareUtcInstants(leftIso: string, rightIso: string): number {
  const left = parseUtcInstantTuple(leftIso);
  const right = parseUtcInstantTuple(rightIso);
  for (let i = 0; i < left.length; i += 1) {
    const lv = left[i] ?? 0;
    const rv = right[i] ?? 0;
    if (lv !== rv) return lv < rv ? -1 : 1;
  }
  return 0;
}

export function resolveRecordConflict(
  left: ModelRoutingRecord,
  right: ModelRoutingRecord,
): ModelRoutingRecord {
  const leftIsOutcome = left.status !== "skipped";
  const rightIsOutcome = right.status !== "skipped";
  if (leftIsOutcome !== rightIsOutcome) {
    return leftIsOutcome ? left : right;
  }

  const timeOrder = compareUtcInstants(left.evaluatedAt, right.evaluatedAt);
  if (timeOrder !== 0) {
    return timeOrder > 0 ? left : right;
  }

  const machineOrder = compareCodeUnits(left.evaluatedOnMachine, right.evaluatedOnMachine);
  if (machineOrder !== 0) {
    return machineOrder > 0 ? left : right;
  }

  if (left.score !== right.score) {
    const leftScore = left.score ?? -1;
    const rightScore = right.score ?? -1;
    if (leftScore !== rightScore) {
      return leftScore > rightScore ? left : right;
    }
  }

  const bytesOrder = compareUtf8Bytes(canonicalJson(left), canonicalJson(right));
  return bytesOrder >= 0 ? left : right;
}
