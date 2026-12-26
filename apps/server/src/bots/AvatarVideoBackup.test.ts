import { expect, it } from "@effect/vitest";
import * as McpSchema from "effect/ai/McpSchema";
import { videoResponse } from "./AvatarVideoBackup.ts";
import { needsVideoBackup } from "./BotAvatarGenerator.ts";

it("reserves backup for definite pre-generation failures in the installed animator", () => {
  const unavailable = { code: 75, timedOut: false };
  expect(needsVideoBackup("animate", false, unavailable)).toBe(true);
  for (const code of [0, 1, 2, null])
    expect(needsVideoBackup("animate", false, { code, timedOut: false })).toBe(false);
  expect(needsVideoBackup("animate", false, { code: 75, timedOut: true })).toBe(false);
  expect(needsVideoBackup("animate", true, unavailable)).toBe(false);
  expect(needsVideoBackup("stills", false, unavailable)).toBe(false);
});

it("tracks the existing video job and rejects failed or untrusted outputs", () => {
  const result = (status: string, uri?: string) =>
    videoResponse(
      new McpSchema.CallToolResult({
        structuredContent: { status, job_id: "one" },
        content: uri ? [McpSchema.ResourceLink.make({ uri, name: "clip" })] : [],
      }),
    );
  expect(result("pending")).toEqual({ id: "one" });
  expect(
    videoResponse(
      new McpSchema.CallToolResult({
        content: [McpSchema.TextContent.make({ text: '{"job_id":"two"}' })],
      }),
    ),
  ).toEqual({ id: "two" });
  const url = "https://openrouter.ai/video/one";
  expect(result("completed", url)).toEqual({ url });
  expect(result("failed", url)).toBeUndefined();
  expect(result("completed", "https://notopenrouter.ai/video")).toBeUndefined();
  expect(result("completed", "file:///etc/hosts")).toBeUndefined();
  expect(result("completed")).toBeUndefined();
});
