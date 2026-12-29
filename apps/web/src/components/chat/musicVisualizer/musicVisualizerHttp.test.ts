import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  SshConnectionTarget,
  BearerConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";

import { expect, it, vi } from "vite-plus/test";
import { fetchMusicNowPlaying } from "./useMusicNowPlaying";
import { runFftStream } from "./useMusicFftStream";
import { BANDS } from "./musicVisualizerEngine";

import * as musicHost from "./musicHost";

const id = EnvironmentId.make("service");
const base = "http://127.0.0.1:4321";
const host: PreparedConnection = {
  environmentId: id,
  label: "Service",
  httpBaseUrl: base,
  socketUrl: "ws://127.0.0.1:4321/ws",
  target: new BearerConnectionTarget({
    environmentId: id,
    label: "Service",
    connectionId: "paired",
  }),
  httpAuthorization: { _tag: "Bearer", token: "fixture" },
};
it("reads Spotify and streams bands through the paired local service without a primary", async () => {
  using _host = vi.spyOn(musicHost, "readMusicHost").mockReturnValue(host);
  vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentEnabled: () => false } });
  try {
    const paths: string[] = [];
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(request.headers.get("authorization")).toBe("Bearer fixture");
      const url = new URL(request.url);
      expect(url.origin).toBe(base);
      paths.push(url.pathname);
      if (url.pathname.endsWith("/now-playing"))
        return Response.json({ source: "spotify", playing: true });
      return new Response(
        "data: " + JSON.stringify({ bands: Array(BANDS).fill(0.5), rms: 0.25 }) + "\n\n",
      );
    });
    const buffer = { bands: new Float32Array(BANDS), rms: 0, connected: false, lastFrameAtMs: 0 };
    const onFrame = vi.fn();
    await Promise.all([
      fetchMusicNowPlaying().then((snapshot) =>
        expect(snapshot).toMatchObject({ playing: true, source: "spotify" }),
      ),
      runFftStream(buffer, onFrame, new AbortController().signal),
    ]);
    expect(paths.sort()).toEqual([
      "/api/music-visualizer/fft-stream",
      "/api/music-visualizer/now-playing",
    ]);
    expect(onFrame).toHaveBeenCalledOnce();
    expect(buffer.bands[0]).toBe(0.5);
    expect(buffer.rms).toBe(0.25);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("does not mistake an SSH tunnel, a remote host or ambiguous pairings for local audio", () => {
  const tunnel = {
    ...host,
    target: new SshConnectionTarget({ environmentId: id, label: "SSH", connectionId: "ssh" }),
  };
  const remote = { ...host, httpBaseUrl: "https://remote.example" };
  expect(musicHost.selectMusicHost([tunnel, remote])).toBeNull();
  expect(musicHost.selectMusicHost([remote, host, tunnel])).toBe(host);
  expect(
    musicHost.selectMusicHost([host, { ...host, httpBaseUrl: "http://localhost:4444" }]),
  ).toBeNull();
});

it("keeps browser playback on the primary origin without sending paired credentials", async () => {
  vi.stubGlobal("window", { location: new URL("https://primary.example/") });
  try {
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      expect(request.url).toBe("https://primary.example/api/music-visualizer/now-playing");
      expect(request.headers.has("authorization")).toBe(false);
      return Response.json({ source: "apple-music", playing: true });
    });
    expect((await fetchMusicNowPlaying()).source).toBe("apple-music");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("uses the renewed device session for Spotify polling and FFT reconnects after expiry", async () => {
  const directConnection = { connectionId: "paired", httpBaseUrl: base };
  const expired = {
    _tag: "Dpop",
    directConnection,
    accessToken: "expired",
    expiresAtEpochMs: 1,
  } as const;
  using _host = vi
    .spyOn(musicHost, "readMusicHost")
    .mockReturnValue({ ...host, httpAuthorization: expired });
  const services = Context.makeUnsafe(
    new Map<string, unknown>([
      [
        RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.key,
        {
          authorizeDirectDpopHttp: (connection: typeof directConnection) => {
            expect(connection).toEqual(directConnection);
            return Effect.succeed({
              ...expired,
              accessToken: "renewed",
              expiresAtEpochMs: 4_102_444_800_000,
            });
          },
        },
      ],
      [
        ManagedRelay.ManagedRelayDpopSigner.key,
        {
          createProof: ({ url, accessToken }: { url: string; accessToken: string }) =>
            Effect.succeed(accessToken + ":" + url),
        },
      ],
    ]),
  );
  const get = appAtomRegistry.get.bind(appAtomRegistry);
  using _registry = vi
    .spyOn(appAtomRegistry, "get")
    .mockImplementation((atom) =>
      atom === connectionAtomRuntime ? AsyncResult.success(services) : get(atom),
    );
  vi.stubGlobal("window", { desktopBridge: { getLocalEnvironmentEnabled: () => false } });
  try {
    using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (
        request.headers.get("authorization") !== "DPoP renewed" ||
        request.headers.get("dpop") !== "renewed:" + request.url
      )
        return new Response(null, { status: 401 });
      if (request.url.endsWith("/now-playing"))
        return Response.json({ source: "spotify", playing: true });
      return new Response(
        "data: " + JSON.stringify({ bands: Array(BANDS).fill(0.8), rms: 0.4 }) + "\n\n",
      );
    });
    const buffer = { bands: new Float32Array(BANDS), rms: 0, connected: false, lastFrameAtMs: 0 };
    const [snapshot] = await Promise.all([
      fetchMusicNowPlaying(),
      runFftStream(buffer, vi.fn(), new AbortController().signal),
    ]);
    expect(snapshot.playing).toBe(true);
    expect(buffer.rms).toBe(0.4);
    expect(_fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
