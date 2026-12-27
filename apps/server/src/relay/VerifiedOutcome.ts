import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { completionPolicyEnabled } from "../provider/completionPolicy.ts";

const revision = Schema.String.check(Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/));
export const WatchInput = Schema.Struct({
  revision,
  check: Schema.String.check(Schema.isPattern(/^[^\p{Cc}\p{Cf}]{1,64}$/u)),
  command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)),
});
const Watch = Schema.Struct({
  threadId: ThreadId,
  runId: RunId,
  revision,
  check: WatchInput.fields.check,
  commandHash: Schema.String,
  armedAt: Schema.Number,
});
type Watch = typeof Watch.Type;
const watches = Schema.fromJsonString(Schema.Array(Watch));
const decode = Schema.decodeEffect(watches);
const encode = Schema.encodeEffect(watches);
const key = "ultra-outcome-watches";

export const makeWatches = Effect.fnUntraced(function* (
  store: Pick<ServerSecretStore["Service"], "get" | "set">,
) {
  const lock = yield* Semaphore.make(1);
  const bytes = yield* store.get(key);
  let entries = Option.isSome(bytes) ? yield* decode(new TextDecoder().decode(bytes.value)) : [];
  const find = (threadId: ThreadId, runId: string) =>
    entries.find((entry) => entry.threadId === threadId && entry.runId === runId);
  const change = (threadId: ThreadId, watch?: Watch) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const next = entries.filter((entry) => entry.threadId !== threadId);
        if (watch) next.push(watch);
        yield* store.set(key, new TextEncoder().encode(yield* encode(next)));
        entries = next;
      }),
    );
  return { find, change };
});

export interface Outcome {
  readonly status: "passed" | "failed" | "blocked";
  readonly check: string;
  readonly detail: string;
}

type Evidence = Pick<
  Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
  | "threadId"
  | "runId"
  | "startedAt"
  | "status"
  | "input"
  | "output"
  | "exitCode"
  | "outputIndicatesFailure"
>;

// Codex records the login shell alongside the command. Only unwrap a single quoted script.
export function verifierCommand(input: string) {
  const command = input.trim();
  const wrapped = /^(?:\S*\/)?(?:ba|z|da|k)?sh\s+-l?c\s+(?:'([^']*)'|"([^"\x60$\\]*)")$/u.exec(
    command,
  );
  return (wrapped?.[1] ?? wrapped?.[2] ?? command).trim();
}

// Only the selected runner's final receipt counts. Never search assistant prose or shell input for a verdict.
export const resolveOutcome = Effect.fnUntraced(function* (
  watch: Watch,
  items: readonly Evidence[],
  hash: (command: string) => Effect.Effect<string>,
  runStatus: "completed" | "failed",
): Effect.fn.Return<Outcome> {
  for (const item of items.toReversed()) {
    if (
      item.threadId !== watch.threadId ||
      item.runId !== watch.runId ||
      (yield* hash(verifierCommand(item.input))) !== watch.commandHash
    )
      continue;
    if (!item.startedAt || DateTime.toEpochMillis(item.startedAt) < watch.armedAt) break;
    if (item.status !== "completed" && item.status !== "failed") break;
    const output = item.output?.trimEnd() ?? "";
    const line = output.slice(output.lastIndexOf("\n") + 1);
    const match = line && /^ULTRA_OUTCOME ([a-f0-9]+) (passed|failed) (.+)$/u.exec(line);
    if (!match || match[1] !== watch.revision) break;
    const status = match[2];
    // A watched command can pass even when the host withheld the reply.
    if (status === "passed" && runStatus === "failed" && (yield* completionPolicyEnabled)) {
      return { status: "blocked", check: watch.check, detail: "The run failed." };
    }
    if (
      (status === "passed" &&
        item.status === "completed" &&
        item.exitCode === 0 &&
        !item.outputIndicatesFailure) ||
      (status === "failed" && item.exitCode === 1)
    ) {
      return { status, check: watch.check, detail: watch.revision.slice(0, 8) + " · " + match[3] };
    }
    break;
  }
  return {
    status: "blocked",
    check: watch.check,
    detail: "No matching verification result for " + watch.revision.slice(0, 8) + ".",
  };
});
