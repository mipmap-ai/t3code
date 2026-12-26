import { ThreadStatusMap } from "@t3tools/contracts/statusMap";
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
    const result = await request(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(25000),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: id
          ? { name: "refresh_status", arguments: { map: id } }
          : { name: "live_status", arguments: {} },
      }),
    });
    if (!result.ok) throw new Error("Status unavailable");
    const {
      result: {
        structuredContent: { id: cursor, ...snapshot },
      },
    } = Schema.decodeUnknownSync(response)(await result.json());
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
