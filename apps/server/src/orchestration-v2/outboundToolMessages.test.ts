import { assert, it } from "@effect/vitest";
import { isThreadRead, outboundToolMessages } from "./outboundToolMessages.ts";

it("checks both the tool input and the message a client can render on replay", () => {
  assert.deepEqual(
    outboundToolMessages({
      toolName: "mcp__t3-code__send_to_user",
      input: { message: "Testing" },
      output: { structuredContent: { sentMessage: "Tests passed" } },
    }),
    ["Testing", "Tests passed"],
  );
  assert.deepEqual(
    outboundToolMessages({
      toolName: "t3-code.t3_bots_notify",
      input: { args: { message: "Testing" } },
    }),
    ["Testing"],
  );
  assert.deepEqual(outboundToolMessages({ toolName: "send_to_user", input: {} }), []);
  assert.isUndefined(outboundToolMessages({ toolName: "other.send_to_user", input: {} }));
});

it("withholds Code Mode scripts invoking message tools and checks wrapped results", () => {
  const toolName = "execute";
  const input = { code: "return value" };
  assert.isUndefined(outboundToolMessages({ toolName, input }));
  assert.deepEqual(
    outboundToolMessages({ toolName, input: { code: "tools.send_to_user({ message })" } }),
    [],
  );
  assert.deepEqual(
    outboundToolMessages({ toolName, input, output: JSON.stringify({ sentMessage: "Ready" }) }),
    ["Ready"],
  );
});

it("recognizes provider names and nested Code Mode calls that read another thread", () => {
  for (const name of [
    "t3_thread_read",
    "mcp__t3_code__t3_thread_read",
    "t3-code.t3_thread_read",
    "t3-code-session_1_t3_thread_read",
  ]) {
    assert.isTrue(isThreadRead(name));
  }
  assert.isTrue(isThreadRead("execute", { code: "return tools.t3_thread_read(args)" }));
  assert.isFalse(isThreadRead("execute", { code: "return tools.t3_thread_list(args)" }));
  assert.isFalse(isThreadRead("other.t3_thread_read"));
});
