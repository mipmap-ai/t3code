import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UltraBot } from "@t3tools/contracts/scheduledTask";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import * as BotManagementService from "../bots/BotManagementService.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as BotMcpHttpServer from "./BotMcpHttpServer.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";

const bot = (id: string, name: string): UltraBot => ({
  id,
  name,
  description: `${name} description`,
  instructions: "Do the job",
  enabled: true,
  projectId: ProjectId.make("project-bot-mcp"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "plan",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
  mcpTool: { enabled: true },
});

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
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-bot-mcp")),
      getDescriptor: Effect.die("unused"),
    }),
  ),
  Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect(
  "serves exposed Bots only to a session bearer and keeps listed names bound to their Bot",
  () =>
    Effect.gen(function* () {
      const registry = yield* makeRegistry;
      const bots = [bot("bot-a", "Reviewer")];
      const drivers = new Map([
        [ProviderInstanceId.make("codex"), "codex"],
        [ProviderInstanceId.make("opencode"), "opencode"],
      ]);
      const invoked: Array<{ readonly botId: string; readonly task: string }> = [];
      const services = Layer.mergeAll(
        Layer.succeed(McpSessionRegistry.McpSessionRegistry, registry),
        Layer.succeed(ScheduledTaskService.ScheduledTaskService, {
          list: () => Effect.succeed({ bots, tasks: [] }),
        } as unknown as ScheduledTaskService.ScheduledTaskService["Service"]),
        Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
          get: (instanceId: ProviderInstanceId) =>
            Effect.succeed({ driver: drivers.get(instanceId) }),
        } as unknown as ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]),
        Layer.succeed(BotManagementService.BotManagementService, {
          invokeExposed: (
            _scope: unknown,
            input: { readonly botId: string; readonly task: string },
          ) =>
            Effect.sync(() => {
              invoked.push({ botId: input.botId, task: input.task });
              return { status: "running", botId: input.botId, threadId: "thread:bot-run" };
            }),
        } as unknown as BotManagementService.BotManagementService["Service"]),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(
        BotMcpHttpServer.layerRoute.pipe(Layer.provide(services)),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));

      const issue = (threadId: string, instance: string) =>
        registry
          .issue({
            threadId: ThreadId.make(threadId),
            providerInstanceId: ProviderInstanceId.make(instance),
            capabilities: new Set(),
          })
          .pipe(Effect.map((issued) => issued.config.authorizationHeader));
      const codex = yield* issue("thread-codex", "codex");
      const opencode = yield* issue("thread-opencode", "opencode");

      const post = (body: unknown, headers: Record<string, string> = { authorization: codex }) =>
        Effect.promise(async () => {
          const response = await handler(
            new Request("http://127.0.0.1/mcp/bots", {
              method: "POST",
              headers: { "content-type": "application/json", ...headers },
              body: typeof body === "string" ? body : JSON.stringify(body),
            }),
          );
          const text = await response.text();
          return { status: response.status, json: text ? JSON.parse(text) : undefined };
        });
      const rpc = (method: string, params?: unknown, authorization = codex) =>
        post({ jsonrpc: "2.0", id: 1, method, params }, { authorization });
      const listNames = (authorization = codex) =>
        rpc("tools/list", undefined, authorization).pipe(
          Effect.map(({ json }) => json.result.tools.map((tool: { name: string }) => tool.name)),
        );

      expect(
        (yield* post(
          { jsonrpc: "2.0", id: 1, method: "ping" },
          {
            authorization: codex,
            origin: "https://evil.example",
          },
        )).status,
      ).toBe(403);
      expect(
        (yield* post({ jsonrpc: "2.0", id: 1, method: "ping" }, { authorization: "Bearer nope" }))
          .status,
      ).toBe(401);

      const init = yield* rpc("initialize", { protocolVersion: "2025-06-18" });
      expect(init.json.result).toMatchObject({
        protocolVersion: BotMcpHttpServer.BOT_MCP_PROTOCOL_VERSION,
        serverInfo: { name: "ultra-bots" },
      });
      expect((yield* rpc("server/discover")).json.error.code).toBe(-32601);
      const batch = yield* post([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
      expect([batch.status, batch.json.error.code]).toEqual([400, -32600]);
      const notification = yield* post({ jsonrpc: "2.0", method: "notifications/initialized" });
      expect([notification.status, notification.json]).toEqual([202, undefined]);

      expect(yield* listNames()).toEqual(["Reviewer"]);
      const called = yield* rpc("tools/call", { name: "Reviewer", arguments: { task: "Check" } });
      expect(called.json.result).toMatchObject({
        content: [{ type: "text" }],
        structuredContent: { status: "running", botId: "bot-a" },
      });
      const empty = yield* rpc("tools/call", { name: "Reviewer", arguments: { task: " " } });
      expect(empty.json.result.isError).toBe(true);

      // A rename after listing frees the old name for another Bot; this credential keeps it bound.
      bots[0] = { ...bots[0]!, mcpTool: { enabled: true, name: "Auditor" } };
      bots.push(bot("bot-b", "Reviewer"));
      expect(yield* listNames()).toEqual(["Auditor"]);
      yield* rpc("tools/call", { name: "Reviewer", arguments: { task: "Again" } });
      expect(invoked).toEqual([
        { botId: "bot-a", task: "Check" },
        { botId: "bot-a", task: "Again" },
      ]);
      expect(
        (yield* rpc("tools/call", { name: "Unlisted", arguments: { task: "x" } })).json.error.code,
      ).toBe(-32602);

      // OpenCode sessions get no Bot tools.
      expect(yield* listNames(opencode)).toEqual([]);
    }).pipe(Effect.scoped),
);
