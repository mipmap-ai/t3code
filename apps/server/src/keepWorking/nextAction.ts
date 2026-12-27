import type { parseDecision } from "./decision.ts";

type Decision = ReturnType<typeof parseDecision>;

// A second PARALLEL proposal within one assignment must not launch another
// team. The active turn owns delegation and permissions. A receipt only tells
// us whether that turn has results to reconcile.
export function nextAction(
  decision: NonNullable<Decision>,
  handoffs: "none" | "unavailable" | "partial" | "failed" | "ready" | "integrated",
  requiredCheck: string | null,
): NonNullable<Decision> | { code: "INTEGRATE"; detail: string } {
  if (decision.code === "INPUT" || decision.code === "BLOCKED" || decision.code === "WAIT")
    return decision;
  if (handoffs === "ready")
    return { code: "INTEGRATE", detail: "Verify the combined result before reporting completion." };
  if (decision.code === "PARALLEL" && handoffs !== "none") {
    return {
      code: "VERIFY",
      detail:
        "Inspect existing results and finish outstanding work sequentially. Do not delegate again.",
    };
  }
  if (decision.code === "DONE" || decision.code === "VERIFY") {
    if (handoffs === "partial" || handoffs === "failed") {
      return {
        code: "VERIFY",
        detail:
          "Check incomplete or failed child tasks. Recover missing results without duplicating work, then verify the combined result.",
      };
    }
    if (requiredCheck) return { code: "VERIFY", detail: requiredCheck };
  }
  return decision;
}
