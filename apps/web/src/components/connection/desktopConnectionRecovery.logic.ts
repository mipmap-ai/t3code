import {
  connectionRoutes,
  hasRelayRoute,
  routeHttpBaseUrl,
  type ConnectionDiagnosis,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopConnectionProbe } from "@t3tools/contracts/ipc";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";
import * as Atom from "effect/reactivity/Atom";
import { msg, type M } from "gt-react";

import type { EnvironmentPresentation } from "../../state/environments";

export type DesktopRecoveryIssue =
  | "auto-recovering"
  | "tailscale-off"
  | "tailscale-needs-login"
  | "offline"
  | "local-host-stopped"
  | "ssh-error"
  | "session-expired"
  | "approval-pending"
  | "proxy-error"
  | "relay-unavailable"
  | "host-unreachable";

export type DesktopRecoveryActionKind =
  | "open-tailscale"
  | "open-network-settings"
  | "retry"
  | "open-environments";

export type DesktopRecoveryHopTone = "ok" | "warning" | "error" | "muted";

export interface DesktopRecoveryHop {
  readonly id: string;
  readonly label: string;
  readonly status: string;
  readonly tone: DesktopRecoveryHopTone;
}

export interface DesktopRecoveryAction {
  readonly kind: DesktopRecoveryActionKind;
  readonly label: string;
}

export interface DesktopConnectionRecoveryModel {
  readonly environmentId: EnvironmentId;
  readonly hostLabel: string;
  readonly issue: DesktopRecoveryIssue;
  readonly variant: "warning" | "error" | "default";
  readonly title: string;
  readonly pillLabel: string;
  readonly description: string;
  readonly hops: readonly [DesktopRecoveryHop, DesktopRecoveryHop, DesktopRecoveryHop];
  readonly primaryAction: DesktopRecoveryAction;
  readonly secondaryAction: DesktopRecoveryAction | null;
  readonly diagnosis: ConnectionDiagnosis | null;
}

/**
 * Tracks the environment currently showing its recovery banner above the chat composer so the
 * sidebar pill never duplicates a recovery prompt for the same host.
 */
export const activeComposerRecoveryEnvironmentIdAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
);

/** Opens the shared connection recovery dialog for an environment from any surface. */
export const connectionRecoveryDialogEnvironmentIdAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
);

function hostnameOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function inspectEnvironmentRoutes(environment: EnvironmentPresentation) {
  const routes = connectionRoutes(environment.entry);
  let hasTailnet = false;
  let hasLan = false;
  let hasLoopback = false;
  let isSsh = environment.entry.target._tag === "SshConnectionTarget";
  for (const route of routes) {
    if (route.target._tag === "SshConnectionTarget") {
      isSsh = true;
      continue;
    }
    const host = hostnameOf(routeHttpBaseUrl(route));
    if (host === null) continue;
    if (isLocalLoopbackHost(host)) {
      hasLoopback = true;
    } else if (isTailnetHost(host)) {
      hasTailnet = true;
    } else if (isPrivateNetworkHost(host)) {
      hasLan = true;
    }
  }
  const hasRelay = hasRelayRoute(environment.entry);
  return {
    routeCount: routes.length,
    hasTailnetRoute: hasTailnet,
    hasLanRoute: hasLan,
    hasLoopbackRoute: hasLoopback,
    hasRelayRoute: hasRelay,
    isSsh,
  };
}

function isAuthFailure(state: SupervisorConnectionState): boolean {
  const failure = state.lastFailure;
  if (failure === null) return false;
  if (
    failure.failureCause === "session_expired" ||
    failure.failureCause === "session_revoked" ||
    failure.failureCause === "missing_credential" ||
    failure.failureCause === "dpop_proof_rejected"
  ) {
    return true;
  }
  return failure.reason === "authentication" || failure.reason === "permission";
}

function isProxyFailure(state: SupervisorConnectionState): boolean {
  const failure = state.lastFailure;
  if (failure === null) return false;
  if (failure.failureCause === "tls" || failure.failureCause === "invalid_response") {
    return true;
  }
  return (
    failure.httpStatus === 404 ||
    failure.httpStatus === 502 ||
    failure.httpStatus === 503 ||
    failure.httpStatus === 504
  );
}

function isRelayFailure(state: SupervisorConnectionState, relayOnly: boolean): boolean {
  const failure = state.lastFailure;
  if (failure === null) return false;
  if (
    failure.failureCause === "tunnel_down" ||
    failure.failureCause === "tunnel_pending" ||
    failure.failureCause === "tunnel_not_enabled" ||
    failure.failureCause === "relay_error" ||
    failure.failureCause === "not_linked"
  ) {
    return true;
  }
  return (
    failure.hop === "relay" || failure.hop === "tunnel" || (relayOnly && failure.via === "relay")
  );
}

function isNetworkFailure(state: SupervisorConnectionState): boolean {
  const failure = state.lastFailure;
  if (failure === null) return false;
  return (
    failure.reason === "network" ||
    failure.reason === "timeout" ||
    failure.reason === "transport" ||
    failure.reason === "endpoint-unavailable" ||
    failure.failureCause === "dns" ||
    failure.failureCause === "refused" ||
    failure.failureCause === "timeout" ||
    failure.failureCause === "origin_unreachable"
  );
}

export function deriveDesktopConnectionRecovery(input: {
  readonly environment: EnvironmentPresentation;
  readonly state: SupervisorConnectionState;
  readonly diagnosis: ConnectionDiagnosis | null;
  readonly probe: DesktopConnectionProbe | null;
  readonly resolve: M;
}): DesktopConnectionRecoveryModel | null {
  const { environment, state, diagnosis, probe, resolve } = input;
  if (!environment.entry.enabled) return null;
  const phase = environment.connection.phase;
  if (phase === "connected" || phase === "unsupported") return null;

  const hostLabel = environment.label;
  const routes = inspectEnvironmentRoutes(environment);
  const relayOnly = routes.routeCount === 1 && routes.hasRelayRoute;
  const deviceLabel =
    probe?.platform === "darwin" ? resolve(msg("This Mac")) : resolve(msg("This computer"));

  const retryAction: DesktopRecoveryAction = {
    kind: "retry",
    label: resolve(msg("Retry now")),
  };
  const environmentsAction: DesktopRecoveryAction = {
    kind: "open-environments",
    label: resolve(msg("Environments")),
  };
  const openTailscaleAction: DesktopRecoveryAction = {
    kind: "open-tailscale",
    label: resolve(msg("Open Tailscale")),
  };
  const networkSettingsAction: DesktopRecoveryAction = {
    kind: "open-network-settings",
    label: resolve(msg("Network settings")),
  };

  const base = {
    environmentId: environment.environmentId,
    hostLabel,
    diagnosis,
  };

  // 1. Offline
  if (state.network === "offline" || state.phase === "offline" || phase === "offline") {
    return {
      ...base,
      issue: "offline",
      variant: "error",
      title: resolve(msg("This computer is offline")),
      pillLabel: resolve(msg("Offline")),
      description: resolve(
        msg(
          "Connect to Wi-Fi or Ethernet. Ultra Code will reconnect automatically when your network returns.",
        ),
      ),
      hops: [
        { id: "device", label: deviceLabel, status: resolve(msg("Offline")), tone: "error" },
        {
          id: "network",
          label: resolve(msg("Network")),
          status: resolve(msg("Untested")),
          tone: "muted",
        },
        { id: "host", label: hostLabel, status: resolve(msg("Untested")), tone: "muted" },
      ],
      primaryAction: probe?.canOpenNetworkSettings ? networkSettingsAction : retryAction,
      secondaryAction: probe?.canOpenNetworkSettings ? retryAction : environmentsAction,
    };
  }

  // 2. Waiting for device approval
  if (
    environment.connection.awaitingApproval === true ||
    state.lastFailure?.reason === "approval-pending" ||
    state.lastFailure?.failureCause === "approval_pending"
  ) {
    return {
      ...base,
      issue: "approval-pending",
      variant: "warning",
      title: resolve(msg`${{ host: hostLabel }} is waiting to approve this device`),
      pillLabel: resolve(msg`Approve device · ${{ host: hostLabel }}`),
      description: resolve(
        msg`Approve this device in Settings > Sharing & access on ${{ host: hostLabel }} to continue.`,
      ),
      hops: [
        { id: "device", label: deviceLabel, status: resolve(msg("Online")), tone: "ok" },
        { id: "host", label: hostLabel, status: resolve(msg("Reached")), tone: "ok" },
        {
          id: "approval",
          label: resolve(msg("Approval")),
          status: resolve(msg("Pending")),
          tone: "warning",
        },
      ],
      primaryAction: retryAction,
      secondaryAction: environmentsAction,
    };
  }

  // 3. Session expired / revoked
  if (isAuthFailure(state)) {
    return {
      ...base,
      issue: "session-expired",
      variant: "error",
      title: diagnosis?.headline ?? resolve(msg`Session expired on ${{ host: hostLabel }}`),
      pillLabel: resolve(msg`Session expired · ${{ host: hostLabel }}`),
      description: resolve(
        msg`${{ host: hostLabel }} answered, but this device needs to sign in or pair again.`,
      ),
      hops: [
        { id: "device", label: deviceLabel, status: resolve(msg("Online")), tone: "ok" },
        { id: "host", label: hostLabel, status: resolve(msg("Reached")), tone: "ok" },
        {
          id: "session",
          label: resolve(msg("Session")),
          status: resolve(msg("Expired")),
          tone: "error",
        },
      ],
      primaryAction: environmentsAction,
      secondaryAction: retryAction,
    };
  }

  // 4. Tailscale needs login (CLI confirmed)
  if (routes.hasTailnetRoute && probe?.tailscaleState === "needs-login") {
    return {
      ...base,
      issue: "tailscale-needs-login",
      variant: "warning",
      title: resolve(msg("Tailscale needs sign-in")),
      pillLabel: resolve(msg`Tailscale sign-in · ${{ host: hostLabel }}`),
      description: resolve(
        msg`Your Tailscale session needs to sign in again before ${{ host: hostLabel }} can reconnect.`,
      ),
      hops: [
        { id: "device", label: deviceLabel, status: resolve(msg("Online")), tone: "ok" },
        { id: "tailscale", label: "Tailscale", status: resolve(msg("Sign in")), tone: "warning" },
        { id: "host", label: hostLabel, status: resolve(msg("Untested")), tone: "muted" },
      ],
      primaryAction: probe.canOpenTailscale ? openTailscaleAction : retryAction,
      secondaryAction: probe.canOpenNetworkSettings ? networkSettingsAction : environmentsAction,
    };
  }

  // 5. Tailscale off (confirmed by CLI or suspected on tailnet route failure while online)
  const tailscaleConfirmedOff = routes.hasTailnetRoute && probe?.tailscaleState === "stopped";
  const tailscaleSuspectedOff =
    routes.hasTailnetRoute &&
    probe?.tailscaleState !== "running" &&
    probe?.hasTailscaleInterface !== true &&
    isNetworkFailure(state) &&
    !isRelayFailure(state, relayOnly);

  if (tailscaleConfirmedOff || tailscaleSuspectedOff) {
    return {
      ...base,
      issue: "tailscale-off",
      variant: "warning",
      title: tailscaleConfirmedOff
        ? probe?.platform === "darwin"
          ? resolve(msg("Tailscale is off on this Mac"))
          : resolve(msg("Tailscale is off"))
        : resolve(msg("Tailscale may be off")),
      pillLabel: tailscaleConfirmedOff
        ? resolve(msg`Tailscale off · ${{ host: hostLabel }}`)
        : resolve(msg`Check Tailscale · ${{ host: hostLabel }}`),
      description: tailscaleConfirmedOff
        ? resolve(
            msg`${{ host: hostLabel }} uses a Tailscale address. Turn Tailscale on and Ultra Code will reconnect automatically.`,
          )
        : resolve(
            msg`${{ host: hostLabel }} uses a Tailscale address that did not respond. Check that Tailscale is connected.`,
          ),
      hops: [
        { id: "device", label: deviceLabel, status: resolve(msg("Online")), tone: "ok" },
        {
          id: "tailscale",
          label: "Tailscale",
          status: tailscaleConfirmedOff ? resolve(msg("Stopped")) : resolve(msg("Check VPN")),
          tone: "warning",
        },
        { id: "host", label: hostLabel, status: resolve(msg("Untested")), tone: "muted" },
      ],
      primaryAction: probe?.canOpenTailscale ? openTailscaleAction : retryAction,
      secondaryAction: probe?.canOpenNetworkSettings ? networkSettingsAction : environmentsAction,
    };
  }

  // 6. Local loopback host stopped
  if (routes.hasLoopbackRoute && !routes.hasRelayRoute && isNetworkFailure(state)) {
    return {
      ...base,
      issue: "local-host-stopped",
      variant: "error",
      title: resolve(msg`Local host ${{ host: hostLabel }} is not running`),
      pillLabel: resolve(msg("Local host stopped")),
      description: resolve(
        msg`Could not reach the local server for ${{ host: hostLabel }}. Start Ultra on this machine or retry.`,
      ),
      hops: [
        { id: "device", label: deviceLabel, status: resolve(msg("Online")), tone: "ok" },
        {
          id: "loopback",
          label: resolve(msg("Localhost")),
          status: resolve(msg("Refused")),
          tone: "error",
        },
        { id: "host", label: hostLabel, status: resolve(msg("Stopped")), tone: "error" },
      ],
      primaryAction: retryAction,
      secondaryAction: environmentsAction,
    };
  }

  // 7. SSH tunnel dropped
  if (routes.isSsh && state.lastFailure !== null) {
    return {
      ...base,
      issue: "ssh-error",
      variant: "warning",
      title: resolve(msg`SSH tunnel to ${{ host: hostLabel }} disconnected`),
      pillLabel: resolve(msg`SSH dropped · ${{ host: hostLabel }}`),
      description: resolve(
        msg`The SSH connection to ${{ host: hostLabel }} dropped. Retry to re-establish the tunnel.`,
      ),
      hops: [
        { id: "device", label: deviceLabel, status: resolve(msg("Online")), tone: "ok" },
        { id: "ssh", label: "SSH", status: resolve(msg("Disconnected")), tone: "warning" },
        { id: "host", label: hostLabel, status: resolve(msg("Untested")), tone: "muted" },
      ],
      primaryAction: retryAction,
      secondaryAction: environmentsAction,
    };
  }

  // 8. Auto-recovering (multi-route probe before failure)
  if (state.lastFailure === null && state.phase === "connecting") {
    const multiRoute = routes.routeCount > 1;
    return {
      ...base,
      issue: "auto-recovering",
      variant: "default",
      title: multiRoute
        ? resolve(msg`Checking saved routes to ${{ host: hostLabel }}`)
        : resolve(msg`Reconnecting to ${{ host: hostLabel }}`),
      pillLabel: multiRoute
        ? resolve(msg("Checking saved routes..."))
        : resolve(msg`Reconnecting · ${{ host: hostLabel }}`),
      description: multiRoute
        ? resolve(
            msg`Trying saved routes for ${{ host: hostLabel }} and switching automatically if one answers.`,
          )
        : resolve(msg`Waiting for ${{ host: hostLabel }} to respond.`),
      hops: [
        { id: "device", label: deviceLabel, status: resolve(msg("Online")), tone: "ok" },
        {
          id: "route",
          label: routes.hasTailnetRoute ? "Tailscale" : resolve(msg("Route")),
          status: resolve(msg("Checking")),
          tone: "muted",
        },
        { id: "host", label: hostLabel, status: resolve(msg("Waiting")), tone: "muted" },
      ],
      primaryAction: retryAction,
      secondaryAction: environmentsAction,
    };
  }

  // 9. Reverse proxy / TLS / unexpected HTTP response
  if (isProxyFailure(state)) {
    return {
      ...base,
      issue: "proxy-error",
      variant: "error",
      title: diagnosis?.headline ?? resolve(msg`Route error for ${{ host: hostLabel }}`),
      pillLabel: resolve(msg`Route error · ${{ host: hostLabel }}`),
      description: resolve(
        msg`The server at ${{ host: hostLabel }}'s address returned an unexpected response or TLS error. Check Tailscale Serve or your route settings.`,
      ),
      hops: [
        { id: "device", label: deviceLabel, status: resolve(msg("Online")), tone: "ok" },
        {
          id: "route",
          label: routes.hasTailnetRoute ? "Tailscale" : resolve(msg("Route")),
          status: resolve(msg("Reached")),
          tone: "ok",
        },
        {
          id: "host",
          label: hostLabel,
          status:
            state.lastFailure?.httpStatus !== undefined
              ? `HTTP ${state.lastFailure.httpStatus}`
              : resolve(msg("Proxy error")),
          tone: "error",
        },
      ],
      primaryAction: environmentsAction,
      secondaryAction: retryAction,
    };
  }

  // 10. Relay / tunnel unavailable
  if (isRelayFailure(state, relayOnly)) {
    return {
      ...base,
      issue: "relay-unavailable",
      variant: "warning",
      title: diagnosis?.headline ?? resolve(msg`${{ host: hostLabel }}'s tunnel is offline`),
      pillLabel: resolve(msg`Tunnel offline · ${{ host: hostLabel }}`),
      description: resolve(
        msg`Make sure ${{ host: hostLabel }} is awake and Ultra Code is running on it. Ultra Code retries automatically.`,
      ),
      hops: [
        { id: "device", label: deviceLabel, status: resolve(msg("Online")), tone: "ok" },
        {
          id: "relay",
          label: "T3 Connect",
          status: state.lastFailure?.hop === "relay" ? resolve(msg("Failed")) : resolve(msg("OK")),
          tone: state.lastFailure?.hop === "relay" ? "error" : "ok",
        },
        { id: "host", label: hostLabel, status: resolve(msg("Offline")), tone: "warning" },
      ],
      primaryAction: retryAction,
      secondaryAction: environmentsAction,
    };
  }

  // 11. Host unreachable (asleep / stopped)
  return {
    ...base,
    issue: "host-unreachable",
    variant: "warning",
    title: resolve(msg`${{ host: hostLabel }} didn't answer`),
    pillLabel: resolve(msg`${{ host: hostLabel }} unreachable`),
    description:
      routes.hasTailnetRoute && probe?.tailscaleState === "running"
        ? resolve(
            msg`Tailscale is connected, but ${{ host: hostLabel }} did not respond. Check that it is awake and Ultra Code is running.`,
          )
        : resolve(msg`Check that ${{ host: hostLabel }} is awake, online, and running Ultra Code.`),
    hops: [
      { id: "device", label: deviceLabel, status: resolve(msg("Online")), tone: "ok" },
      {
        id: "route",
        label: routes.hasTailnetRoute ? "Tailscale" : resolve(msg("Network")),
        status:
          routes.hasTailnetRoute && probe?.tailscaleState === "running"
            ? resolve(msg("Connected"))
            : resolve(msg("Online")),
        tone: "ok",
      },
      { id: "host", label: hostLabel, status: resolve(msg("No response")), tone: "warning" },
    ],
    primaryAction: retryAction,
    secondaryAction: environmentsAction,
  };
}

/**
 * Picks the highest-priority failing environment for the sidebar pill while enforcing the
 * non-redundancy rule: an environment currently showing a composer banner is skipped.
 */
export function selectSidebarRecoveryEnvironment(
  environments: ReadonlyArray<{
    readonly environment: EnvironmentPresentation;
    readonly state: SupervisorConnectionState;
  }>,
  activeComposerEnvironmentId: EnvironmentId | null,
): {
  readonly environment: EnvironmentPresentation;
  readonly state: SupervisorConnectionState;
} | null {
  for (const item of environments) {
    if (!item.environment.entry.enabled) continue;
    if (item.environment.environmentId === activeComposerEnvironmentId) continue;
    const phase = item.environment.connection.phase;
    if (phase === "connected" || phase === "unsupported") continue;
    if (item.state.lastFailure !== null || phase === "error" || phase === "offline") {
      return item;
    }
  }
  return null;
}
