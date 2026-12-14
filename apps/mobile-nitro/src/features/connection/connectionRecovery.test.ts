import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  RelayConnectionTarget,
  type EnvironmentPresentation,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { WorkspaceState } from "@t3tools/client-runtime/state/workspace";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "@effect/vitest";

import { deriveWorkspaceConnectionRecovery } from "./connectionRecovery.ts";

const ENV_ID = EnvironmentId.make("env-mac-mini");

function makeWorkspace(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    isReady: true,
    networkStatus: "online",
    hasReadyEnvironment: false,
    hasConnectingEnvironment: true,
    hasSyncingConnectedEnvironment: false,
    hasPendingShellSnapshot: false,
    hasLoadedShellSnapshot: true,
    connectingEnvironments: [{ environmentId: ENV_ID, environmentLabel: "Mac mini" }],
    connectionError: null,
    ...overrides,
  } as WorkspaceState;
}

function makePresentation(
  input: {
    readonly httpBaseUrl?: string;
    readonly includeRelay?: boolean;
    readonly phase?: EnvironmentPresentation["connection"]["phase"];
    readonly awaitingApproval?: boolean;
  } = {},
): EnvironmentPresentation {
  const bearerTarget = new BearerConnectionTarget({
    environmentId: ENV_ID,
    label: "Mac mini",
    connectionId: "conn-1",
  });
  const relayTarget = new RelayConnectionTarget({
    environmentId: ENV_ID,
    label: "Mac mini",
  });
  const httpBaseUrl =
    input.httpBaseUrl ?? "https://archduke-avacado-odyssey.tail9c2f98.ts.net:9443";
  return {
    entry: {
      environmentId: ENV_ID,
      enabled: true,
      target: bearerTarget,
      profile: Option.some({
        _tag: "BearerConnectionProfile",
        connectionId: "conn-1",
        httpBaseUrl,
      }),
      ...(input.includeRelay
        ? {
            alternateRoutes: [{ target: relayTarget, profile: Option.none() }],
          }
        : {}),
    },
    connection: {
      phase: input.phase ?? "reconnecting",
      error: null,
      traceId: null,
      awaitingApproval: input.awaitingApproval ?? false,
    },
    serverConfig: null,
  } as unknown as EnvironmentPresentation;
}

function makeState(overrides: Partial<SupervisorConnectionState> = {}): SupervisorConnectionState {
  return {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "backoff",
    attempt: 2,
    ...overrides,
  };
}

describe("deriveWorkspaceConnectionRecovery", () => {
  it("detects Tailscale VPN off on Android with high confidence and offers Open Tailscale + VPN settings", () => {
    const model = deriveWorkspaceConnectionRecovery({
      workspaceState: makeWorkspace(),
      environments: [
        {
          presentation: makePresentation(),
          state: makeState({
            lastFailure: new ConnectionTransientError({
              reason: "network",
              detail: "DNS lookup failed",
            }),
          }),
        },
      ],
      networkPath: { status: "online", kind: "wifi", vpn: "inactive" },
      platform: "android",
      resolve: mFallback,
    });

    expect(model).not.toBeNull();
    expect(model?.issue).toBe("tailscale-off");
    expect(model?.headerLabel).toBe("Tailscale off · Tap to fix");
    expect(model?.headerTone).toBe("warning");
    expect(model?.showsProgress).toBe(false);
    expect(model?.primaryAction.kind).toBe("open-tailscale");
    expect(model?.secondaryActions.map((a) => a.kind)).toContain("open-vpn-settings");
    expect(model?.tip).toContain("Always-on VPN");
  });

  it("infers Tailscale may be off on iOS when a tailnet route fails while online", () => {
    const model = deriveWorkspaceConnectionRecovery({
      workspaceState: makeWorkspace(),
      environments: [
        {
          presentation: makePresentation(),
          state: makeState({
            lastFailure: new ConnectionTransientError({
              reason: "network",
              detail: "The Internet connection appears to be offline or host not found",
            }),
          }),
        },
      ],
      networkPath: { status: "online", kind: "wifi", vpn: "unknown" },
      platform: "ios",
      resolve: mFallback,
    });

    expect(model?.issue).toBe("tailscale-off");
    expect(model?.headerLabel).toBe("Tailscale may be off · Tap to fix");
    expect(model?.primaryAction.kind).toBe("open-tailscale");
    expect(model?.secondaryActions.map((a) => a.kind)).not.toContain("open-vpn-settings");
  });

  it("reports host unreachable when Tailscale VPN is active on Android and the host does not answer", () => {
    const model = deriveWorkspaceConnectionRecovery({
      workspaceState: makeWorkspace(),
      environments: [
        {
          presentation: makePresentation(),
          state: makeState({
            lastFailure: new ConnectionTransientError({
              reason: "timeout",
              detail: "Request timed out",
            }),
          }),
        },
      ],
      networkPath: { status: "online", kind: "wifi", vpn: "active" },
      platform: "android",
      resolve: mFallback,
    });

    expect(model?.issue).toBe("host-unreachable");
    expect(model?.nodes[1]?.status).toBe("VPN on");
    expect(model?.nodes[2]?.status).toBe("No response");
    expect(model?.primaryAction.kind).toBe("retry");
  });

  it("shows multi-route auto-recovery while probing saved routes before any failure", () => {
    const model = deriveWorkspaceConnectionRecovery({
      workspaceState: makeWorkspace(),
      environments: [
        {
          presentation: makePresentation({ includeRelay: true, phase: "connecting" }),
          state: makeState({
            phase: "connecting",
            attempt: 1,
            lastFailure: null,
          }),
        },
      ],
      networkPath: { status: "online", kind: "wifi", vpn: "active" },
      platform: "android",
      resolve: mFallback,
    });

    expect(model?.issue).toBe("auto-recovering");
    expect(model?.headerLabel).toBe("Checking saved routes...");
    expect(model?.showsProgress).toBe(true);
  });

  it("classifies offline, expired sessions, and proxy errors distinctly", () => {
    const offline = deriveWorkspaceConnectionRecovery({
      workspaceState: makeWorkspace({ networkStatus: "offline" }),
      environments: [
        {
          presentation: makePresentation({ httpBaseUrl: "http://192.168.68.10:3773" }),
          state: makeState({ network: "offline", phase: "offline" }),
        },
      ],
      networkPath: { status: "offline", kind: "none", vpn: "inactive" },
      platform: "android",
      resolve: mFallback,
    });
    expect(offline?.issue).toBe("offline");
    expect(offline?.tip).toContain("local Wi-Fi");

    const expired = deriveWorkspaceConnectionRecovery({
      workspaceState: makeWorkspace(),
      environments: [
        {
          presentation: makePresentation(),
          state: makeState({
            phase: "blocked",
            lastFailure: new ConnectionBlockedError({
              reason: "authentication",
              detail: "Session expired",
              failureCause: "session_expired",
              httpStatus: 401,
            }),
          }),
        },
      ],
      networkPath: { status: "online", kind: "wifi", vpn: "active" },
      platform: "android",
      resolve: mFallback,
    });
    expect(expired?.issue).toBe("session-expired");
    expect(expired?.primaryAction.kind).toBe("open-environments");

    const proxy = deriveWorkspaceConnectionRecovery({
      workspaceState: makeWorkspace(),
      environments: [
        {
          presentation: makePresentation(),
          state: makeState({
            lastFailure: new ConnectionTransientError({
              reason: "endpoint-unavailable",
              detail: "Bad Gateway",
              httpStatus: 502,
            }),
          }),
        },
      ],
      networkPath: { status: "online", kind: "wifi", vpn: "active" },
      platform: "android",
      resolve: mFallback,
    });
    expect(proxy?.issue).toBe("proxy-error");
    expect(proxy?.nodes[2]?.status).toBe("HTTP 502");
  });

  it("returns null when the workspace is connected", () => {
    const model = deriveWorkspaceConnectionRecovery({
      workspaceState: makeWorkspace({ hasReadyEnvironment: true }),
      environments: [
        {
          presentation: makePresentation({ phase: "connected" }),
          state: makeState({ phase: "connected", lastFailure: null }),
        },
      ],
      networkPath: { status: "online", kind: "wifi", vpn: "active" },
      platform: "android",
      resolve: mFallback,
    });

    expect(model).toBeNull();
  });
});
