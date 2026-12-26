import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import * as McpClient from "effect/ai/McpClient";
import * as McpProtocol from "effect/ai/McpProtocol";
import type * as McpSchema from "effect/ai/McpSchema";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as McpClientOAuth from "../mcp/McpClientOAuth.ts";
import * as ServerSettings from "../serverSettings.ts";

const endpoint = "https://mcp.openrouter.ai/mcp";
const job = Schema.Struct({
  job_id: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
});
const parse = Schema.decodeUnknownOption(Schema.fromJsonString(job));

export function videoResponse(
  result: Pick<McpSchema.CallToolResult, "content" | "isError" | "structuredContent">,
) {
  if (result.isError) return;
  const data = result.structuredContent;
  const text = result.content.find((part) => part.type === "text");
  const parsed = parse(text?.text);
  const state =
    data && Schema.is(job)(data) && (data.job_id || data.status)
      ? data
      : parsed._tag === "Some"
        ? parsed.value
        : undefined;
  if (state?.status && ["failed", "expired", "cancelled"].includes(state.status)) return;
  const link = result.content.find((part) => part.type === "resource_link");
  if (link) {
    const url = URL.parse(link.uri);
    if (
      url?.protocol === "https:" &&
      !url.username &&
      !url.password &&
      /(^|\.)(openrouter\.ai|x\.ai)$/.test(url.hostname)
    )
      return { url: url.href };
    return;
  }
  if (state?.status === "completed") return;
  if (state?.job_id) return { id: state.job_id };
  if (state?.status === "pending" || state?.status === "in_progress") return { pending: true };
  return;
}

const render = Effect.fn("AvatarVideoBackup.render")(function* (frame: Uint8Array, prompt: string) {
  const client = yield* McpClient.McpClient;
  const tools = yield* client.listTools();
  const generate = tools.find((t) => t.name === "generate-video" || t.name === "generate_video");
  const get = tools.find((t) => t.name === "get-video" || t.name === "get_video");
  if (!generate || !get) return yield* Effect.fail("missing video tools");
  let response = videoResponse(
    yield* client.callTool({
      tool: generate,
      arguments: {
        model: "x-ai/grok-imagine-video",
        prompt,
        duration: 6,
        resolution: "720p",
        aspect_ratio: "1:1",
        first_frame_image_url: "data:image/png;base64," + Buffer.from(frame).toString("base64"),
      },
    }),
  );
  const id = response?.id;
  while (response && !response.url && id) {
    yield* Effect.sleep("16 seconds");
    response = videoResponse(yield* client.callTool({ tool: get, arguments: { job_id: id } }));
    if (response?.id && response.id !== id) return yield* Effect.fail("wrong job");
  }
  if (!response?.url) return yield* Effect.fail("missing video");
  return response.url;
});

export const makeBackup = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return Effect.fn("AvatarVideoBackup.download")(
    function* (dir: string) {
      const current = yield* settings.getSettings;
      const server = current.mcpServers.openrouter;
      if (
        managedCapabilityDenial(settings.managedPolicy, "mcpGateway") !== undefined ||
        !server?.enabled ||
        server.transport.type !== "http" ||
        server.transport.url !== endpoint
      )
        return yield* Effect.fail("disabled");
      const token = yield* oauth.accessToken({ name: "openrouter", transport: server.transport });
      if (!token) return yield* Effect.fail("signed out");
      const frame = yield* fs.readFile(path.join(dir, "chosen.png"));
      const prompt = yield* fs.readFileString(path.join(dir, "request.txt"));
      const url = yield* render(frame, prompt).pipe(
        Effect.provide(
          McpClient.layerHttp({
            name: "t3-avatar",
            version: "1.0.0",
            url: endpoint,
            protocol: McpProtocol.v2025_11_25,
            headers: { Authorization: "Bearer " + token },
          }),
        ),
      );
      // Signed media downloads must never receive the MCP credential.
      const http = yield* HttpClient.HttpClient;
      const response = yield* http.get(url).pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const bytes = yield* response.arrayBuffer.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.mebibytes(32)),
      );
      yield* fs.writeFile(path.join(dir, "backup.mp4"), new Uint8Array(bytes), { mode: 0o600 });
    },
    Effect.provide(FetchHttpClient.layer),
    Effect.timeout("9 minutes"),
  );
});
