import type { ThreadToolOverrides } from "@t3tools/contracts/agentTools";
import {
  EnvironmentId,
  GitRefName,
  ProjectId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2LinkOrigin,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { firstLineTitle } from "../mcp/firstLineTitle.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as AutoPlacement from "./AutoPlacement.ts";
import * as PeerForwarding from "./PeerForwarding.ts";

/** A machine that takes longer may still start the thread, so this only ends the wait for it. */
const LAUNCH_TIMEOUT = "1 minute";
const AUTO_LAUNCH_HISTORY_LIMIT = 2_000;

const StoredWorktreeStrategy = Schema.Struct({
  type: Schema.Literal("worktree"),
  baseRef: GitRefName,
  startFromOrigin: Schema.Literal(true),
  branch: Schema.optional(GitRefName),
  repositories: Schema.optional(Schema.Array(Schema.Struct({ path: TrimmedNonEmptyString }))),
});

const StoredLaunchOverrides = Schema.Struct({
  modelSelection: Schema.optional(ModelSelection),
  runtimeMode: Schema.optional(RuntimeMode),
  interactionMode: Schema.optional(ProviderInteractionMode),
  projectId: Schema.optional(ProjectId),
  workspaceStrategy: Schema.optional(StoredWorktreeStrategy),
});

export const StoredPlacement = Schema.Union([
  Schema.Literal("here"),
  Schema.Struct({
    environmentId: EnvironmentId,
    label: Schema.String,
    launch: StoredLaunchOverrides,
  }),
]);

const StoredPlacementJson = Schema.fromJsonString(StoredPlacement);
export const decodeStoredPlacement = Schema.decodeUnknownEffect(StoredPlacementJson);
export const encodeStoredPlacement = Schema.encodeUnknownEffect(StoredPlacementJson);

type Scope = McpInvocationContext.McpInvocationScope;
type LaunchInput = Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>;
type Launched = Tool.Success<typeof ProjectToolkit.tools.t3_thread_launch>;

/** A launch as it would start here, with all that its caller left out filled in. */
export interface ResolvedLaunch {
  readonly projectId: ProjectId;
  readonly strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
  readonly toolOverrides?: ThreadToolOverrides | undefined;
  readonly linkOrigin?: OrchestrationV2LinkOrigin | undefined;
}

/** Where a launch went, and what that machine was sent in place of the caller's own fields. */
export type Placement =
  | "here"
  | {
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly launch: Partial<LaunchInput>;
    };

/** A machine was sent the launch and did not confirm it, so the thread may be running there. */
export class LaunchUnconfirmedError extends Schema.TaggedError<LaunchUnconfirmedError>()(
  "LaunchUnconfirmedError",
  { environmentId: EnvironmentId, label: Schema.String, cause: OrchestratorMcpFailure },
) {
  override get message(): string {
    return `"${this.label}" may have started the thread, but did not confirm it.`;
  }
}

/** Launches threads on the linked machine with the most room, for work nobody placed. */
export class AutoLaunch extends Context.Service<
  AutoLaunch,
  {
    /**
     * `t3_thread_launch` with `environmentId: "auto"`. No `launched` means that the caller starts
     * the thread here. A retry with the same `clientRequestId` goes where the first attempt went.
     */
    readonly launch: (
      scope: Scope,
      input: LaunchInput,
      resolved: ResolvedLaunch & { readonly startedHere: boolean },
    ) => Effect.Effect<
      {
        readonly environment: { readonly environmentId: EnvironmentId; readonly label: string };
        readonly launched?: Launched;
      },
      OrchestratorMcpFailure
    >;
    /**
     * The launch behind it, for work that keeps its own `record` of where it went. Undefined
     * means that the caller starts the thread here.
     */
    readonly launchRecorded: <E>(
      scope: Scope,
      record: AutoPlacement.RequestRecord<Placement, E>,
      input: LaunchInput,
      resolved: ResolvedLaunch,
    ) => Effect.Effect<
      | {
          readonly environmentId: EnvironmentId;
          readonly label: string;
          readonly launched: Launched;
        }
      | undefined,
      LaunchUnconfirmedError | E
    >;
  }
>()("t3/peer/AutoLaunch") {}

/** The launch as work any machine could do. Undefined when it has to stay on this one. */
function asWork(input: LaunchInput, resolved: ResolvedLaunch): AutoPlacement.Work | undefined {
  const { projectId, strategy, modelSelection, runtimeMode, toolOverrides } = resolved;
  const work = { modelSelection, runtimeMode, toolOverrides };
  // What a link started here is not sent on, whatever the link's access.
  if (resolved.linkOrigin !== undefined) return undefined;
  // Uploads wait on the machine they were sent to.
  if (input.attachments !== undefined && input.attachments.length > 0) return undefined;
  if (input.scratch === true) return work;
  return strategy?.type === "worktree" &&
    // Any other base is whatever this checkout has.
    strategy.startFromOrigin === true &&
    strategy.repositories === undefined
    ? { ...work, projectId, baseRef: strategy.baseRef }
    : undefined;
}

/** Any other code is a refusal, which comes before anything starts. */
const mayHaveStarted = ({ code }: OrchestratorMcpFailure) => code === "orchestration_error";

const make = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const placement = yield* AutoPlacement.AutoPlacement;
  const sql = yield* SqlClient.SqlClient;
  const sqlLock = yield* KeyedLock.make<string>();

  const withRecord = <A, E, R>(
    scope: Scope,
    clientRequestId: string | undefined,
    use: (
      record: AutoPlacement.RequestRecord<Placement, OrchestratorMcpFailure>,
    ) => Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E | OrchestratorMcpFailure, R> => {
    if (clientRequestId === undefined) {
      return use({
        read: Effect.undefined,
        write: () => Effect.void,
      });
    }
    const callerIdentity = McpInvocationContext.stableRequestCallerIdentity(scope);
    const key = `${callerIdentity}\n${clientRequestId}`;
    return sqlLock.withLock(
      key,
      use({
        read: Effect.gen(function* () {
          const rows = yield* sql<{ readonly placement_json: string }>`
            SELECT placement_json FROM ultra_auto_launch_placements WHERE request_key = ${key}
          `.pipe(
            NodeSqliteClient.readOnly,
            Effect.tapError((cause) =>
              Effect.logWarning("auto-launch.placement-read-failed", { cause }),
            ),
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Could not read recorded launch placement.",
                }),
            ),
          );
          const row = rows[0];
          if (row === undefined) return undefined;
          return yield* decodeStoredPlacement(row.placement_json).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("auto-launch.placement-decode-failed", { cause }),
            ),
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Could not decode recorded launch placement.",
                }),
            ),
          );
        }),
        write: Effect.fn("AutoLaunch.writePlacement")(function* (chosen) {
          const encoded = yield* encodeStoredPlacement(chosen).pipe(
            Effect.tapError((cause) =>
              Effect.logWarning("auto-launch.placement-encode-failed", { cause }),
            ),
            Effect.mapError(
              () =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "Could not encode recorded launch placement.",
                }),
            ),
          );
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* sql`
                  INSERT INTO ultra_auto_launch_placements (request_key, placement_json, created_at)
                  VALUES (${key}, ${encoded}, ${nowIso})
                  ON CONFLICT (request_key) DO UPDATE SET
                    placement_json = excluded.placement_json,
                    created_at = excluded.created_at
                `;
                yield* sql`
                  DELETE FROM ultra_auto_launch_placements
                  WHERE request_key <> ${key}
                    AND rowid NOT IN (
                      SELECT rowid FROM ultra_auto_launch_placements
                      ORDER BY rowid DESC
                      LIMIT ${AUTO_LAUNCH_HISTORY_LIMIT}
                    )
                `;
              }),
            )
            .pipe(
              Effect.tapError((cause) =>
                Effect.logWarning("auto-launch.placement-write-failed", { cause }),
              ),
              Effect.mapError(
                () =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: "Could not record launch placement.",
                  }),
              ),
            );
        }),
      }),
    );
  };

  const send = Effect.fn("AutoLaunch.send")(function* (
    scope: Scope,
    input: LaunchInput,
    { environmentId, label, launch: changed }: Exclude<Placement, "here">,
  ) {
    // Use the stable caller identity so retries after a provider session replacement send the
    // same forwarded clientRequestId to the chosen machine.
    const stableScope: Scope = {
      ...scope,
      requestNamespace: McpInvocationContext.stableRequestCallerIdentity(scope),
    };
    const launched = yield* forwarding
      .call(stableScope, ProjectToolkit.tools.t3_thread_launch, environmentId, {
        ...input,
        ...changed,
      })
      .pipe(
        Effect.timeoutOrElse({
          duration: LAUNCH_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "It took too long to answer.",
              }),
            ),
        }),
      );
    return { environmentId, label, launched };
  });

  const launchRecorded = Effect.fn("AutoLaunch.launchRecorded")(function* <E>(
    scope: Scope,
    record: AutoPlacement.RequestRecord<Placement, E>,
    input: LaunchInput,
    resolved: ResolvedLaunch,
  ) {
    const before = yield* record.read;
    if (before === "here") return undefined;
    if (before !== undefined) {
      return yield* send(scope, input, before).pipe(
        Effect.mapError((cause) => new LaunchUnconfirmedError({ ...before, cause })),
      );
    }
    const work = asWork(input, resolved);
    const destination = work && (yield* placement.choose(scope, work));
    if (destination === undefined) {
      yield* record.write("here");
      return undefined;
    }
    const { environmentId, label, modelSelection, projectId, baseRef } = destination;
    const branch = resolved.strategy?.branch;
    const placed = {
      environmentId,
      label,
      launch: {
        modelSelection,
        runtimeMode: resolved.runtimeMode,
        interactionMode: resolved.interactionMode,
        ...(baseRef === undefined
          ? {}
          : {
              projectId,
              workspaceStrategy: {
                type: "worktree" as const,
                baseRef: GitRefName.make(baseRef),
                startFromOrigin: true,
                // Keep single-repo launches scoped to this repo even if the remote project tracks others.
                repositories: [],
                ...(branch === undefined ? {} : { branch }),
              },
            }),
      },
    };
    // Written before the call, so a retry after a lost answer or a crash finds the same machine.
    yield* record.write(placed);
    const sent = yield* Effect.result(send(scope, input, placed));
    if (Result.isSuccess(sent)) return sent.success;
    if (mayHaveStarted(sent.failure)) {
      return yield* new LaunchUnconfirmedError({ environmentId, label, cause: sent.failure });
    }
    yield* Effect.logDebug("auto-launch.refused", { environmentId, code: sent.failure.code });
    yield* record.write("here");
    return undefined;
  });

  const launch: AutoLaunch["Service"]["launch"] = Effect.fn("AutoLaunch.launch")(function* (
    scope,
    input,
    { startedHere, ...resolved },
  ) {
    const { label } = yield* environment.getDescriptor;
    const here = { environment: { environmentId: scope.environmentId, label } };
    if (startedHere) return here;
    if (input.scratch !== true && resolved.strategy?.type !== "worktree") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          'environmentId "auto" needs a new worktree, which any machine can make: pass workspaceStrategy {type: "worktree"}. Omit environmentId to start in this checkout. No thread was created.',
      });
    }
    const elsewhere = yield* withRecord(scope, input.clientRequestId, (record) =>
      launchRecorded(scope, record, input, resolved),
    ).pipe(
      Effect.catchTags({
        LaunchUnconfirmedError: (error) =>
          Effect.fail(
            new OrchestratorMcpFailure({
              code: error.cause.code,
              message: `${error.message} ${error.cause.message} ${
                input.clientRequestId === undefined
                  ? `Before launching again, look for it with t3_thread_list and environmentId ${error.environmentId}.`
                  : "Retry with the same clientRequestId: it goes to the same machine and starts nothing twice."
              }`,
            }),
          ),
      }),
    );
    if (elsewhere === undefined) return here;
    const { environmentId, launched } = elsewhere;
    const there = { environmentId, label: elsewhere.label };
    return {
      environment: there,
      launched: {
        ...launched,
        // Rebuilt, as that machine cannot know what kind of link the caller here can open.
        link: McpInvocationContext.threadLinkFor(
          { environmentId, client: scope.client },
          launched.threadId,
          firstLineTitle(input.title),
        ),
        environment: there,
      },
    };
  });

  return AutoLaunch.of({ launch, launchRecorded });
});

export const layer = Layer.effect(AutoLaunch, make);
