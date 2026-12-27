import type { KeepWorkingSnapshot } from "@t3tools/contracts/keepWorking";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentConnection } from "./environmentSessions.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  environmentConnectionAtom,
} from "./runtime.ts";

export function createKeepWorkingAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const read = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:thread:keep-working",
    tag: WS_METHODS.keepWorkingGet,
    staleTimeMs: 0,
    refreshIntervalMs: 10_000,
    idleTtlMs: 0,
  });
  const views = new WeakMap<ReturnType<typeof read>, ReturnType<typeof read>>();
  const keepWorking: typeof read = (target, mountScope) => {
    const query = read(target, mountScope);
    const existing = views.get(query);
    if (existing) return existing;
    const connection = environmentConnectionAtom(runtime, target.environmentId);
    const view = Atom.transform(query, (get) => {
      const result = get(query);
      const current = AsyncResult.getOrElse(get(connection), () => null);
      if (result._tag !== "Success") return { confirmed: null, result };

      // Both polling and reconnect retain a waiting success. Only a poll has
      // a settled answer from this same connection.
      const previous = Option.getOrUndefined(
        get.self<{ confirmed: EnvironmentConnection | null }>(),
      );
      if (
        current === null ||
        current[0].phase !== "connected" ||
        Option.isNone(current[1]) ||
        (result.waiting && previous?.confirmed !== current)
      ) {
        return { confirmed: null, result: AsyncResult.initial(true) };
      }
      return { confirmed: current, result };
    }).pipe(Atom.map(({ result }) => result));
    views.set(query, view);
    return view;
  };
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
