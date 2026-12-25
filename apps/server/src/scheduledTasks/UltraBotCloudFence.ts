import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class CloudDispatchFenced extends Schema.TaggedError<CloudDispatchFenced>()(
  "CloudDispatchFenced",
  {
    kind: Schema.Literals(["lease_lost", "stale_sync", "ineligible"]),
    reason: Schema.String,
    shouldFailoverNack: Schema.optional(Schema.Boolean),
    ackOutcome: Schema.optional(Schema.Literals(["disabled", "skipped"])),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const isCloudDispatchFenced = Schema.is(CloudDispatchFenced);

export interface CloudDispatchFence {
  readonly dispatchId: string;
  readonly guardPreLaunch: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | CloudDispatchFenced, R>;
  readonly confirmExecutor: Effect.Effect<void, CloudDispatchFenced>;
  readonly verifyBeforeCommit: Effect.Effect<void, CloudDispatchFenced>;
  readonly verifyInsideAdmissionTx: Effect.Effect<void, CloudDispatchFenced>;
}
