import type { ServerSettings } from "./settings.ts";
import * as Schema from "effect/Schema";

export const ThreadStatusMap = Schema.Struct({
  at: Schema.String,
  macs: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      reachable: Schema.Boolean,
      partial: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  nodes: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      link: Schema.String,
      title: Schema.String,
      project: Schema.String,
      mac: Schema.String,
      state: Schema.Literals(["you", "move", "held", "done", "snz"]),
      line: Schema.String,
      now: Schema.String,
      waiting: Schema.String,
      next: Schema.String,
    }),
  ),
});
export type ThreadStatusMap = typeof ThreadStatusMap.Type;

// A project may opt in to the host's connection. Never promote a project-supplied URL.
export function statusMapConnection(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
) {
  const config = settings.mcpServers["status-bot"];
  if (
    !config ||
    config.transport.type !== "http" ||
    config.transport.oauth ||
    config.transport.headers.length
  )
    return;
  if (
    config.enabled ||
    Object.values(settings.projectSettingsOverrides).some((project) => {
      const override = project.mcpServers?.["status-bot"];
      return override?.enabled && !override.transport;
    })
  )
    return config.transport.url;
}

export const StatusAppInput = Schema.Union([
  Schema.Struct({ action: Schema.Literal("open") }),
  Schema.Struct({
    action: Schema.Literal("refresh"),
    map: Schema.String,
    since: Schema.optional(Schema.Number),
  }),
  Schema.Struct({ action: Schema.Literal("tap"), map: Schema.String, fix: Schema.String }),
]);
export type StatusAppInput = typeof StatusAppInput.Type;
export const StatusAppResult = Schema.Struct({
  html: Schema.optional(Schema.String),
  structuredContent: Schema.Record(Schema.String, Schema.Json),
});
export type StatusAppResult = typeof StatusAppResult.Type;
