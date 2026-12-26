import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  type UltraDashboardSnapshot,
  type UltraDiagnosticEvent,
  type UltraDiagnosticsExport,
  type UltraHostResourceHistory,
  type UltraHostResourceHistoryInput,
  type UltraManagementEnrollInput,
  type UltraManagementEnrollment,
  type UltraManagementEnrollmentList,
  UltraManagementError,
  type UltraRestartRequest,
  type UltraRestartState,
  UltraSupervisorStatus,
  type UltraUpdatesStatus,
} from "@t3tools/contracts/ultraServerDashboard";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeProcess from "node:process";
import * as NodeOS from "node:os";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as TraceDiagnostics from "../diagnostics/TraceDiagnostics.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ServerRestart } from "../persistence/DatabaseStorage.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  HOST_HISTORY_SAMPLE_INTERVAL_MS,
  HostResourceRing,
  parseDarwinSwapUsage,
  parseLinuxMeminfoSwap,
  type Swap,
  toSample,
} from "./HostResourceHistory.ts";
import {
  addEnrollment,
  enrollmentPaths,
  isTrustedSupervisorReport,
  prune,
  readEnrollmentFile,
  toPublic,
  verifyEnrollmentProof,
  writeEnrollmentFile,
} from "./ManagementEnrollment.ts";
import { makeRestartCoordinator } from "./RestartCoordinator.ts";
import { MAX_EVENTS, makeSanitizer } from "./sanitize.ts";

const IDLE_POLL = "15 seconds";
const rowKey = (entry: { readonly id: string; readonly expiresAt: number }) =>
  `${entry.id}:${entry.expiresAt}`;
const sameRows = (
  left: ReadonlyArray<{ readonly id: string; readonly expiresAt: number }>,
  right: ReadonlyArray<{ readonly id: string; readonly expiresAt: number }>,
) =>
  left.length === right.length &&
  left.every((entry, index) => rowKey(entry) === rowKey(right[index]!));
const isManagementError = Schema.is(UltraManagementError);
const decodeSupervisorStatus = Schema.decodeUnknownEffect(
  Schema.fromJsonString(UltraSupervisorStatus),
);

export class UltraDashboard extends Context.Service<
  UltraDashboard,
  {
    readonly snapshot: (sessionId: AuthSessionId) => Effect.Effect<UltraDashboardSnapshot>;
    readonly history: (
      input: UltraHostResourceHistoryInput,
    ) => Effect.Effect<UltraHostResourceHistory>;
    readonly exportDiagnostics: Effect.Effect<UltraDiagnosticsExport>;
    readonly scheduleRestart: (request: UltraRestartRequest) => Effect.Effect<UltraRestartState>;
    readonly cancelRestart: Effect.Effect<UltraRestartState>;
    readonly enroll: (
      input: UltraManagementEnrollInput,
      sessionId: AuthSessionId,
    ) => Effect.Effect<UltraManagementEnrollment, UltraManagementError>;
    readonly listEnrollments: (
      sessionId: AuthSessionId,
    ) => Effect.Effect<UltraManagementEnrollmentList, UltraManagementError>;
    readonly revokeEnrollment: (
      enrollmentId: string,
    ) => Effect.Effect<{ readonly revoked: boolean }, UltraManagementError>;
  }
>()("t3/ultraDashboard/UltraDashboard") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const hostResources = yield* HostResources.HostResources;
  const settings = yield* ServerSettingsService;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serverRestart = yield* ServerRestart;
  const traceDiagnostics = yield* TraceDiagnostics.TraceDiagnostics;
  const random = yield* SecureRandom.SecureRandom;
  const environmentId = yield* environment.getEnvironmentId;
  const paths = enrollmentPaths(config.stateDir);
  const startedAt = Math.round((yield* Clock.currentTimeMillis) - NodeProcess.uptime() * 1000);
  const provideFs = Effect.provideService(FileSystem.FileSystem, fs);

  const ring = new HostResourceRing();
  const swapRef = yield* Ref.make<Swap | null>(null);
  const lagRef = yield* Ref.make<number | null>(null);
  const events: Array<UltraDiagnosticEvent> = [];
  const seenProofs = new Map<string, number>();
  const enrollmentLock = yield* Semaphore.make(1);

  const record = (kind: string, summary: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((at) => {
        events.push({ at, kind, summary });
        if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
      }),
    );

  // Responsiveness: the worst event-loop delay in each half minute.
  const lagMonitor = NodePerfHooks.monitorEventLoopDelay({ resolution: 20 });
  lagMonitor.enable();
  yield* Effect.addFinalizer(() => Effect.sync(() => lagMonitor.disable()));
  yield* Effect.sync(() => {
    const max = lagMonitor.max / 1e6;
    lagMonitor.reset();
    return Number.isFinite(max) && max > 0 ? Math.round(max * 10) / 10 : null;
  }).pipe(
    Effect.flatMap((lag) => Ref.set(lagRef, lag)),
    Effect.repeat(Schedule.spaced("30 seconds")),
    Effect.delay("30 seconds"),
    Effect.forkScoped,
  );

  const readSwap = Effect.gen(function* () {
    if (NodeProcess.platform === "linux") {
      return parseLinuxMeminfoSwap(yield* fs.readFileString("/proc/meminfo"));
    }
    if (NodeProcess.platform === "darwin") {
      const output = yield* spawner.string(
        ChildProcess.make("/usr/sbin/sysctl", ["-n", "vm.swapusage"], {
          stdin: "ignore",
          stderr: "ignore",
        }),
      );
      return parseDarwinSwapUsage(output);
    }
    return null;
  }).pipe(
    Effect.timeout("2 seconds"),
    Effect.orElseSucceed(() => null),
  );

  yield* Effect.gen(function* () {
    const swap = yield* readSwap;
    yield* Ref.set(swapRef, swap);
    const resources = yield* hostResources.read;
    ring.push(toSample({ resources, swap, eventLoopLagMs: yield* Ref.get(lagRef) }));
  }).pipe(Effect.repeat(Schedule.spaced(HOST_HISTORY_SAMPLE_INTERVAL_MS)), Effect.forkScoped);

  // Same idle rule as the Mac host supervisor: no live run, effect, workflow or open request.
  const activeWork = Effect.gen(function* () {
    const rows = yield* sql<{ readonly runs: number; readonly other: number }>`
      SELECT
        (SELECT COUNT(*) FROM orchestration_v2_projection_runs
          WHERE status NOT IN ('completed','cancelled','failed','interrupted','rolled_back')) AS runs,
        (SELECT COUNT(*) FROM orchestration_v2_effect_outbox
          WHERE status NOT IN ('succeeded','failed','cancelled'))
        + (SELECT COUNT(*) FROM workflow_runs WHERE ended_at IS NULL)
        + (SELECT COUNT(*) FROM orchestration_v2_projection_runtime_requests
          WHERE resolved_at IS NULL AND status NOT IN ('resolved','expired','cancelled')) AS other
    `;
    const row = rows[0];
    return row === undefined ? null : { runs: Number(row.runs), other: Number(row.other) };
  }).pipe(Effect.orElseSucceed(() => null));

  const readSupervisor = Effect.gen(function* () {
    const status = yield* decodeSupervisorStatus(yield* fs.readFileString(paths.supervisorStatus));
    const now = yield* Clock.currentTimeMillis;
    return isTrustedSupervisorReport(status, { environmentId, pid: NodeProcess.pid, now })
      ? status
      : null;
  }).pipe(Effect.orElseSucceed(() => null));

  // Only the launcher that started this process can start it again. A host supervisor restarts
  // the backend through its own route instead, so this never signals the process itself.
  const restart = yield* makeRestartCoordinator({
    restart: serverRestart,
    activeWork,
    record: (summary) => record("restart", summary),
  });
  yield* restart.idleCheck.pipe(Effect.repeat(Schedule.spaced(IDLE_POLL)), Effect.forkScoped);

  const activeSessionIds = auth.listSessions().pipe(
    Effect.map((sessions) => new Set<string>(sessions.map((session) => session.sessionId))),
    Effect.orElseSucceed(() => null),
  );

  const storageError = () =>
    new UltraManagementError({ reason: "storage", message: "Could not save device access." });

  // Read, drop revoked or expired rows, apply a change and write back, one writer at a time.
  const updateEnrollments = <A>(
    change: (
      entries: ReturnType<typeof prune>,
      now: number,
    ) => { readonly entries: ReturnType<typeof prune>; readonly result: A } | UltraManagementError,
  ) =>
    enrollmentLock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const stored = yield* provideFs(readEnrollmentFile(paths.enrollments, environmentId));
        const entries = prune(stored, yield* activeSessionIds, now);
        const outcome = change(entries, now);
        if (isManagementError(outcome)) return yield* outcome;
        if (!sameRows(stored, outcome.entries)) {
          yield* writeEnrollmentFile({
            dir: paths.dir,
            path: paths.enrollments,
            environmentId,
            entries: outcome.entries,
            nowMs: now,
          }).pipe(
            provideFs,
            Effect.provideService(SecureRandom.SecureRandom, random),
            Effect.mapError(storageError),
          );
        }
        return outcome.result;
      }),
    );

  // Revoking a device's session removes its recovery key within minutes even if no one asks.
  yield* updateEnrollments((entries) => ({ entries, result: undefined })).pipe(
    Effect.ignore,
    Effect.repeat(Schedule.spaced("5 minutes")),
    Effect.forkScoped,
  );

  const enroll = (input: UltraManagementEnrollInput, sessionId: AuthSessionId) =>
    random.uuidV4().pipe(
      Effect.flatMap((id) =>
        updateEnrollments((entries, now) => {
          const proof = verifyEnrollmentProof({
            enroll: input,
            environmentId,
            nowMs: now,
            seen: seenProofs,
          });
          if (isManagementError(proof)) return proof;
          const next = addEnrollment({
            entries,
            enroll: input,
            thumbprint: proof.thumbprint,
            sessionId,
            nowMs: now,
            id,
          });
          if (isManagementError(next)) return next;
          return { entries: next, result: toPublic(next[next.length - 1]!, sessionId) };
        }),
      ),
      Effect.tap((enrollment) =>
        record(
          "management",
          `Device enrolled for recovery (${enrollment.thumbprint.slice(0, 8)}).`,
        ),
      ),
      Effect.withSpan("UltraDashboard.enroll"),
    );

  const listEnrollments = (sessionId: AuthSessionId) =>
    updateEnrollments((entries) => ({
      entries,
      result: { enrollments: entries.map((entry) => toPublic(entry, sessionId)) },
    }));

  const revokeEnrollment = (enrollmentId: string) =>
    updateEnrollments((entries) => {
      const next = entries.filter((entry) => entry.id !== enrollmentId);
      return { entries: next, result: { revoked: next.length !== entries.length } };
    }).pipe(Effect.withSpan("UltraDashboard.revokeEnrollment"));

  const updatesStatus = (supervisor: UltraSupervisorStatus | null): UltraUpdatesStatus =>
    supervisor === null
      ? {
          source: "none",
          paused: null,
          currentRevision: null,
          previousRevision: null,
          rollbackCompatible: null,
          pendingRevision: null,
          blockedReason: null,
          lastCheckedAt: null,
        }
      : { source: "supervisor", ...supervisor.updates };

  const snapshot = Effect.fn("UltraDashboard.snapshot")(function* (sessionId: AuthSessionId) {
    const [resources, pressure, supervisor, restartState, swap, lag] = yield* Effect.all([
      hostResources.read,
      hostResources.readPressure,
      readSupervisor,
      restart.state,
      Ref.get(swapRef),
      Ref.get(lagRef),
    ]);
    const mode = yield* settings.getSettings.pipe(
      Effect.map((value) => value.autopilotMode),
      Effect.orElseSucceed(() => null),
    );
    const enrollments = prune(
      yield* provideFs(readEnrollmentFile(paths.enrollments, environmentId)),
      null,
      yield* Clock.currentTimeMillis,
    );
    return {
      environmentId,
      readAt: yield* Clock.currentTimeMillis,
      server: {
        version: packageJson.version,
        startedAt,
        pid: NodeProcess.pid,
        platform: NodeProcess.platform,
        arch: NodeProcess.arch,
        mode: config.mode,
        eventLoopLagMs: lag,
      },
      resources,
      swap,
      pressure,
      // `resources` carries the host's pressure in every mode. Clients word these two as Autopilot
      // holding turns back, which it never does while off.
      autopilot:
        resources.autopilot === undefined || mode === null
          ? null
          : {
              mode,
              ...resources.autopilot,
              ...(mode === "off" ? { constrained: false, critical: false } : {}),
            },
      restart: restartState,
      management: {
        supervised: supervisor !== null,
        lastReport: supervisor,
        enrolledDevices: enrollments.length,
        callerEnrolled: enrollments.some((entry) => entry.sessionId === sessionId),
      },
      updates: updatesStatus(supervisor),
    } satisfies UltraDashboardSnapshot;
  });

  const history = (input: UltraHostResourceHistoryInput) =>
    Clock.currentTimeMillis.pipe(Effect.map((now) => ring.read(input, now)));

  const exportDiagnostics = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const descriptor = yield* environment.getDescriptor;
    const sanitizer = makeSanitizer({
      homeDir: NodeOS.homedir(),
      hostNames: [descriptor.label, NodeOS.hostname()],
    });
    const traces = yield* traceDiagnostics
      .read({
        traceFilePath: config.serverTracePath,
        maxFiles: config.traceMaxFiles,
      })
      .pipe(Effect.option);
    const recentErrors: Array<UltraDiagnosticEvent> =
      traces._tag === "Some"
        ? [
            ...traces.value.latestFailures.map((failure) => ({
              at: failure.endedAt.epochMilliseconds,
              kind: failure.name,
              summary: failure.cause,
            })),
            ...traces.value.latestWarningAndErrorLogs.map((log) => ({
              at: log.seenAt.epochMilliseconds,
              kind: `${log.level}:${log.spanName}`,
              summary: log.message,
            })),
          ].toSorted((left, right) => left.at - right.at)
        : [];
    const supervisor = yield* readSupervisor;
    const result: UltraDiagnosticsExport = {
      generatedAt: now,
      server: {
        version: packageJson.version,
        startedAt,
        platform: NodeProcess.platform,
        arch: NodeProcess.arch,
        mode: config.mode,
      },
      recentErrors: sanitizer.events(recentErrors),
      restarts: sanitizer.events(events),
      supervisorEvents: sanitizer.events(supervisor?.recentEvents ?? []),
      updates: updatesStatus(supervisor),
      resources: ring.read({ windowMs: 60 * 60 * 1000 }, now).samples,
      redactions: 0,
    };
    return { ...result, redactions: sanitizer.redactions() };
  }).pipe(Effect.withSpan("UltraDashboard.exportDiagnostics"));

  return UltraDashboard.of({
    snapshot,
    history,
    exportDiagnostics,
    scheduleRestart: restart.schedule,
    cancelRestart: restart.cancel,
    enroll,
    listEnrollments,
    revokeEnrollment,
  });
});

export const layer = Layer.effect(UltraDashboard, make);
