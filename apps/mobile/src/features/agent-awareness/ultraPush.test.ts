import { RemoteEnvironmentAuthorization } from "@t3tools/client-runtime/authorization";
import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentId, ThreadId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import { directPushBase, syncUltraPush, fetchQuestionContext } from "./ultraPushHttp";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  initialUltraPushPreferences,
  isUltraPushPreferences,
  serializePushUpdates,
  ultraPushBaseUrl,
} from "./ultraPush";
import { routeAgentNotificationResponseOnce } from "./notificationPayload";

describe("direct Ultra notifications", () => {
  const environmentId = EnvironmentId.make("mini");
  const directConnection = { connectionId: "direct-1", httpBaseUrl: "https://mini.test" };
  const target: PreparedConnection = {
    environmentId,
    label: "Mini",
    httpBaseUrl: directConnection.httpBaseUrl,
    socketUrl: "wss://mini.test/ws",
    target: new BearerConnectionTarget({
      environmentId,
      label: "Mini",
      connectionId: directConnection.connectionId,
    }),
    httpAuthorization: { _tag: "Bearer", token: "fixture-session" },
  };
  const directAuth = {
    _tag: "Dpop",
    accessToken: "expired",
    expiresAtEpochMs: 0,
    directConnection,
  } as const;
  const paired = { ...target, httpAuthorization: directAuth };
  function harness(send: typeof fetch) {
    const renew = vi.fn<
      RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]["authorizeDirectDpopHttp"]
    >((connection, rejected) =>
      Effect.succeed({
        ...directAuth,
        directConnection: connection,
        accessToken: rejected ? "renewed" : "current",
      }),
    );
    const proof = vi.fn<ManagedRelay.ManagedRelayDpopSigner["Service"]["createProof"]>((input) =>
      Effect.succeed("proof-" + input.accessToken),
    );
    const execute = <A, E>(
      operation: Effect.Effect<A, E, Effect.Services<ReturnType<typeof syncUltraPush>>>,
    ) =>
      operation.pipe(
        Effect.provide(layerRemoteHttpClient(send)),
        Effect.provideService(ManagedRelay.ManagedRelayDpopSigner, {
          thumbprint: Effect.succeed("thumbprint"),
          createProof: proof,
        }),
        Effect.provideService(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
          authorizeDirectDpopHttp: renew,
        } as unknown as RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]),
        Effect.orElseSucceed(() => false),
        Effect.runPromise,
      );
    const run = (...args: Parameters<typeof syncUltraPush>) => execute(syncUltraPush(...args));
    return { run, renew, proof, execute };
  }
  const preferences = { ...initialUltraPushPreferences, enabled: true, question: false };
  it("only sends request identity to the paired host and tolerates older hosts", async () => {
    const lookup = {
      threadId: ThreadId.make("thread"),
      requestId: RuntimeRequestId.make("request"),
    };
    const context = {
      pending: [],
      waiting: [],
      decisions: [
        {
          threadId: "prior",
          requestId: "earlier",
          title: "Rules",
          question: "Which?",
          answer: "Short",
          exact: true,
        },
      ],
    };
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(context))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const { execute } = harness(send);
    expect(await execute(fetchQuestionContext(paired, lookup))).toEqual(context);
    const [url, init] = send.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://mini.test/api/ultra/push/question-context");
    expect(await new Response(init?.body).json()).toEqual(lookup);
    expect(await execute(fetchQuestionContext(paired, lookup))).toBeNull();
  });
  it("requires explicit consent and valid preferences", () => {
    expect(initialUltraPushPreferences.enabled).toBe(false);
    expect(isUltraPushPreferences(preferences)).toBe(true);
    expect(isUltraPushPreferences({ ...preferences, enabled: "false" })).toBe(false);
    expect(isUltraPushPreferences({ enabled: true })).toBe(false);
    expect(isUltraPushPreferences(null)).toBe(false);
  });
  it("allows HTTPS and encrypted tailnet routes only", () => {
    expect(ultraPushBaseUrl("https://mini.test/prefix/")).toBe("https://mini.test/prefix");
    expect(ultraPushBaseUrl("http://100.114.101.54:3773/")).toBe("http://100.114.101.54:3773");
    for (const url of [
      "invalid",
      "http://100.63.1.2",
      "http://100.128.1.2",
      "http://100.64.1.2.example.org",
      "http://192.168.1.1",
      "https://user@test",
      "https://test?token=x",
      "file:///tmp",
    ]) {
      expect(ultraPushBaseUrl(url)).toBeNull();
    }
  });
  it.each(["ios", "android"] as const)(
    "sends native %s token with rich support and private defaults",
    async (platform) => {
      const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
      const device = { platform, token: "fixture-device" };
      expect(await harness(send).run(target, preferences, device)).toBe(true);
      const [url, init] = send.mock.calls[0] ?? [];
      expect(String(url)).toBe("https://mini.test/api/ultra/push/register");
      expect(init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error" });
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-session");
      expect(await new Response(init?.body).json()).toEqual({
        ...device,
        rich: true,
        threadAlerts: true,
        preferences: {
          approval: true,
          question: false,
          completion: true,
          failure: true,
          previews: false,
          progress: false,
        },
      });
    },
  );
  it("keeps rich delivery when a paired host predates thread alerts or tag watches", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const device = { platform: "ios", token: "fixture-device" } as const;
    expect(
      await harness(send).run(target, preferences, device, { startToken: "fixture-start" }),
    ).toBe(true);
    const bodies = await Promise.all(
      send.mock.calls.map(([, init]) => new Response(init?.body).json()),
    );
    const rich = {
      ...device,
      rich: true,
      preferences: {
        approval: true,
        question: false,
        completion: true,
        failure: true,
        previews: false,
        progress: false,
      },
    };
    const watching = { ...rich, tagWatch: true, startToken: "fixture-start" };
    expect(bodies).toEqual([{ ...watching, threadAlerts: true }, watching, rich]);
  });
  it("asks for usage reset alerts without losing rich delivery on hosts that predate them", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const device = { platform: "ios", token: "fixture-device" } as const;
    const { run } = harness(send);
    expect(await run(target, { ...preferences, usageReset: true }, device)).toBe(true);
    expect(await run(target, { ...preferences, usageReset: true }, device)).toBe(false);
    const bodies = await Promise.all(
      send.mock.calls.map(([, init]) => new Response(init?.body).json()),
    );
    const rich = {
      ...device,
      rich: true,
      preferences: {
        approval: true,
        question: false,
        completion: true,
        failure: true,
        previews: false,
        progress: false,
      },
    };
    const resets = { ...rich, preferences: { ...rich.preferences, usageReset: true } };
    expect(bodies).toEqual([
      { ...resets, threadAlerts: true },
      { ...resets, threadAlerts: true },
      resets,
      { ...rich, threadAlerts: true },
      rich,
    ]);
  });
  it("retains basic delivery on old hosts without reporting rich opt-ins as active", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const device = { platform: "android", token: "fixture-device" } as const;
    expect(
      await harness(send).run(target, { ...preferences, progress: true, previews: true }, device),
    ).toBe(false);
    const basic = { approval: true, question: false, completion: true, failure: true };
    expect(
      await Promise.all(send.mock.calls.map(([, init]) => new Response(init?.body).json())),
    ).toEqual([
      {
        ...device,
        rich: true,
        threadAlerts: true,
        preferences: { ...basic, progress: true, previews: true },
      },
      { ...device, rich: true, preferences: { ...basic, progress: true, previews: true } },
      { ...device, preferences: basic },
    ]);
  });
  it("removes the registration on permission loss or disable without sending the token", async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const { run } = harness(send);
    await run(target, preferences, null);
    await run(target, initialUltraPushPreferences, { platform: "ios", token: "unused" });
    expect(
      await Promise.all(
        send.mock.calls.map(async ([url, init]) => [
          String(url),
          await new Response(init?.body).text(),
        ]),
      ),
    ).toEqual(
      Array.from({ length: 2 }, () => ["https://mini.test/api/ultra/push/unregister", "{}"]),
    );
  });
  it("rejects relay, cookie, mismatched credential and insecure destinations", async () => {
    const send = vi.fn<typeof fetch>();
    const { run, renew, proof } = harness(send);
    for (const invalid of [
      { ...paired, target: new RelayConnectionTarget({ environmentId, label: "relay" }) },
      { ...paired, httpAuthorization: null },
      {
        ...paired,
        httpAuthorization: { _tag: "Dpop" as const, accessToken: "relay", expiresAtEpochMs: 0 },
      },
      { ...paired, httpBaseUrl: "https://other.test" },
      {
        ...paired,
        httpAuthorization: {
          ...directAuth,
          directConnection: { ...directConnection, connectionId: "other" },
        },
      },
      { ...target, httpBaseUrl: "http://unsafe.test" },
    ]) {
      expect(directPushBase(invalid)).toBeNull();
      expect(await run(invalid, preferences, { platform: "ios", token: "private" })).toBe(false);
    }
    expect(send).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
    expect(proof).not.toHaveBeenCalled();
  });
  it.each(["register", "unregister"])(
    "signs direct DPoP %s and renews a rejected credential once",
    async (action) => {
      const send = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
        .mockResolvedValueOnce(new Response(null, { status: 204 }));
      const { run, renew, proof } = harness(send);
      const url = "https://mini.test/api/ultra/push/" + action;
      expect(
        await run(
          paired,
          preferences,
          action === "register" ? { platform: "android", token: "private" } : null,
        ),
      ).toBe(true);
      expect(renew.mock.calls).toEqual([
        [directConnection, undefined],
        [directConnection, "current"],
      ]);
      expect(proof.mock.calls).toEqual(
        ["current", "renewed"].map((accessToken) => [{ url, method: "POST", accessToken }]),
      );
      expect(
        send.mock.calls.map(([address, init]) => {
          const headers = new Headers(init?.headers);
          return [String(address), headers.get("authorization"), headers.get("dpop")];
        }),
      ).toEqual([
        [url, "DPoP current", "proof-current"],
        [url, "DPoP renewed", "proof-renewed"],
      ]);
    },
  );
  it("never reports unsupported or unreachable endpoints as ready", async () => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error("offline"));
    expect(await harness(send).run(target, preferences, null)).toBe(false);
    expect(await harness(send).run(target, preferences, null)).toBe(false);
  });
  it("serializes token changes and opt-out while a write is in progress", async () => {
    let enabled = true;
    const writes: boolean[] = [];
    const updates = serializePushUpdates(
      async () => {
        const current = enabled;
        await Promise.resolve();
        writes.push(current);
      },
      () => {
        throw new Error("unexpected failure");
      },
    );
    const first = updates.refresh();
    void updates.refresh();
    enabled = false;
    void updates.refresh();
    await first;
    updates.dispose();
    await updates.refresh();
    expect(writes).toEqual([true, false]);
  });
  it("opens the thread once for repeated deliveries with different transport IDs", () => {
    const navigate = vi.fn();
    const handledResponseIds = new Set<string>();
    for (const identifier of ["first", "retry"]) {
      const data = {
        eventId: "turn-finished",
        environmentId: "mini",
        threadId: "a/b",
        kind: "completed",
      };
      routeAgentNotificationResponseOnce({
        handledResponseIds,
        navigate,
        response: { notification: { request: { identifier, content: { data } } } },
      });
    }
    expect(navigate.mock.calls).toEqual([["/threads/mini/a%2Fb"]]);
  });
});
