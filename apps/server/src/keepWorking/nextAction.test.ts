import { describe, expect, it } from "vite-plus/test";
import { isFollowUp, nextAction } from "./nextAction.ts";

const done = { code: "DONE", detail: "All done" } as const;
const parallel = { code: "PARALLEL", detail: "Split the remaining steps" } as const;

describe("Keep working completion gates", () => {
  it.each(["WAIT", "INPUT", "BLOCKED"] as const)(
    "preserves %s over a pending integration or verification",
    (code) => {
      const pause = { code, detail: "Task still pending" };
      expect(nextAction(pause, "ready", "Run the tests")).toEqual(pause);
      expect(nextAction(pause, "failed", "Run the tests")).toEqual(pause);
    },
  );

  it("does not relaunch an existing team or integrate twice", () => {
    expect(nextAction(parallel, "none", null)).toEqual(parallel);
    expect(nextAction(parallel, "ready", null).code).toBe("INTEGRATE");
    expect(nextAction(done, "ready", null).code).toBe("INTEGRATE");
    expect(nextAction(done, "integrated", null)).toEqual(done);
    expect(nextAction(parallel, "integrated", null).code).toBe("VERIFY");
    expect(nextAction(parallel, "unavailable", null).code).toBe("VERIFY");
  });

  it.each(["failed", "partial"] as const)(
    "never accepts %s child work as a successful handoff",
    (state) => {
      expect(nextAction(done, state, null).code).toBe("RECOVER");
      expect(nextAction(parallel, state, null).code).toBe("RECOVER");
      expect(nextAction(done, "recovered", null)).toEqual(done);
      expect(nextAction(parallel, "recovered", null).code).toBe("VERIFY");
      expect(nextAction(done, "recovered", "Check tests.").code).toBe("VERIFY");
    },
  );

  it("requires a check even after integration and uses a stable retry instruction", () => {
    const check = "Verify the affected behavior.";
    const expected = { code: "VERIFY", detail: check };
    expect(nextAction(done, "integrated", check)).toEqual(expected);
    expect(nextAction({ code: "VERIFY", detail: "Different words" }, "integrated", check)).toEqual(
      expected,
    );
    expect(nextAction(done, "none", null)).toEqual(done);
    expect(nextAction(done, "unavailable", check)).toEqual(expected);
  });
});

it("keeps a bare nudge separate from an instruction that changes the assignment", () => {
  for (const nudge of [
    "Continue.",
    "Keep working!",
    "Any update?",
    "Status?",
    "What's the status?",
  ]) {
    expect(isFollowUp(nudge)).toBe(true);
  }
  for (const change of [
    "Continue with a different task.",
    "Update parser.ts.",
    "Stop.",
    "Status of the other project?",
  ]) {
    expect(isFollowUp(change)).toBe(false);
  }
});
