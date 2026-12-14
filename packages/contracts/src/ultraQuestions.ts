import * as Schema from "effect/Schema";
import { RuntimeRequestId, ThreadId } from "./baseSchemas.ts";

export const UltraQuestionLookup = Schema.Struct({
  threadId: ThreadId,
  requestId: RuntimeRequestId,
});
export type UltraQuestionLookup = typeof UltraQuestionLookup.Type;

const Source = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  question: Schema.String,
  requestId: RuntimeRequestId,
});
export const UltraQuestionContext = Schema.Struct({
  decisions: Schema.Array(
    Schema.Struct({ ...Source.fields, answer: Schema.String, exact: Schema.Boolean }),
  ),
  pending: Schema.Array(Source),
  waiting: Schema.Array(Schema.Struct({ threadId: ThreadId, title: Schema.String })),
});
export type UltraQuestionContext = typeof UltraQuestionContext.Type;
