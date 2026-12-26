import { useAtomValue } from "@effect/atom-react";
import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import type {
  UltraDashboardSnapshot,
  UltraHostResourceHistory,
} from "@t3tools/contracts/ultraServerDashboard";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useNavigation } from "nitro-ui-navigation";
import { useSyncExternalStore } from "react";

import { serverEnvironment, useEnvironmentScope } from "../../../state/server.ts";
import { ultraDashboard } from "../../../state/ultraDashboard.ts";

export type Loadable<T> =
  | { readonly state: "idle" }
  | { readonly state: "pending" }
  | { readonly state: "failed" }
  | {
      readonly state: "ready";
      readonly value: T;
      readonly receivedAt: number;
      readonly refreshFailed: boolean;
    };

export function toLoadable<T, E>(result: AsyncResult.AsyncResult<T, E>): Loadable<T> {
  if (result._tag === "Success") {
    return {
      state: "ready",
      value: result.value,
      receivedAt: result.timestamp,
      refreshFailed: false,
    };
  }
  if (result._tag === "Failure") {
    const previous = result.previousSuccess;
    return previous._tag === "Some"
      ? {
          state: "ready",
          value: previous.value.value,
          receivedAt: previous.value.timestamp,
          refreshFailed: true,
        }
      : { state: "failed" };
  }
  return { state: "pending" };
}

export const IDLE_RESULT = Atom.make(AsyncResult.initial<never, never>()).pipe(
  Atom.withLabel("nitro:server-dashboard:idle"),
);

/** Whether this screen is the one on top; hidden screens stop polling. */
export function useIsFocused(): boolean {
  const navigation = useNavigation();
  return useSyncExternalStore(
    (onChange) => {
      const offFocus = navigation.addListener("focus", onChange);
      const offBlur = navigation.addListener("blur", onChange);
      return () => {
        offFocus();
        offBlur();
      };
    },
    () => navigation.isFocused(),
  );
}

export interface ServerDashboardData {
  readonly restricted: boolean;
  readonly snapshot: Loadable<UltraDashboardSnapshot>;
  /** Read only when the dashboard is unavailable, so a current server is polled once. */
  readonly fallback: Loadable<HostResourcesSnapshot>;
}

export function useServerDashboardData(
  environmentId: EnvironmentId,
  live: boolean,
): ServerDashboardData {
  const canRead = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const snapshot = toLoadable(
    useAtomValue(
      live && canRead ? ultraDashboard.snapshot({ environmentId, input: {} }) : IDLE_RESULT,
    ),
  );
  const needsFallback = !canRead || snapshot.state === "failed";
  const fallback = toLoadable(
    useAtomValue(
      live && needsFallback
        ? serverEnvironment.liveHostResources({ environmentId, input: {} })
        : IDLE_RESULT,
    ),
  );
  return { restricted: !canRead, snapshot, fallback };
}

export function useServerHistory(
  environmentId: EnvironmentId,
  windowMs: number,
  live: boolean,
): Loadable<UltraHostResourceHistory> {
  return toLoadable(
    useAtomValue(
      live ? ultraDashboard.resourceHistory({ environmentId, input: { windowMs } }) : IDLE_RESULT,
    ),
  );
}
