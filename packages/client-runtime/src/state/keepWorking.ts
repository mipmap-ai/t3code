import { type KeepWorkingSnapshot, WS_METHODS } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";
import { type M, msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand, createEnvironmentRpcQueryAtomFamily } from "./runtime.ts";

export function createKeepWorkingAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const keepWorking = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:thread:keep-working",
    tag: WS_METHODS.keepWorkingGet,
    staleTimeMs: 0,
    refreshIntervalMs: 10_000,
    idleTtlMs: 0,
  });
  const setKeepWorking = createEnvironmentRpcCommand(runtime, {
    label: "environment-command:thread:keep-working",
    tag: WS_METHODS.keepWorkingSet,
    concurrency: {
      mode: "serial",
      key: ({ environmentId, input }) => JSON.stringify([environmentId, input.threadId]),
    },
    onSettled: ({ environmentId, input }, registry) =>
      Effect.sync(() =>
        registry.refresh(keepWorking({ environmentId, input: { threadId: input.threadId } })),
      ),
  });
  return { keepWorking, setKeepWorking };
}

const labels = {
  off: msg("Automatically continue unfinished work. Extra model calls may cost more."),
  queued: msg("Queued"),
  working: msg("Working"),
  waiting: msg("Waiting"),
  needsInput: msg("Needs you"),
  complete: msg("Complete"),
  blocked: msg("Blocked"),
} satisfies Record<KeepWorkingSnapshot["status"], string>;

export function keepWorkingDescription(snapshot: KeepWorkingSnapshot, resolve: M): string {
  const time = snapshot.nextCheckAt === null ? Option.none() : DateTime.make(snapshot.nextCheckAt);
  const nextCheck = Option.isSome(time)
    ? resolve(
        msg`Next check ${{ time: DateTime.toDateUtc(time.value).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" }) }}`,
      )
    : null;
  return [resolve(labels[snapshot.status]), snapshot.detail, nextCheck].filter(Boolean).join(" · ");
}
