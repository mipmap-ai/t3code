import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ForwardedSendMcpHttpServer from "./ForwardedSendMcpHttpServer.ts";
import { ForwardedSends } from "./ForwardedSends.ts";
import { ForwardedSendStore } from "./ForwardedSendStore.ts";

// The web handler runs on the real clock, so pin the registry's own.
const makeRegistry = McpSessionRegistry.__testing.make({ now: () => 1_000 }).pipe(
  Effect.provideService(
    HttpServer.HttpServer,
    HttpServer.HttpServer.of({
      address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
      serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
    }),
  ),
  Effect.provideService(
    ServerEnvironment.ServerEnvironment,
    ServerEnvironment.ServerEnvironment.of({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
      getDescriptor: Effect.die("unused"),
    }),
  ),
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("lets only the review Bot's Auto thread send, and only for the run under review", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry;
    const state = {
      botId: "bot-review" as string | undefined,
      runtimeMode: "auto",
      runs: [{ status: "running", userMessageId: "bot-message:forwarded-send:request-1" }],
    };
    const reviewed: Array<unknown> = [];
    const { handler, dispose } = HttpRouter.toWebHandler(
      ForwardedSendMcpHttpServer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, {
              getThread: () => Effect.sync(() => ({ runtimeMode: state.runtimeMode })),
              getThreadRecords: () => Effect.sync(() => ({ runs: state.runs })),
            } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
            Layer.succeed(ForwardedSendStore, {
              hidden: Effect.sync(() => ({
                botId: state.botId,
                threadIds: new Set([ThreadId.make("thread-review")]),
              })),
            } as unknown as ForwardedSendStore["Service"]),
            Layer.succeed(ForwardedSends, {
              sendReviewed: (input: unknown) =>
                Effect.sync(() => {
                  reviewed.push(input);
                  return { outcome: "sent" };
                }),
            } as unknown as ForwardedSends["Service"]),
          ),
        ),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));

    const issue = (threadId: string) =>
      registry
        .issue({
          threadId: ThreadId.make(threadId),
          providerInstanceId: ProviderInstanceId.make("claude"),
          capabilities: new Set(),
        })
        .pipe(Effect.map((issued) => issued.config.authorizationHeader));
    const rpc = (authorization: string, method: string, params?: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request("http://127.0.0.1/mcp/forwarded", {
            method: "POST",
            headers: { "content-type": "application/json", authorization },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          }),
        );
        const body = await response.text();
        return { status: response.status, json: body ? JSON.parse(body) : undefined };
      });
    const send = { threadId: "thread-target", message: "Go" };
    const call = (authorization: string) =>
      rpc(authorization, "tools/call", { name: "send_to_thread", arguments: send });
    const refused = (authorization: string) =>
      call(authorization).pipe(Effect.map(({ json }) => json.result.isError === true));

    const review = yield* issue("thread-review");
    const other = yield* issue("thread-other");
    expect((yield* rpc("Bearer nope", "tools/list")).status).toBe(401);
    expect((yield* rpc(other, "tools/list")).json.result.tools).toEqual([]);
    expect(yield* refused(other)).toBe(true);
    const listed = (yield* rpc(review, "tools/list")).json.result.tools;
    expect(listed.map(({ name }: { readonly name: string }) => name)).toEqual(["send_to_thread"]);

    const running = state.runs;
    for (const runs of [
      [],
      [{ ...running[0]!, status: "completed" }],
      [{ ...running[0]!, userMessageId: "message:typed-by-user" }],
      [...running, ...running],
    ]) {
      state.runs = runs;
      expect(yield* refused(review)).toBe(true);
    }
    state.runs = running;
    state.runtimeMode = "full-access";
    expect(yield* refused(review)).toBe(true);
    state.runtimeMode = "auto";
    state.botId = undefined;
    expect(yield* refused(review)).toBe(true);
    expect(reviewed).toEqual([]);

    state.botId = "bot-review";
    expect(yield* call(review)).toEqual({
      status: 200,
      json: {
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: '{"status":"sent"}' }],
          structuredContent: { status: "sent" },
        },
      },
    });
    expect(reviewed).toEqual([{ requestId: "request-1", ...send }]);
  }).pipe(Effect.scoped),
);
