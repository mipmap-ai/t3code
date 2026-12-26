import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { getMessages, msg } from "gt-react";
import { useContext } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { type NewThreadHandler, useNewThreadHandler } from "./useHandleNewThread";

async function reportScratchFailure(error: unknown, title?: string) {
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title: title ?? m(msg("Could not start without a project")),
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

type ScratchEnvironment = Pick<EnvironmentPresentation, "connection" | "serverConfig"> & {
  readonly environmentId: EnvironmentId;
};

type OpenedScratchProject =
  | { readonly project: EnvironmentProject }
  | { readonly project: null; readonly reportFailure: (title?: string) => Promise<void> };

export function createScratchProjectActions(input: {
  readonly environments: () => Iterable<ScratchEnvironment>;
  readonly primaryEnvironmentId: () => EnvironmentId | null;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly handleNewThread: NewThreadHandler;
}) {
  const scratchWorkspaceRootFor = (environmentId: EnvironmentId | null): string | null => {
    let environment: ScratchEnvironment | undefined;
    for (const entry of input.environments()) {
      if (entry.environmentId === environmentId) environment = entry;
    }
    return availableScratchWorkspaceRoot(environment?.connection.phase, environment?.serverConfig);
  };

  // The primary (local) environment wins; `fallback` only applies when it offers no scratch root.
  const scratchEnvironmentId = (fallback: EnvironmentId | null): EnvironmentId | null => {
    const primary = input.primaryEnvironmentId();
    if (primary !== null && scratchWorkspaceRootFor(primary) !== null) return primary;
    if (fallback !== null && scratchWorkspaceRootFor(fallback) !== null) return fallback;
    const offering = [...input.environments()].filter(
      (entry) => scratchWorkspaceRootFor(entry.environmentId) !== null,
    );
    return offering.length === 1 ? (offering[0]?.environmentId ?? null) : null;
  };

  /** Leaves telling the user why it could not open to the caller, who may have another machine. */
  const tryOpenScratchProject = async (
    environmentId: EnvironmentId,
    signal?: AbortSignal,
  ): Promise<OpenedScratchProject> => {
    const command = projectEnvironment.openScratch;
    const result = await runAtomCommand(
      input.registry,
      command,
      { environmentId, input: {} },
      { label: command.label, reportFailure: false, reportDefect: true, signal },
    );
    if (result._tag === "Success") return { project: result.value };
    const m = await getMessages();
    // Without the signal, an interruption means the machine's connection closed.
    const error = signal?.aborted
      ? new Error(m(msg("Connection timed out")))
      : isAtomCommandInterrupted(result)
        ? new Error(m(msg("The environment is not connected.")))
        : squashAtomCommandFailure(result);
    return { project: null, reportFailure: (title) => reportScratchFailure(error, title) };
  };

  /** Null once the user has been told why it could not open. */
  const openScratchProject = async (environmentId: EnvironmentId, failureTitle?: string) => {
    const opened = await tryOpenScratchProject(environmentId);
    if (opened.project === null) await opened.reportFailure(failureTitle);
    return opened.project;
  };

  const startScratchThread = async (environmentId: EnvironmentId) => {
    const project = await openScratchProject(environmentId);
    if (project) {
      await input
        .handleNewThread(scopeProjectRef(project.environmentId, project.id))
        .catch((error: unknown) => reportScratchFailure(error));
    }
  };

  return {
    scratchWorkspaceRootFor,
    scratchEnvironmentId,
    tryOpenScratchProject,
    openScratchProject,
    startScratchThread,
  };
}

export function useScratchProject() {
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const registry = useContext(RegistryContext);
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    environments: () => environments,
    primaryEnvironmentId: () => primaryEnvironmentId,
    registry,
    handleNewThread,
  });
}
