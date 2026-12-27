import type { parseDecision } from "./decision.ts";

type Decision = ReturnType<typeof parseDecision>;

// A progress check or an unqualified continuation does not replace the work
// being checked. Keep these narrow so an actual change of scope wins.
export function isFollowUp(text: string) {
  return /^(?:please +)?(?:continue|go on|keep (?:going|working)|resume|proceed|(?:any +)?updates?|(?:what['’]?s (?:the )?)?(?:status|progress)(?: update)?|how(?:['’]s it going| are we doing)|where are we)(?: +please)?[.?!]*$/iu.test(
    text.trim(),
  );
}

// A second PARALLEL proposal within one assignment must not launch another
// team. The active turn owns delegation and permissions. A receipt only tells
// us whether that turn has results to reconcile.
export function nextAction(
  decision: NonNullable<Decision>,
  handoffs: "none" | "unavailable" | "partial" | "failed" | "ready" | "integrated" | "recovered",
  requiredCheck: string | null,
): NonNullable<Decision> | { code: "INTEGRATE" | "RECOVER"; detail: string } {
  if (decision.code === "INPUT" || decision.code === "BLOCKED" || decision.code === "WAIT")
    return decision;
  if (handoffs === "ready")
    return { code: "INTEGRATE", detail: "Verify the combined result before reporting completion." };
  if (handoffs === "partial" || handoffs === "failed") {
    return {
      code: "RECOVER",
      detail:
        "Inspect the collected results, complete outstanding work sequentially and verify the combined result.",
    };
  }
  if (decision.code === "PARALLEL" && handoffs !== "none") {
    return {
      code: "VERIFY",
      detail:
        "Inspect existing results and finish outstanding work sequentially. Do not delegate again.",
    };
  }
  if (decision.code === "DONE" || decision.code === "VERIFY") {
    if (requiredCheck) return { code: "VERIFY", detail: requiredCheck };
  }
  return decision;
}
