import {
  connectionRoutes,
  hasRelayRoute,
  presentConnectionDiagnosis,
  routeHttpBaseUrl,
  type ConnectionDiagnosis,
  type EnvironmentPresentation,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { WorkspaceState } from "@t3tools/client-runtime/state/workspace";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isPrivateNetworkHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import type { NetworkPath } from "app-t3platform";
import { msg } from "gt-i18n";

import type { MessageResolver } from "../../i18n/messages.ts";

export type RecoveryIssueKind =
  | "auto-recovering"
  | "tailscale-off"
  | "offline"
  | "host-unreachable"
  | "session-expired"
  | "approval-pending"
  | "proxy-error"
  | "relay-unavailable"
  | "outdated"
  | "unknown";

export type RecoveryTone = "warning" | "danger" | "syncing" | "neutral";

export type RecoveryNodeTone = "ok" | "warning" | "danger" | "muted";

export type RecoveryActionKind =
  | "open-tailscale"
  | "open-vpn-settings"
  | "retry"
  | "open-environments";

export interface RecoveryPathNode {
  readonly id: string;
  readonly icon: string;
  readonly label: string;
  readonly status: string;
  readonly tone: RecoveryNodeTone;
}

export interface RecoveryAction {
  readonly kind: RecoveryActionKind;
  readonly label: string;
  readonly icon: string;
}

export interface RecoveryEnvironmentInput {
  readonly presentation: EnvironmentPresentation;
  readonly state: SupervisorConnectionState;
}

export interface ConnectionRecoveryModel {
  readonly environmentId: EnvironmentId;
  readonly hostLabel: string;
  readonly issue: RecoveryIssueKind;
  readonly headerLabel: string;
  readonly headerTone: RecoveryTone;
  readonly headerSymbol: string;
  readonly showsProgress: boolean;
  readonly headline: string;
  readonly summary: string;
  readonly nodes: readonly [RecoveryPathNode, RecoveryPathNode, RecoveryPathNode];
  readonly primaryAction: RecoveryAction;
  readonly secondaryActions: ReadonlyArray<RecoveryAction>;
  readonly tip: string | null;
  readonly diagnosis: ConnectionDiagnosis | null;
  readonly attempt: number;
  readonly hasTailnetRoute: boolean;
  readonly hasRelayRoute: boolean;
  readonly hasLanRoute: boolean;
  readonly routeCount: number;
}

export const TAILSCALE_ANDROID_PACKAGE = "com.tailscale.ipn";
export const TAILSCALE_IOS_URL = "tailscale://";

function hostnameOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function inspectRoutes(presentation: EnvironmentPresentation) {
  const routes = connectionRoutes(presentation.entry);
  let hasTailnet = false;
  let hasLan = false;
  for (const route of routes) {
    const host = hostnameOf(routeHttpBaseUrl(route));
    if (host === null) continue;
    if (isTailnetHost(host)) {
      hasTailnet = true;
    } else if (isPrivateNetworkHost(host)) {
      hasLan = true;
    }
  }
  const hasRelay = hasRelayRoute(presentation.entry);
  return {
    routeCount: routes.length,
    hasTailnetRoute: hasTailnet,
    hasRelayRoute: hasRelay,
    hasLanRoute: hasLan,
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

function isProxyOrEndpointFailure(state: SupervisorConnectionState): boolean {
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

/**
 * Picks the primary failing or reconnecting environment that explains why the workspace is
 * disconnected, prioritizing environments that already have a failure over fresh probes.
 */
function pickPrimaryEnvironment(
  environments: ReadonlyArray<RecoveryEnvironmentInput>,
): RecoveryEnvironmentInput | null {
  let firstUnconnected: RecoveryEnvironmentInput | null = null;
  for (const item of environments) {
    if (!item.presentation.entry.enabled) continue;
    const phase = item.presentation.connection.phase;
    if (phase === "connected") continue;
    if (item.state.lastFailure !== null || phase === "error" || phase === "offline") {
      return item;
    }
    firstUnconnected ??= item;
  }
  return firstUnconnected;
}

/**
 * Derives an actionable connection recovery model (Option B header pill + diagnostic bottom sheet
 * combined with Option C automatic multi-route recovery state) for the home screen.
 * Returns `null` when the workspace is connected or has no failing enabled environments.
 */
export function deriveWorkspaceConnectionRecovery(input: {
  readonly workspaceState: WorkspaceState;
  readonly environments: ReadonlyArray<RecoveryEnvironmentInput>;
  readonly networkPath: NetworkPath;
  readonly platform: "android" | "ios";
  readonly clientVersion?: string | undefined;
  readonly resolve: MessageResolver;
}): ConnectionRecoveryModel | null {
  const { workspaceState, environments, networkPath, platform, resolve } = input;
  if (workspaceState.hasReadyEnvironment && workspaceState.networkStatus !== "offline") {
    return null;
  }
  const target = pickPrimaryEnvironment(environments);
  if (target === null) return null;

  const { presentation, state } = target;
  const hostLabel = presentation.entry.target.label;
  const routeInfo = inspectRoutes(presentation);
  const relayOnly = routeInfo.routeCount === 1 && routeInfo.hasRelayRoute;
  const diagnosis = presentConnectionDiagnosis(
    {
      hostLabel,
      state,
      via: relayOnly ? "relay" : "direct",
      clientVersion: input.clientVersion,
      serverVersion: presentation.serverConfig?.environment.serverVersion,
    },
    resolve,
  );

  const retryAction: RecoveryAction = {
    kind: "retry",
    label: resolve(msg("Retry now")),
    icon: "arrow.clockwise",
  };
  const environmentsAction: RecoveryAction = {
    kind: "open-environments",
    label: resolve(msg("Environments")),
    icon: "server.rack",
  };
  const openTailscaleAction: RecoveryAction = {
    kind: "open-tailscale",
    label: resolve(msg("Open Tailscale")),
    icon: "checkmark.shield",
  };
  const vpnSettingsAction: RecoveryAction = {
    kind: "open-vpn-settings",
    label: resolve(msg("VPN settings")),
    icon: "gearshape",
  };

  const base = {
    environmentId: presentation.entry.target.environmentId,
    hostLabel,
    diagnosis,
    attempt: state.attempt,
    ...routeInfo,
  };

  // 1. Device offline
  if (
    workspaceState.networkStatus === "offline" ||
    networkPath.status === "offline" ||
    state.network === "offline" ||
    state.phase === "offline"
  ) {
    return {
      ...base,
      issue: "offline",
      headerLabel: resolve(msg("You are offline")),
      headerTone: "danger",
      headerSymbol: "wifi.slash",
      showsProgress: false,
      headline: resolve(msg("This device is offline")),
      summary: resolve(
        msg(
          "Connect to Wi-Fi or turn on mobile data. Ultra Code will reconnect automatically when your network returns.",
        ),
      ),
      nodes: [
        {
          id: "device",
          icon: "iphone",
          label: resolve(msg("Phone")),
          status: resolve(msg("Offline")),
          tone: "danger",
        },
        {
          id: "network",
          icon: "wifi.slash",
          label: resolve(msg("Network")),
          status: resolve(msg("Untested")),
          tone: "muted",
        },
        {
          id: "host",
          icon: "desktopcomputer",
          label: hostLabel,
          status: resolve(msg("Untested")),
          tone: "muted",
        },
      ],
      primaryAction: retryAction,
      secondaryActions: [environmentsAction],
      tip: routeInfo.hasLanRoute
        ? resolve(msg("A local Wi-Fi route can still connect even without public internet."))
        : null,
    };
  }

  // 2. Unsupported client / outdated host
  if (
    presentation.connection.phase === "unsupported" ||
    (state.lastFailure?._tag === "ConnectionBlockedError" &&
      (state.lastFailure.reason === "unsupported" || state.lastFailure.serverUpdateRequired))
  ) {
    return {
      ...base,
      issue: "outdated",
      headerLabel: resolve(msg("Update required")),
      headerTone: "danger",
      headerSymbol: "exclamationmark.triangle",
      showsProgress: false,
      headline: diagnosis?.headline ?? resolve(msg("Update required")),
      summary: resolve(
        msg`Update Ultra Code on ${{ host: hostLabel }} or this device so both versions match.`,
      ),
      nodes: [
        {
          id: "device",
          icon: "iphone",
          label: resolve(msg("Phone")),
          status: resolve(msg("Online")),
          tone: "ok",
        },
        {
          id: "network",
          icon: routeInfo.hasTailnetRoute ? "checkmark.shield" : "wifi",
          label: routeInfo.hasTailnetRoute ? "Tailscale" : resolve(msg("Network")),
          status: resolve(msg("Reached")),
          tone: "ok",
        },
        {
          id: "host",
          icon: "desktopcomputer",
          label: hostLabel,
          status: resolve(msg("Version mismatch")),
          tone: "danger",
        },
      ],
      primaryAction: environmentsAction,
      secondaryActions: [retryAction],
      tip: null,
    };
  }

  // 3. Waiting for device approval
  if (
    presentation.connection.awaitingApproval === true ||
    state.lastFailure?.reason === "approval-pending" ||
    state.lastFailure?.failureCause === "approval_pending"
  ) {
    return {
      ...base,
      issue: "approval-pending",
      headerLabel: resolve(msg("Approval needed · Tap")),
      headerTone: "warning",
      headerSymbol: "exclamationmark.triangle",
      showsProgress: false,
      headline: resolve(msg`Waiting for ${{ host: hostLabel }} to approve this device`),
      summary: resolve(
        msg`Approve this device in Settings > Sharing & access on ${{ host: hostLabel }} to continue.`,
      ),
      nodes: [
        {
          id: "device",
          icon: "iphone",
          label: resolve(msg("Phone")),
          status: resolve(msg("Online")),
          tone: "ok",
        },
        {
          id: "host",
          icon: "desktopcomputer",
          label: hostLabel,
          status: resolve(msg("Reached")),
          tone: "ok",
        },
        {
          id: "session",
          icon: "lock",
          label: resolve(msg("Approval")),
          status: resolve(msg("Pending")),
          tone: "warning",
        },
      ],
      primaryAction: retryAction,
      secondaryActions: [environmentsAction],
      tip: null,
    };
  }

  // 4. Session expired / revoked / auth failure
  if (isAuthFailure(state)) {
    return {
      ...base,
      issue: "session-expired",
      headerLabel: resolve(msg("Session expired · Tap to fix")),
      headerTone: "danger",
      headerSymbol: "exclamationmark.triangle",
      showsProgress: false,
      headline: diagnosis?.headline ?? resolve(msg("Session expired")),
      summary: resolve(
        msg`${{ host: hostLabel }} answered, but this device needs to sign in or pair again.`,
      ),
      nodes: [
        {
          id: "device",
          icon: "iphone",
          label: resolve(msg("Phone")),
          status: resolve(msg("Online")),
          tone: "ok",
        },
        {
          id: "host",
          icon: "desktopcomputer",
          label: hostLabel,
          status: resolve(msg("Reached")),
          tone: "ok",
        },
        {
          id: "session",
          icon: "lock",
          label: resolve(msg("Session")),
          status: resolve(msg("Expired")),
          tone: "danger",
        },
      ],
      primaryAction: environmentsAction,
      secondaryActions: [retryAction],
      tip: resolve(
        msg("Your saved host stays in place. Pair again or re-sign in from Environments."),
      ),
    };
  }

  // 5. Tailscale VPN off (confirmed on Android via TRANSPORT_VPN absent, or strongly suspected
  //    when a Tailscale route fails while the phone has working internet).
  const tailscaleConfirmedOff =
    routeInfo.hasTailnetRoute && networkPath.status === "online" && networkPath.vpn === "inactive";
  const tailscaleSuspectedOff =
    routeInfo.hasTailnetRoute &&
    networkPath.status === "online" &&
    networkPath.vpn !== "active" &&
    isNetworkFailure(state) &&
    !isRelayFailure(state, relayOnly);

  if (tailscaleConfirmedOff || tailscaleSuspectedOff) {
    const confirmed = tailscaleConfirmedOff;
    return {
      ...base,
      issue: "tailscale-off",
      headerLabel: confirmed
        ? resolve(msg("Tailscale off · Tap to fix"))
        : resolve(msg("Tailscale may be off · Tap to fix")),
      headerTone: "warning",
      headerSymbol: "exclamationmark.triangle",
      showsProgress: false,
      headline: confirmed
        ? resolve(msg("Tailscale VPN is off"))
        : resolve(msg("Tailscale may be off")),
      summary: confirmed
        ? resolve(
            msg`Your phone is online, but no VPN is active for ${{ host: hostLabel }}. Turn Tailscale on and Ultra Code will reconnect automatically.`,
          )
        : resolve(
            msg`Your phone is online, but ${{ host: hostLabel }} needs Tailscale. Turn Tailscale on, then return to Ultra Code.`,
          ),
      nodes: [
        {
          id: "device",
          icon: "iphone",
          label: resolve(msg("Phone")),
          status: resolve(msg("Online")),
          tone: "ok",
        },
        {
          id: "tailscale",
          icon: "exclamationmark.shield",
          label: "Tailscale",
          status: confirmed ? resolve(msg("VPN off")) : resolve(msg("Check VPN")),
          tone: "warning",
        },
        {
          id: "host",
          icon: "desktopcomputer",
          label: hostLabel,
          status: resolve(msg("Untested")),
          tone: "muted",
        },
      ],
      primaryAction: openTailscaleAction,
      secondaryActions:
        platform === "android"
          ? [vpnSettingsAction, retryAction, environmentsAction]
          : [retryAction, environmentsAction],
      tip:
        platform === "android"
          ? resolve(
              msg(
                "Tip: Enable Always-on VPN for Tailscale in Android VPN settings so app updates and reboots reconnect it automatically.",
              ),
            )
          : resolve(
              msg(
                "Open Tailscale to confirm it is connected, then return here. Ultra Code retries automatically.",
              ),
            ),
    };
  }

  // 6. Auto-recovering (fresh initial attempt or multi-route probing before any failure is recorded)
  if (state.lastFailure === null && state.phase === "connecting") {
    const multiRoute = routeInfo.routeCount > 1;
    return {
      ...base,
      issue: "auto-recovering",
      headerLabel: multiRoute
        ? resolve(msg("Checking saved routes..."))
        : resolve(msg`Reconnecting to ${{ environment: hostLabel }}`),
      headerTone: "syncing",
      headerSymbol: "arrow.triangle.2.circlepath",
      showsProgress: true,
      headline: multiRoute
        ? resolve(msg("Checking saved routes"))
        : resolve(msg`Connecting to ${{ host: hostLabel }}`),
      summary: multiRoute
        ? resolve(
            msg`Testing your saved routes to ${{ host: hostLabel }} and switching automatically if one answers.`,
          )
        : resolve(msg`Waiting for ${{ host: hostLabel }} to respond.`),
      nodes: [
        {
          id: "device",
          icon: "iphone",
          label: resolve(msg("Phone")),
          status: resolve(msg("Online")),
          tone: "ok",
        },
        {
          id: "route",
          icon: routeInfo.hasTailnetRoute ? "checkmark.shield" : "wifi",
          label: routeInfo.hasTailnetRoute ? "Tailscale" : resolve(msg("Route")),
          status: resolve(msg("Checking")),
          tone: "muted",
        },
        {
          id: "host",
          icon: "desktopcomputer",
          label: hostLabel,
          status: resolve(msg("Waiting")),
          tone: "muted",
        },
      ],
      primaryAction: retryAction,
      secondaryActions: [environmentsAction],
      tip: multiRoute
        ? resolve(msg("Only routes previously verified for this host are tried automatically."))
        : null,
    };
  }

  // 7. Reverse proxy / Tailscale Serve / TLS / unexpected HTTP response
  if (isProxyOrEndpointFailure(state)) {
    return {
      ...base,
      issue: "proxy-error",
      headerLabel: resolve(msg("Route error · Tap to fix")),
      headerTone: "danger",
      headerSymbol: "exclamationmark.triangle",
      showsProgress: false,
      headline: diagnosis?.headline ?? resolve(msg`Could not verify ${{ host: hostLabel }}`),
      summary: resolve(
        msg`The server at ${{ host: hostLabel }}'s address returned an unexpected response or TLS error. Check Tailscale Serve or your route settings.`,
      ),
      nodes: [
        {
          id: "device",
          icon: "iphone",
          label: resolve(msg("Phone")),
          status: resolve(msg("Online")),
          tone: "ok",
        },
        {
          id: "route",
          icon: routeInfo.hasTailnetRoute ? "checkmark.shield" : "wifi",
          label: routeInfo.hasTailnetRoute ? "Tailscale" : resolve(msg("Route")),
          status: resolve(msg("Reached")),
          tone: "ok",
        },
        {
          id: "host",
          icon: "desktopcomputer",
          label: hostLabel,
          status:
            state.lastFailure?.httpStatus !== undefined
              ? `HTTP ${state.lastFailure.httpStatus}`
              : resolve(msg("Proxy error")),
          tone: "danger",
        },
      ],
      primaryAction: environmentsAction,
      secondaryActions: [retryAction],
      tip: null,
    };
  }

  // 8. Relay / tunnel unavailable
  if (isRelayFailure(state, relayOnly)) {
    return {
      ...base,
      issue: "relay-unavailable",
      headerLabel: resolve(msg`${{ host: hostLabel }} tunnel offline · Tap`),
      headerTone: "warning",
      headerSymbol: "exclamationmark.triangle",
      showsProgress: false,
      headline: diagnosis?.headline ?? resolve(msg`${{ host: hostLabel }}'s tunnel is offline`),
      summary: resolve(
        msg`Make sure ${{ host: hostLabel }} is awake and Ultra Code is running on it. Ultra Code will keep retrying automatically.`,
      ),
      nodes: [
        {
          id: "device",
          icon: "iphone",
          label: resolve(msg("Phone")),
          status: resolve(msg("Online")),
          tone: "ok",
        },
        {
          id: "relay",
          icon: "point.3.connected.trianglepath.dotted",
          label: "T3 Connect",
          status: state.lastFailure?.hop === "relay" ? resolve(msg("Failed")) : resolve(msg("OK")),
          tone: state.lastFailure?.hop === "relay" ? "danger" : "ok",
        },
        {
          id: "host",
          icon: "desktopcomputer",
          label: hostLabel,
          status: resolve(msg("Offline")),
          tone: "warning",
        },
      ],
      primaryAction: retryAction,
      secondaryActions: [environmentsAction],
      tip: null,
    };
  }

  // 9. Host unreachable (asleep / Ultra host stopped / TCP refused or timeout)
  return {
    ...base,
    issue: "host-unreachable",
    headerLabel: resolve(msg`${{ host: hostLabel }} unreachable · Tap`),
    headerTone: "warning",
    headerSymbol: "exclamationmark.triangle",
    showsProgress: false,
    headline: resolve(msg`${{ host: hostLabel }} didn't answer`),
    summary:
      routeInfo.hasTailnetRoute && networkPath.vpn === "active"
        ? resolve(
            msg`Tailscale VPN is connected, but ${{ host: hostLabel }} did not respond. Check that it is awake and Ultra Code is running.`,
          )
        : resolve(msg`Check that ${{ host: hostLabel }} is awake, online, and running Ultra Code.`),
    nodes: [
      {
        id: "device",
        icon: "iphone",
        label: resolve(msg("Phone")),
        status: resolve(msg("Online")),
        tone: "ok",
      },
      {
        id: "route",
        icon: routeInfo.hasTailnetRoute ? "shield" : "wifi",
        label: routeInfo.hasTailnetRoute ? "Tailscale" : resolve(msg("Network")),
        status:
          routeInfo.hasTailnetRoute && networkPath.vpn === "active"
            ? resolve(msg("VPN on"))
            : resolve(msg("Online")),
        tone: "ok",
      },
      {
        id: "host",
        icon: "desktopcomputer",
        label: hostLabel,
        status: resolve(msg("No response")),
        tone: "warning",
      },
    ],
    primaryAction: retryAction,
    secondaryActions: [environmentsAction],
    tip: resolve(
      msg("Ultra Code keeps checking in the background and reconnects once the host answers."),
    ),
  };
}
