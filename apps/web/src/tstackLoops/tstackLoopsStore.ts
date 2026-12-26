import type {
  PreparedConnection,
  PreparedHttpAuthorization,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { TstackLoopsStatusResponse } from "@t3tools/contracts/tstackLoops";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { layerForCurrentOrigin } from "../environments/primary/httpLayer";
import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary/target";
import { runtime } from "../lib/runtime";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentSession } from "../state/session";
import type { ScopedTstackLoopRun } from "./tstackLoops.logic";

const STATUS_API_PATH = "/api/tstack-loops/status";
const REQUEST_TIMEOUT_MS = 8_000;
const ACTIVE_POLL_MS = 1_500;
const IDLE_POLL_MS = 15_000;
const PRIMARY_TARGET_KEY = "__primary__";

const decodeStatusBody = HttpClientResponse.schemaBodyJson(TstackLoopsStatusResponse);
const decodeStatusOption = Schema.decodeUnknownOption(TstackLoopsStatusResponse);

const STATUS_PRIORITY = {
  running: 0,
  stopped: 1,
  completed: 2,
} as const;

interface SecondaryTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly authorization: PreparedHttpAuthorization | null;
}

type TargetFetchResult =
  | {
      readonly targetKey: string;
      readonly ok: true;
      readonly runs: ReadonlyArray<ScopedTstackLoopRun>;
    }
  | {
      readonly targetKey: string;
      readonly ok: false;
    };

function targetKeyForEnvironment(environmentId: EnvironmentId | null): string {
  return environmentId ?? PRIMARY_TARGET_KEY;
}

async function fetchPrimaryStatus(
  environmentId: EnvironmentId | null,
  environmentLabel: string | null,
  signal: AbortSignal,
): Promise<TargetFetchResult> {
  const targetKey = targetKeyForEnvironment(environmentId);
  let url: string;
  try {
    url = resolvePrimaryEnvironmentHttpUrl(STATUS_API_PATH);
  } catch {
    return { targetKey, ok: false };
  }

  try {
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const response = yield* HttpClient.get(url);
        if (response.status === 404 || response.status === 501) {
          return { kind: "empty" as const };
        }
        yield* HttpClientResponse.filterStatusOk(response);
        if (!response.headers["content-type"]?.includes("application/json")) {
          return { kind: "transient" as const };
        }
        const body = yield* decodeStatusBody(response);
        return { kind: "ok" as const, body };
      }).pipe(Effect.provide(layerForCurrentOrigin())),
      { signal },
    );
    if (outcome.kind === "empty") return { targetKey, ok: true, runs: [] };
    if (outcome.kind === "transient") return { targetKey, ok: false };
    return {
      targetKey,
      ok: true,
      runs: outcome.body.runs.map((run) => ({
        environmentId,
        environmentLabel,
        run,
      })),
    };
  } catch {
    return { targetKey, ok: false };
  }
}

async function buildSecondaryHeaders(
  authorization: PreparedHttpAuthorization | null,
  url: string,
  signal: AbortSignal,
): Promise<Record<string, string>> {
  if (authorization === null) {
    return {};
  }
  if (authorization._tag === "Bearer") {
    return { authorization: `Bearer ${authorization.token}` };
  }
  const proof = await runtime.runPromise(
    ManagedRelay.ManagedRelayDpopSigner.pipe(
      Effect.flatMap((signer) =>
        signer.createProof({
          method: "GET",
          url,
          accessToken: authorization.accessToken,
        }),
      ),
    ),
    { signal },
  );
  return {
    authorization: `DPoP ${authorization.accessToken}`,
    dpop: proof,
  };
}

async function fetchSecondaryStatus(
  target: SecondaryTarget,
  signal: AbortSignal,
): Promise<TargetFetchResult> {
  const targetKey = targetKeyForEnvironment(target.environmentId);
  const base = target.httpBaseUrl.replace(/\/+$/u, "");
  const url = `${base}${STATUS_API_PATH}`;
  try {
    const headers = await buildSecondaryHeaders(target.authorization, url, signal);
    const response = await globalThis.fetch(url, {
      method: "GET",
      headers,
      credentials: target.authorization === null ? "include" : "omit",
      signal,
    });
    if (response.status === 404 || response.status === 501) {
      return { targetKey, ok: true, runs: [] };
    }
    if (!response.ok) return { targetKey, ok: false };
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) return { targetKey, ok: false };
    const json: unknown = await response.json();
    const decoded = decodeStatusOption(json);
    if (Option.isNone(decoded)) return { targetKey, ok: false };
    return {
      targetKey,
      ok: true,
      runs: decoded.value.runs.map((run) => ({
        environmentId: target.environmentId,
        environmentLabel: target.label,
        run,
      })),
    };
  } catch {
    return { targetKey, ok: false };
  }
}

function sortScopedRuns(
  runs: ReadonlyArray<ScopedTstackLoopRun>,
): ReadonlyArray<ScopedTstackLoopRun> {
  return [...runs].sort((a, b) => {
    const statusDiff = STATUS_PRIORITY[a.run.status] - STATUS_PRIORITY[b.run.status];
    if (statusDiff !== 0) return statusDiff;
    if (a.run.updatedAt !== b.run.updatedAt) {
      return a.run.updatedAt > b.run.updatedAt ? -1 : 1;
    }
    return a.run.runId.localeCompare(b.run.runId);
  });
}

export interface TstackLoopsLoad {
  readonly runs: ReadonlyArray<ScopedTstackLoopRun>;
  readonly loaded: boolean;
}

export const tstackLoopsPopoverOpenAtom = Atom.make(false);

export const tstackLoopsStatusAtom = Atom.make((get): TstackLoopsLoad => {
  const popoverOpen = get(tstackLoopsPopoverOpenAtom);
  const primaryId = get(primaryEnvironmentIdAtom);
  const catalog = get(environmentCatalog.catalogValueAtom);

  let primaryLabel: string | null = null;
  const secondaryTargets: SecondaryTarget[] = [];

  for (const [envId, entry] of catalog.entries) {
    if (envId === primaryId || entry.target._tag === "PrimaryConnectionTarget") {
      primaryLabel = entry.target.label;
      continue;
    }
    const preparedOpt = get(environmentSession.preparedConnectionValueAtom(envId));
    if (Option.isNone(preparedOpt)) continue;
    const prepared: PreparedConnection = preparedOpt.value;
    secondaryTargets.push({
      environmentId: envId,
      label: prepared.label || entry.target.label,
      httpBaseUrl: prepared.httpBaseUrl,
      authorization: prepared.httpAuthorization,
    });
  }

  const activeTargetKeys = new Set<string>([
    targetKeyForEnvironment(primaryId),
    ...secondaryTargets.map((target) => targetKeyForEnvironment(target.environmentId)),
  ]);

  const lifetime = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let snapshot = Option.getOrElse(get.self<TstackLoopsLoad>(), () => ({
    runs: [],
    loaded: false,
  }));

  const retainedByTarget = new Map<string, ScopedTstackLoopRun[]>();
  for (const item of snapshot.runs) {
    const key = targetKeyForEnvironment(item.environmentId);
    if (!activeTargetKeys.has(key)) continue;
    const bucket = retainedByTarget.get(key) ?? [];
    bucket.push(item);
    retainedByTarget.set(key, bucket);
  }

  async function poll() {
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    const results = await Promise.all([
      fetchPrimaryStatus(primaryId, primaryLabel, signal),
      ...secondaryTargets.map((target) => fetchSecondaryStatus(target, signal)),
    ]);
    if (lifetime.signal.aborted) return;

    for (const result of results) {
      if (result.ok) {
        retainedByTarget.set(result.targetKey, [...result.runs]);
      }
    }

    const combined = sortScopedRuns(
      [...activeTargetKeys].flatMap((key) => retainedByTarget.get(key) ?? []),
    );
    snapshot = { runs: combined, loaded: true };
    get.setSelf(snapshot);
    const hasRunning = combined.some((item) => item.run.status === "running");
    timer = setTimeout(
      () => void poll(),
      popoverOpen || hasRunning ? ACTIVE_POLL_MS : IDLE_POLL_MS,
    );
  }

  get.addFinalizer(() => {
    lifetime.abort();
    clearTimeout(timer);
  });
  void poll();
  return snapshot;
}).pipe(Atom.withLabel("tstack-loops:status"));
