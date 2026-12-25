import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { WebhookTriggerResult } from "./ScheduledTaskService.ts";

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

/** What a cloud dispatch learns from delivering a webhook, beyond what an HTTP caller is told. */
export type CloudWebhookTriggerResult =
  | WebhookTriggerResult
  | { readonly _tag: "busy" }
  | { readonly _tag: "dispatch_skipped"; readonly reason: string }
  | { readonly _tag: "dispatch_failed"; readonly error: string }
  | { readonly _tag: "fenced"; readonly fence: CloudDispatchFenced };
