import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  ConnectionTransientError,
  SshConnectionTarget,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopConnectionProbe } from "@t3tools/contracts/ipc";
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";

import { mSource } from "gt-react";

import type { EnvironmentPresentation } from "../../state/environments";
import {
  deriveDesktopConnectionRecovery,
  selectSidebarRecoveryEnvironment,
} from "./desktopConnectionRecovery.logic";

const ENV_MAC_MINI = EnvironmentId.make("env-mac-mini");
const ENV_LOCAL = EnvironmentId.make("env-local");

function makeEnv(
  input: {
    readonly id?: EnvironmentId;
    readonly label?: string;
    readonly httpBaseUrl?: string;
    readonly phase?: EnvironmentPresentation["connection"]["phase"];
    readonly ssh?: boolean;
  } = {},
): EnvironmentPresentation {
  const id = input.id ?? ENV_MAC_MINI;
  const label = input.label ?? "Mac mini";
  const target = input.ssh
    ? new SshConnectionTarget({ environmentId: id, label, connectionId: "ssh-1" })
    : new BearerConnectionTarget({ environmentId: id, label, connectionId: "conn-1" });
  const httpBaseUrl =
    input.httpBaseUrl ?? "https://archduke-avacado-odyssey.tail9c2f98.ts.net:9443";
  return {
    environmentId: id,
    label,
    entry: {
      environmentId: id,
      enabled: true,
      target,
      profile: input.ssh
        ? Option.none()
        : Option.some({
            _tag: "BearerConnectionProfile",
            connectionId: "conn-1",
            httpBaseUrl,
          }),
    },
    connection: {
      phase: input.phase ?? "reconnecting",
      error: null,
      traceId: null,
      awaitingApproval: false,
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

const MAC_PROBE_STOPPED: DesktopConnectionProbe = {
  tailscaleState: "stopped",
  hasTailscaleInterface: false,
  platform: "darwin",
  canOpenTailscale: true,
  canOpenNetworkSettings: true,
};

describe("deriveDesktopConnectionRecovery", () => {
  it("diagnoses confirmed Tailscale stopped on macOS with Open Tailscale and Network settings", () => {
    const model = deriveDesktopConnectionRecovery({
      environment: makeEnv(),
      state: makeState({
        lastFailure: new ConnectionTransientError({ reason: "network", detail: "ENOTFOUND" }),
      }),
      diagnosis: null,
      probe: MAC_PROBE_STOPPED,
      resolve: mSource,
    });

    expect(model?.issue).toBe("tailscale-off");
    expect(model?.title).toBe("Tailscale is off on this Mac");
    expect(model?.pillLabel).toBe("Tailscale off · Mac mini");
    expect(model?.primaryAction.kind).toBe("open-tailscale");
    expect(model?.secondaryAction?.kind).toBe("open-network-settings");
  });

  it("diagnoses Tailscale needs-login distinctly", () => {
    const model = deriveDesktopConnectionRecovery({
      environment: makeEnv(),
      state: makeState({
        lastFailure: new ConnectionTransientError({ reason: "network", detail: "ENOTFOUND" }),
      }),
      diagnosis: null,
      probe: { ...MAC_PROBE_STOPPED, tailscaleState: "needs-login" },
      resolve: mSource,
    });

    expect(model?.issue).toBe("tailscale-needs-login");
    expect(model?.title).toBe("Tailscale needs sign-in");
    expect(model?.primaryAction.kind).toBe("open-tailscale");
  });

  it("uses inferred phrasing on web or sandboxed builds without CLI probe", () => {
    const model = deriveDesktopConnectionRecovery({
      environment: makeEnv(),
      state: makeState({
        lastFailure: new ConnectionTransientError({ reason: "network", detail: "Failed to fetch" }),
      }),
      diagnosis: null,
      probe: null,
      resolve: mSource,
    });

    expect(model?.issue).toBe("tailscale-off");
    expect(model?.title).toBe("Tailscale may be off");
    expect(model?.primaryAction.kind).toBe("retry");
  });

  it("reports host unreachable when Tailscale is running and host times out", () => {
    const model = deriveDesktopConnectionRecovery({
      environment: makeEnv(),
      state: makeState({
        lastFailure: new ConnectionTransientError({ reason: "timeout", detail: "Timed out" }),
      }),
      diagnosis: null,
      probe: { ...MAC_PROBE_STOPPED, tailscaleState: "running", hasTailscaleInterface: true },
      resolve: mSource,
    });

    expect(model?.issue).toBe("host-unreachable");
    expect(model?.hops[1]?.status).toBe("Connected");
    expect(model?.hops[2]?.status).toBe("No response");
  });

  it("classifies local loopback host stopped and SSH tunnel drops", () => {
    const local = deriveDesktopConnectionRecovery({
      environment: makeEnv({
        id: ENV_LOCAL,
        label: "This Mac",
        httpBaseUrl: "http://127.0.0.1:3773",
      }),
      state: makeState({
        lastFailure: new ConnectionTransientError({ reason: "network", detail: "ECONNREFUSED" }),
      }),
      diagnosis: null,
      probe: MAC_PROBE_STOPPED,
      resolve: mSource,
    });
    expect(local?.issue).toBe("local-host-stopped");

    const ssh = deriveDesktopConnectionRecovery({
      environment: makeEnv({ ssh: true }),
      state: makeState({
        lastFailure: new ConnectionTransientError({ reason: "transport", detail: "SSH closed" }),
      }),
      diagnosis: null,
      probe: MAC_PROBE_STOPPED,
      resolve: mSource,
    });
    expect(ssh?.issue).toBe("ssh-error");
  });
});

describe("selectSidebarRecoveryEnvironment", () => {
  it("never duplicates the environment currently showing a composer banner", () => {
    const failureState = makeState({
      lastFailure: new ConnectionTransientError({ reason: "network", detail: "ENOTFOUND" }),
    });
    const macMini = { environment: makeEnv({ id: ENV_MAC_MINI }), state: failureState };
    const local = {
      environment: makeEnv({
        id: ENV_LOCAL,
        label: "This Mac",
        httpBaseUrl: "http://127.0.0.1:3773",
      }),
      state: failureState,
    };

    // When viewing a thread on Mac mini, sidebar pill must suppress Mac mini.
    expect(selectSidebarRecoveryEnvironment([macMini], ENV_MAC_MINI)).toBeNull();

    // When viewing a thread on Mac mini while a different host also fails, show only the other host.
    expect(
      selectSidebarRecoveryEnvironment([macMini, local], ENV_MAC_MINI)?.environment.environmentId,
    ).toBe(ENV_LOCAL);

    // When not viewing a failing thread (e.g. Home / Settings), show Mac mini in the sidebar pill.
    expect(selectSidebarRecoveryEnvironment([macMini], null)?.environment.environmentId).toBe(
      ENV_MAC_MINI,
    );
  });
});
