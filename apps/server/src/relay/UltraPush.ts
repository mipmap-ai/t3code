import * as NodeOS from "node:os";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Digest from "effect/crypto/Digest";
import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  type EnvironmentId,
  type OrchestrationV2DomainEvent,
  type ThreadId,
} from "@t3tools/contracts";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { Clock, Context, Effect, Layer, Option, Schema, Semaphore, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { EnvironmentAuth, type AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { ServerSecretStore, type SecretStoreError } from "../auth/ServerSecretStore.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { isSnoozed } from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";

const Config = Schema.Struct({
  endpoint: Schema.String.check(Schema.isPattern(/^https:\/\/[A-Za-z0-9.-]+\/v1\/push$/)),
  secret: Schema.String.check(Schema.isPattern(/^[!-~]{16,512}$/)),
});

const decodeConfig = Schema.decodeEffect(Schema.fromJsonString(Config));
export const loadConfig = (path: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const before = yield* fs.lstat(path);
      if (before.type !== "File") return null;
      const file = yield* fs.open(path);
      const info = yield* file.stat;
      if (
        info.type !== "File" ||
        Option.isNone(info.uid) ||
        info.uid.value !== process.getuid?.() ||
        (info.mode & 0o077) !== 0 ||
        Number(info.size) > 4096 ||
        info.dev !== before.dev ||
        Option.getOrUndefined(info.ino) !== Option.getOrUndefined(before.ino)
      )
        return null;
      const bytes = yield* file.readAlloc(4096);
      if (Option.isNone(bytes)) return null;
      return yield* decodeConfig(new TextDecoder().decode(bytes.value));
    }),
  ).pipe(Effect.orElseSucceed(() => null));

export const Registration = Schema.Struct({
  platform: Schema.Literals(["ios", "android"]),
  token: Schema.String.check(Schema.isPattern(/^[!-~]{16,4096}$/)),
  preferences: Schema.Struct({
    approval: Schema.Boolean,
    question: Schema.Boolean,
    completion: Schema.Boolean,
    failure: Schema.Boolean,
  }),
}).check(
  Schema.makeFilter(
    (input) => input.platform === "android" || /^[A-Fa-f0-9]{64}$/.test(input.token),
  ),
);
type Registration = typeof Registration.Type;
const Devices = Schema.Array(Schema.Struct({ sessionId: AuthSessionId, ...Registration.fields }));
type Device = (typeof Devices.Type)[number];
const encodeDevices = Schema.encodeEffect(Schema.fromJsonString(Devices));
const encodeIdentity = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeDevices = Schema.decodeEffect(Schema.fromJsonString(Devices));
const storageKey = "ultra-push-devices";

export const isPaired = (session: Pick<AuthenticatedSession, "method" | "subject" | "scopes">) =>
  session.subject === "one-time-token" &&
  (session.method === "bearer-access-token" || session.method === "dpop-access-token") &&
  session.scopes.includes(AuthOrchestrationOperateScope);

const preferences = {
  approval: "approval",
  question: "question",
  completed: "completion",
  failed: "failure",
} as const;
interface Notification {
  readonly kind: keyof typeof preferences;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly sourceId: string;
}

export function candidate(
  event: OrchestrationV2DomainEvent,
  environmentId: EnvironmentId,
): Notification | null {
  if (event.cleanup) return null;
  const base = { environmentId, threadId: event.threadId };
  if (
    event.type === "run.updated" &&
    (event.payload.status === "completed" || event.payload.status === "failed")
  ) {
    return { ...base, kind: event.payload.status, sourceId: event.payload.id };
  }
  if (
    event.type === "runtime-request.updated" &&
    event.payload.status === "pending" &&
    event.payload.kind !== "auth_refresh"
  ) {
    return {
      ...base,
      kind: event.payload.kind === "user_input" ? "question" : "approval",
      sourceId: event.payload.id,
    };
  }
  return null;
}

export const payload = Effect.fnUntraced(function* (
  { environmentId, threadId, kind, sourceId }: Notification,
  { token, platform }: Registration,
) {
  const digest = yield* Digest.Digest;
  const eventId = yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(
      yield* encodeIdentity([environmentId, threadId, kind, sourceId, platform, token]),
    ),
  );
  return { eventId, environmentId, threadId, kind, platform, token };
});

export const makeRegistry = Effect.fnUntraced(function* <E, F>(
  store: Pick<ServerSecretStore["Service"], "get" | "set">,
  active: (id: AuthSessionId) => Effect.Effect<boolean, E>,
  send: (body: Effect.Success<ReturnType<typeof payload>>) => Effect.Effect<number, F>,
) {
  const lock = yield* Semaphore.make(1);
  const read = store
    .get(storageKey)
    .pipe(
      Effect.flatMap((bytes) =>
        Option.isNone(bytes)
          ? Effect.succeed<readonly Device[]>([])
          : decodeDevices(new TextDecoder().decode(bytes.value)),
      ),
    );
  const update = (change: (devices: readonly Device[]) => readonly Device[]) =>
    lock.withPermits(1)(
      read.pipe(
        Effect.flatMap((devices) => encodeDevices(change(devices))),
        Effect.flatMap((encoded) => store.set(storageKey, new TextEncoder().encode(encoded))),
      ),
    );
  const register = (sessionId: AuthSessionId, input: Registration) =>
    update((devices) => [
      ...devices.filter(
        (d) =>
          d.sessionId !== sessionId && (d.platform !== input.platform || d.token !== input.token),
      ),
      { ...input, sessionId },
    ]);
  const unregister = (sessionId: AuthSessionId, token?: string) =>
    update((devices) =>
      devices.filter(
        (d) => d.sessionId !== sessionId || (token !== undefined && d.token !== token),
      ),
    );
  const deliver = <G>(notice: Notification, current: Effect.Effect<boolean, G>) =>
    read.pipe(
      Effect.flatMap((devices) =>
        Effect.forEach(
          devices,
          (device) =>
            Effect.gen(function* () {
              const key = preferences[notice.kind];
              if (!device.preferences[key]) return;
              for (const delay of [0, 1000, 4000]) {
                if (delay > 0) yield* Effect.sleep(delay);
                if (!(yield* current)) return;
                if (!(yield* active(device.sessionId)))
                  return yield* unregister(device.sessionId, device.token);
                const latest = (yield* read).find(
                  (d) =>
                    d.sessionId === device.sessionId &&
                    d.token === device.token &&
                    d.platform === device.platform,
                );
                if (!latest?.preferences[key]) return;
                const status = yield* send(yield* payload(notice, device)).pipe(
                  Effect.timeout("8 seconds"),
                  Effect.orElseSucceed(() => 503),
                );
                if (status === 410) return yield* unregister(device.sessionId, device.token);
                if (status !== 429 && status < 500) return;
              }
              yield* Effect.logWarning("Ultra push retries exhausted");
            }).pipe(Effect.catch(() => Effect.logWarning("Ultra push device check failed"))),
          { concurrency: 4, discard: true },
        ),
      ),
    );
  return { register, unregister, deliver };
});

export class UltraPush extends Context.Service<
  UltraPush,
  {
    readonly configured: boolean;
    readonly register: (
      id: AuthSessionId,
      input: Registration,
    ) => Effect.Effect<void, SecretStoreError | Schema.SchemaError>;
    readonly unregister: (
      id: AuthSessionId,
    ) => Effect.Effect<void, SecretStoreError | Schema.SchemaError>;
  }
>()("t3/relay/UltraPush") {}

export const layer = Layer.effect(
  UltraPush,
  Effect.gen(function* () {
    const store = yield* ServerSecretStore;
    const auth = yield* EnvironmentAuth;
    const threads = yield* ThreadManagementService;
    const environment = yield* ServerEnvironment;
    const client = yield* HttpClient.HttpClient;
    const config = yield* loadConfig(
      (yield* Path.Path).join(NodeOS.homedir(), ".ultra-push", "server.json"),
    );
    const registry = yield* makeRegistry(
      store,
      (id) =>
        auth
          .listClientSessions(id)
          .pipe(
            Effect.map((sessions) =>
              sessions.some((session) => session.sessionId === id && isPaired(session)),
            ),
          ),
      (body) =>
        config === null
          ? Effect.succeed(503)
          : client
              .execute(
                HttpClientRequest.post(config.endpoint).pipe(
                  HttpClientRequest.setHeader("authorization", "Bearer " + config.secret),
                  HttpClientRequest.bodyJsonUnsafe(body),
                ),
              )
              .pipe(
                Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
                Effect.map((response) => response.status),
              ),
    );
    if (config !== null) {
      const environmentId = yield* environment.getEnvironmentId;
      yield* forkParked(
        threads.streamDomainEvents.pipe(
          Stream.map((event) => candidate(event, environmentId)),
          Stream.filter((notice) => notice !== null),
          Stream.mapEffect(
            (notice) => {
              const current = Effect.gen(function* () {
                const thread = (yield* threads.getAgentAwarenessSnapshot(notice.threadId))
                  .threads[0];
                if (
                  !thread ||
                  thread.archivedAt !== null ||
                  isSnoozed(thread, yield* Clock.currentTimeMillis)
                )
                  return false;
                const phase = projectThreadAwarenessV2({
                  environmentId,
                  thread,
                  project: { title: "" },
                })?.phase;
                if (notice.kind === "approval" || notice.kind === "question") {
                  return (
                    thread.pendingRuntimeRequest?.id === notice.sourceId &&
                    phase ===
                      (notice.kind === "approval" ? "waiting_for_approval" : "waiting_for_input")
                  );
                }
                return thread.latestRunId === notice.sourceId && phase === notice.kind;
              });
              return registry
                .deliver(notice, current)
                .pipe(Effect.catch(() => Effect.logWarning("Ultra push registry unavailable")));
            },
            { concurrency: 4 },
          ),
          Stream.runDrain,
        ),
      );
    }
    return UltraPush.of({
      configured: config !== null,
      register: registry.register,
      unregister: registry.unregister,
    });
  }),
);
