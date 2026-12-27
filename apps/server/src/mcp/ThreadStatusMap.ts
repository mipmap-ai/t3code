import {
  ThreadStatusMap,
  type StatusAppInput,
  StatusAppResult,
} from "@t3tools/contracts/statusMap";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const response = Schema.Struct({
  result: Schema.Struct({
    structuredContent: Schema.Struct({ ...ThreadStatusMap.fields, id: Schema.String }),
  }),
});

// Map IDs authorize actions. Keep them on the host, sharing one refresh cursor across views.
export function makeStatusReader(request: typeof fetch = fetch) {
  let last: { url: string; id: string; at: number; snapshot: ThreadStatusMap } | undefined;
  let pending: { url: string; read: Promise<ThreadStatusMap> } | undefined;
  async function load(url: string, id: string | undefined, now: number) {
    const result = await requestBot(
      request,
      url,
      "tools/call",
      id
        ? { name: "refresh_status", arguments: { map: id } }
        : { name: "live_status", arguments: {} },
    );
    const {
      result: {
        structuredContent: { id: cursor, ...snapshot },
      },
    } = Schema.decodeUnknownSync(response)(result);
    last = { url, id: cursor, at: now, snapshot };
    return snapshot;
  }
  return Effect.fn("AgentMcpServers.readStatusMap")(function* (url: string | undefined) {
    if (!url) return null;
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.tryPromise({
      try: async () => {
        if (pending?.url === url) return pending.read;
        const previous = last?.url === url ? last : undefined;
        if (previous && now - previous.at < 5000) return previous.snapshot;
        const read = load(url, previous?.id, now);
        pending = { url, read };
        try {
          return await read;
        } catch (error) {
          if (last === previous) last = undefined;
          throw error;
        } finally {
          if (pending?.read === read) pending = undefined;
        }
      },
      catch: () => "StatusUnavailable" as const,
    }).pipe(Effect.orElseSucceed(() => null));
  });
}

async function requestBot(
  request: typeof fetch,
  url: string,
  method: string,
  params: unknown,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(25000);
  const result = await request(url, {
    method: "POST",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!result.ok) throw new Error("Status unavailable");
  return result.json();
}

const pageUri = "ui://status-bot/map.html";
const pageResponse = Schema.Struct({
  result: Schema.Struct({
    contents: Schema.Array(
      Schema.Struct({
        uri: Schema.Literal(pageUri),
        mimeType: Schema.Literal("text/html;profile=mcp-app"),
        text: Schema.String,
      }),
    ),
  }),
});
const appResponse = Schema.Struct({
  result: Schema.Struct({ structuredContent: StatusAppResult.fields.structuredContent }),
});

// Expanded maps have their own cursor and action buttons. Never share the preview's cached cursor.
export const readStatusApp = Effect.fn("AgentMcpServers.readStatusApp")(function* (
  url: string | undefined,
  input: StatusAppInput,
  request: typeof fetch = fetch,
) {
  if (!url) return null;
  return yield* Effect.tryPromise({
    try: async (signal) => {
      const tool =
        input.action === "open"
          ? { name: "live_status", arguments: {} }
          : input.action === "refresh"
            ? { name: "refresh_status", arguments: { map: input.map, since: input.since } }
            : { name: "tap", arguments: { map: input.map, fix: input.fix } };
      const [data, page] = await Promise.all([
        requestBot(request, url, "tools/call", tool, signal),
        input.action === "open"
          ? requestBot(request, url, "resources/read", { uri: pageUri }, signal)
          : undefined,
      ]);
      return decodeStatusApp(input, data, page);
    },
    catch: () => "StatusUnavailable" as const,
  }).pipe(Effect.orElseSucceed(() => null));
});

function decodeStatusApp(input: StatusAppInput, data: unknown, page: unknown) {
  const { structuredContent } = Schema.decodeUnknownSync(appResponse)(data).result;
  if (input.action !== "tap") Schema.decodeUnknownSync(response)(data);
  if (input.action !== "open") return { structuredContent };
  const html = Schema.decodeUnknownSync(pageResponse)(page).result.contents[0]?.text;
  return html ? { html, structuredContent } : null;
}
