import {
  AuthSettingsWriteScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { runAtomCommand, type AtomCommand } from "./state/runtime.ts";

type MachineSettings = Pick<ServerConfig, "settings">;
type MachineDescriptor = Pick<ServerConfig, "environment">;

/**
 * Whether Auto leaves this machine alone. The machine's own setting wins; `excludedHere`, the
 * exclusion a client keeps to itself, counts while nobody has chosen there or its server is older.
 */
export function isNeverAuto(
  config: MachineSettings | null | undefined,
  excludedHere: boolean,
): boolean {
  return config?.settings.neverAuto ?? excludedHere;
}

/** `isNeverAuto` for every machine with a known config or an exclusion of this client's own. */
export function neverAutoEnvironments(
  configs: ReadonlyMap<EnvironmentId, MachineSettings>,
  excludedHere: Iterable<EnvironmentId>,
): ReadonlySet<EnvironmentId> {
  const own = new Set(excludedHere);
  return new Set(
    [...own, ...configs.keys()].filter((id) => isNeverAuto(configs.get(id), own.has(id))),
  );
}

function storesNeverAuto(config: MachineDescriptor): boolean {
  return config.environment.capabilities.neverAuto === true;
}

/**
 * Where a change of Never auto is saved, or what keeps this client from making one. A machine
 * this client has never reached could be either kind, so it has to connect first.
 */
export function neverAutoSaveTarget(input: {
  readonly config: (MachineDescriptor & MachineSettings) | null;
  readonly connected: boolean;
  readonly canWriteSettings: boolean;
  readonly excludedHere: boolean;
}): "machine" | "client" | "disconnected" | "forbidden" {
  const { config } = input;
  if (config !== null && !storesNeverAuto(config)) return "client";
  if (config === null || !input.connected) return "disconnected";
  if (input.canWriteSettings) return "machine";
  // Nobody chose on the machine, so what applies is this client's own exclusion, its to lift.
  return config.settings.neverAuto === null && input.excludedHere ? "client" : "forbidden";
}

/** A choice sent to a machine, with the settings it was made over. */
export interface SentNeverAuto<Choice> {
  readonly choice: Choice;
  readonly over: ServerConfig["settings"] | undefined;
  readonly saved: boolean;
}

/**
 * The sent choice for as long as it stands in for the machine's setting: until the save is
 * answered and the config that carries it has arrived, in whichever order.
 */
export function pendingNeverAuto<Choice>(
  sent: SentNeverAuto<Choice> | null,
  config: MachineSettings | null,
): Choice | null {
  return sent !== null && (!sent.saved || sent.over === config?.settings) ? sent.choice : null;
}

/**
 * Hands the exclusions a client kept to itself to the machines, where nobody has chosen yet.
 * Each connection gets one attempt, so a write that fails waits for the next one.
 */
export function startNeverAutoMigration<A, E>(
  registry: AtomRegistry.AtomRegistry,
  client: {
    /** Empty until the client's own settings have loaded. */
    readonly excludedHereAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
    readonly serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, ServerConfig>>;
    readonly initialConfigValueAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<ServerConfig | null>;
    readonly sessionStateAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>;
    readonly updateSettings: AtomCommand<
      {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly patch: { readonly neverAuto: true } };
      },
      A,
      E
    >;
  },
): () => void {
  const unchosen = (config: ServerConfig | null | undefined) =>
    config != null && storesNeverAuto(config) && config.settings.neverAuto === null;
  const dueAtom = Atom.make((get) =>
    get(client.excludedHereAtom).flatMap((environmentId) => {
      if (!unchosen(get(client.serverConfigsAtom).get(environmentId))) return [];
      // That value can predate a reconnect, so what this connection opened with has to agree.
      const opened = get(client.initialConfigValueAtom(environmentId));
      if (opened === null || !unchosen(opened)) return [];
      const session = get(client.sessionStateAtom(environmentId));
      return AsyncResult.isSuccess(session) &&
        sessionGrantsScope(session.value, AuthSettingsWriteScope)
        ? [{ environmentId, opened }]
        : [];
    }),
  ).pipe(Atom.withLabel("never-auto-migration"));
  const attempted = new WeakSet<ServerConfig>();
  return registry.subscribe(
    dueAtom,
    (due) => {
      for (const { environmentId, opened } of due) {
        if (attempted.has(opened)) continue;
        attempted.add(opened);
        void runAtomCommand(
          registry,
          client.updateSettings,
          { environmentId, input: { patch: { neverAuto: true } } },
          { reportFailure: false },
        );
      }
    },
    { immediate: true },
  );
}
