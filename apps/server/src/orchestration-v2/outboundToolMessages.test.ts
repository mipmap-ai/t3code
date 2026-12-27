import { assert, it } from "@effect/vitest";
import { outboundToolMessages } from "./outboundToolMessages.ts";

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
