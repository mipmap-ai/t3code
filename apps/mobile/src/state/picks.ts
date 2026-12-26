import { useAtomValue } from "@effect/atom-react";
import { createPicksEnvironmentAtoms } from "@t3tools/client-runtime/state/picks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  type PicksBatchSummary,
  type PicksBatchView,
  type PickViewChoice,
  PicksError,
} from "@t3tools/contracts/picks";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg, useMessages } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { connectionAtomRuntime } from "../connection/runtime";
import { useAssetUrlState } from "./assets";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironments } from "./environments";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";

export const picksEnvironment = createPicksEnvironmentAtoms(connectionAtomRuntime);

const isPicksError = Schema.is(PicksError);

export interface OpenPickBatch extends PicksBatchSummary {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}

const openPicksAtomFamily = Atom.family((environmentIdsKey: string) => {
  const environmentIds =
    environmentIdsKey.length === 0 ? [] : (environmentIdsKey.split("\0") as Array<EnvironmentId>);
  return Atom.make((get) =>
    environmentIds.map((environmentId) => get(picksEnvironment.list({ environmentId, input: {} }))),
  ).pipe(Atom.withLabel(`mobile-picks-list:${environmentIdsKey}`));
});

/**
 * Open pick batches across every connected environment, newest first.
 * An environment whose server has no picks answers with an error and lists nothing.
 */
export function useOpenPicks(): ReadonlyArray<OpenPickBatch> {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== null,
  );
  const key = connected.map((environment) => environment.environmentId).join("\0");
  const results = useAtomValue(openPicksAtomFamily(key));
  const all = connected.flatMap((environment, index) => {
    const result = results[index];
    const batches =
      result === undefined ? [] : (AsyncResult.getOrElse(result, () => null)?.batches ?? []);
    return batches.map((batch) => ({
      ...batch,
      environmentId: environment.environmentId,
      environmentLabel: environment.label,
    }));
  });
  return [...all].sort(
    (left, right) =>
      DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
  );
}

export function useOpenPicksCount(): number {
  return useOpenPicks().length;
}

export function usePickBatch(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  batchId: TurnItemId,
): {
  readonly view: PicksBatchView | null;
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly refresh: () => void;
} {
  const atom = picksEnvironment.get({
    environmentId,
    input: { threadId, batchId },
  });
  const query = useEnvironmentQuery(atom);
  return {
    view: query.data,
    isLoading: query.data === null && query.error === null,
    error: query.error,
    refresh: () => appAtomRegistry.refresh(atom),
  };
}

function formatPickCommandError(error: unknown, fallback: string): string {
  if (isPicksError(error)) return error.message;
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return fallback;
}

export function usePickBatchActions(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  batchId: TurnItemId,
) {
  const runAnswer = useAtomCommand(picksEnvironment.answer, { reportFailure: false });
  const runComplete = useAtomCommand(picksEnvironment.complete, { reportFailure: false });

  const saveAnswer = async (input: {
    readonly questionIndex: number;
    readonly choice?: PickViewChoice;
    readonly note?: string;
  }): Promise<string | null> => {
    const result = await runAnswer({
      environmentId,
      input: {
        threadId,
        batchId,
        questionIndex: input.questionIndex,
        ...(input.choice !== undefined ? { choice: input.choice } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
      },
    });
    if (result._tag === "Success") return null;
    const failure = squashAtomCommandFailure(result);
    return formatPickCommandError(failure, (await getMessages())(msg("Could not save pick.")));
  };

  const completeBatch = async (): Promise<string | null> => {
    const result = await runComplete({
      environmentId,
      input: { threadId, batchId },
    });
    if (result._tag === "Success") return null;
    const failure = squashAtomCommandFailure(result);
    return formatPickCommandError(failure, (await getMessages())(msg("Could not send picks.")));
  };

  return { saveAnswer, completeBatch };
}

/**
 * Deletes an open batch unanswered, after the owner confirms. The asking agent is told, and
 * continues without the picks, or asks what next when it marked them required.
 */
export function useDeletePickBatch(): (batch: OpenPickBatch) => void {
  const m = useMessages();
  const runDelete = useAtomCommand(picksEnvironment.delete, { label: "delete picks" });
  return (batch) =>
    Dialog.confirm({
      title: m(msg`Delete the picks "${{ title: batch.title }}"?`),
      message:
        batch.required === true
          ? m(
              msg(
                "The agent marked these picks required, so it will stop and ask you what to do next.",
              ),
            )
          : m(msg("The agent will be told and will continue without them.")),
      confirmText: m(msg("Delete")),
      destructive: true,
      onConfirm: () => {
        void runDelete({
          environmentId: batch.environmentId,
          input: { threadId: batch.threadId, batchId: batch.batchId },
        });
      },
    });
}

/** Whether this connection may delete the environment's batches. */
export function useCanDeletePicks(environmentId: EnvironmentId): boolean {
  return useAtomValue(picksEnvironment.delete.permissionAtom(environmentId));
}

export function usePickMediaUrl(
  environmentId: EnvironmentId,
  attachmentId: string,
  mimeType: string,
  retryRevision = 0,
) {
  return useAssetUrlState(
    environmentId,
    { _tag: "attachment", attachmentId, mimeType, disposition: "inline" },
    retryRevision === 0 ? undefined : String(retryRevision),
  );
}
