import { DesktopConnectionProbeSchema, type DesktopConnectionProbe } from "@t3tools/contracts/ipc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isTailscaleIpv4Address, readTailscaleStatus } from "@t3tools/tailscale";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Electron from "electron";
import * as Schema from "effect/Schema";
import * as NodeOS from "node:os";

import {
  OPEN_NETWORK_SETTINGS_CHANNEL,
  OPEN_TAILSCALE_APP_CHANNEL,
  PROBE_CONNECTION_HEALTH_CHANNEL,
} from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const MAC_NETWORK_SETTINGS_URL = "x-apple.systempreferences:com.apple.Network-Settings.extension";
const WINDOWS_VPN_SETTINGS_URL = "ms-settings:network-vpn";
const MAC_TAILSCALE_APP_PATH = "/Applications/Tailscale.app";

function hasActiveTailscaleInterface(): boolean {
  try {
    const interfaces = NodeOS.networkInterfaces();
    for (const [interfaceName, addresses] of Object.entries(interfaces)) {
      if (!addresses) continue;
      const matches = addresses.some(
        (address) =>
          !address.internal &&
          (address.family === "IPv6"
            ? /^fd7a:115c:a1e0:/iu.test(address.address)
            : /^tailscale(?:\d+|ipv[46])?$/iu.test(interfaceName) &&
              isTailscaleIpv4Address(address.address)),
      );
      if (matches) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function normalizeDesktopPlatform(platform: NodeJS.Platform): DesktopConnectionProbe["platform"] {
  if (platform === "darwin" || platform === "win32") {
    return platform;
  }
  return "linux";
}

export const probeConnectionHealth = DesktopIpc.makeIpcMethod({
  channel: PROBE_CONNECTION_HEALTH_CHANNEL,
  payload: Schema.Void,
  result: DesktopConnectionProbeSchema,
  handler: Effect.fn("desktop.ipc.connectionRecovery.probeConnectionHealth")(function* () {
    const hostPlatform = yield* HostProcess.Platform;
    const platform = normalizeDesktopPlatform(hostPlatform);
    const hasTailscaleInterface = hasActiveTailscaleInterface();

    const tailscaleState: DesktopConnectionProbe["tailscaleState"] =
      yield* readTailscaleStatus.pipe(
        Effect.provide(NodeServices.layer),
        Effect.map((status): DesktopConnectionProbe["tailscaleState"] => {
          if (status.running === true) return "running";
          if (status.running === false) return "stopped";
          return hasTailscaleInterface ? "running" : "unknown";
        }),
        Effect.catch((error): Effect.Effect<DesktopConnectionProbe["tailscaleState"]> => {
          if (error._tag === "TailscaleCommandExitError") {
            if (error.stderrDiagnostic === "not-logged-in") return Effect.succeed("needs-login");
            if (error.stderrDiagnostic === "not-running") return Effect.succeed("stopped");
          }
          return Effect.succeed(hasTailscaleInterface ? "running" : "unknown");
        }),
      );

    return {
      tailscaleState,
      hasTailscaleInterface,
      platform,
      canOpenTailscale: platform === "darwin" || platform === "win32",
      canOpenNetworkSettings: platform === "darwin" || platform === "win32",
    } satisfies DesktopConnectionProbe;
  }),
});

export const openTailscaleApp = DesktopIpc.makeIpcMethod({
  channel: OPEN_TAILSCALE_APP_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.connectionRecovery.openTailscaleApp")(function* () {
    const hostPlatform = yield* HostProcess.Platform;
    if (hostPlatform === "darwin") {
      return yield* Effect.promise(async () => {
        try {
          const openError = await Electron.shell.openPath(MAC_TAILSCALE_APP_PATH);
          if (openError === "") return true;
        } catch {
          // Fall through to Network settings.
        }
        return Electron.shell.openExternal(MAC_NETWORK_SETTINGS_URL).then(
          () => true,
          () => false,
        );
      });
    }
    if (hostPlatform === "win32") {
      return yield* Effect.promise(() =>
        Electron.shell.openExternal(WINDOWS_VPN_SETTINGS_URL).then(
          () => true,
          () => false,
        ),
      );
    }
    return false;
  }),
});

export const openNetworkSettings = DesktopIpc.makeIpcMethod({
  channel: OPEN_NETWORK_SETTINGS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.connectionRecovery.openNetworkSettings")(function* () {
    const hostPlatform = yield* HostProcess.Platform;
    const target =
      hostPlatform === "darwin"
        ? MAC_NETWORK_SETTINGS_URL
        : hostPlatform === "win32"
          ? WINDOWS_VPN_SETTINGS_URL
          : null;
    if (target === null) return false;
    return yield* Effect.promise(() =>
      Electron.shell.openExternal(target).then(
        () => true,
        () => false,
      ),
    );
  }),
});
