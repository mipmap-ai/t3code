import * as Schema from "effect/Schema";
import { IsoDateTime, ThreadId } from "./baseSchemas.ts";

export const KeepWorkingGetInput = Schema.Struct({
  threadId: ThreadId,
});
export type KeepWorkingGetInput = typeof KeepWorkingGetInput.Type;

export const KeepWorkingSetInput = Schema.Struct({
  threadId: ThreadId,
  enabled: Schema.Boolean,
  expectedRevision: Schema.optionalKey(Schema.String),
});
export type KeepWorkingSetInput = typeof KeepWorkingSetInput.Type;

export const KeepWorkingSnapshot = Schema.Struct({
  threadId: ThreadId,
  enabled: Schema.Boolean,
  status: Schema.Literals([
    "off",
    "queued",
    "working",
    "waiting",
    "needsInput",
    "complete",
    "blocked",
  ]),
  detail: Schema.String,
  nextCheckAt: Schema.NullOr(IsoDateTime),
  revision: Schema.optionalKey(Schema.String),
});
export type KeepWorkingSnapshot = typeof KeepWorkingSnapshot.Type;

export class KeepWorkingError extends Schema.TaggedError<
  KeepWorkingError,
  { readonly brand: unique symbol }
>()("KeepWorkingError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {}
