import type { BotReportedReason, assignedBotOutcome } from "./BotTelemetry.ts";

// Only the task names work. Context and the Bot's proposed next steps cannot add to it.
const generic = new Set(
  "and but can for how now not our out the was you about after also before check complete completed confirm could doing done finish finished from have into needed next only please report should still task that then this update verify what when will with work would your".split(
    " ",
  ),
);
const terms = (text: string) =>
  new Set(
    (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
      (word) => word.length >= 3 && !generic.has(word),
    ),
  );

// Short, explicit evidence for the requested action. A mention of "launch" in
// a plan, for example, is not evidence that anything launched.
const proof = {
  install: /\binstalled\b/iu,
  launch: /\b(?:launched|opened|started|is running)\b/iu,
  deploy: /\bdeployed\b/iu,
  publish: /\bpublished\b/iu,
  create: /\b(?:created|added|wrote)\b/iu,
  write: /\b(?:wrote|written|created)\b/iu,
  calculate: /\b(?:calculated|total is)\b|=\s*\d/iu,
  verify: /\b(?:verified|confirmed|passed)\b/iu,
  test: /\b(?:tested|passed)\b/iu,
  build: /\b(?:built|build succeeded)\b/iu,
} as const;

const actions = Object.entries(proof).map(([verb, evidence]) => ({
  verb,
  evidence,
  requested: new RegExp(`(?:^|\\b(?:and|then|please)\\s+)${verb}\\b`, "iu"),
}));
const taskOf = (assignment: string) => assignment.split("\n\nContext:\n", 1)[0]!.trim();

const needsPerson =
  /\b(?:need(?:s)? (?:your |human |user |an? )?(?:approval|permission|decision|credentials|confirmation|access token)|(?:user|human|manual) (?:action|approval|intervention) (?:is )?(?:required|needed)|remaining.{0,50}user.{0,20}action|approval.{1,30}required|(?:please|you (?:must|need to)) (?:approve|sign in|log in|click|choose|provide|authorize|confirm)|(?:approval|permission) (?:is )?required)\b/iu;
const unfinished =
  /\b(?:i(?:['’]ll| will| am going to)|we(?:['’]ll| will))\s+(?:now |next )?(?:wait|continue|finish|run|check|verify|calculate|launch|start|install|complete|test|write|create|update|deploy|build|open|send|publish)\b|\b(?:still working|finishing up|not yet (?:done|finished|complete))\b/iu;
const unresolved =
  /\b(?:can['’]t|cannot|couldn['’]t|could not|unable to|unverified|inconclusive|blocked|did not|not (?:done|complete|finished|verified|installed|launched)|failed|waiting for|needs? (?:a |an )?follow-up)\b/iu;
const observation =
  /\b(?:verified|confirmed|checked|created|installed|launched|updated|fixed|passed|tested|found|calculated|wrote|deployed|published|sent|removed|reviewed|no changes|nothing to do|already (?:handled|installed|done)|is running)\b/iu;

/** Refine the existing Bot reason. No report, or conflicting evidence, can leave it unknown. */
export function assessBotAnswer(
  assignment: string,
  report: string | null,
  reported: BotReportedReason | null,
): BotReportedReason | undefined {
  if (reported === "needs_access" || reported === "needs_decision" || reported === "handed_off")
    return reported;
  if (reported === "attempt_failed") return reported;
  if (
    report &&
    needsPerson.test(report) &&
    !/\bno (?:approval|permission|user action) (?:is )?(?:required|needed)\b/iu.test(report)
  )
    return "needs_decision";
  if (reported === "blocked") return reported;
  if (!report) return undefined;
  const task = taskOf(assignment);
  const requested = terms(task);
  const related = [...terms(report)].some((term) => requested.has(term));
  if (!related) return undefined;
  const informational =
    /^(?:please )?(?:check (?:the )?status|report|summari[sz]e|explain|review|inspect|diagnose|describe|read[- ]only)\b|\bread[- ]only\b/iu.test(
      task,
    );
  const required = actions.filter((action) => action.requested.test(task));
  const covered = required.length > 0 && required.every((action) => action.evidence.test(report));
  if (unfinished.test(report) || reported === "still_working") {
    if (reported && reported !== "still_working") return undefined;
    // A requested status, plan, or conditional option isn't permission to do it.
    if (
      covered ||
      informational ||
      unresolved.test(report) ||
      report.includes("?") ||
      /\?|\b(?:status only|advice|plan only|do not proceed|stop after|wait for approval)\b/iu.test(
        task,
      )
    )
      return undefined;
    return "still_working";
  }
  if (unresolved.test(report) && !informational) return undefined;
  if (
    /\b(?:unverified|inconclusive|unable to|blocked|not done|not complete|remaining work|not yet|still pending|left to do|yet to)\b/iu.test(
      report,
    )
  )
    return undefined;
  if (reported === "nothing_to_do" || reported === "already_handled")
    return observation.test(report) ? reported : undefined;
  if (required.length ? !covered : !observation.test(report)) return undefined;
  return reported ?? "work_completed";
}

export function botFinishPrompt(assignment: string, report: string | null) {
  const missing = actions.filter(
    (action) => action.requested.test(taskOf(assignment)) && !action.evidence.test(report ?? ""),
  );
  return [
    "Ultra automatic follow-up. The last reply left the requested result outstanding. This is not a user message or approval.",
    "Check existing progress. Finish only the missing parts of the original assignment below, with the same limits and approvals. Never repeat a completed action. If blocked, state exactly what is needed. Report the result and evidence.",
    ...(missing.length
      ? [`Requested steps without confirmation: ${missing.map(({ verb }) => verb).join(", ")}.`]
      : []),
    assignment,
  ].join("\n\n");
}

export function botFinishHeadline(
  status: string,
  result: Pick<ReturnType<typeof assignedBotOutcome>, "outcomeKind" | "outcomeReason">,
) {
  if (status !== "completed") return `ended: ${status}`;
  if (result.outcomeReason === "interrupted") return "ended: interrupted";
  if (result.outcomeKind === "fixed" || result.outcomeKind === "noop") return "finished";
  if (result.outcomeKind === "failed") return "failed";
  if (result.outcomeReason === "handed_off")
    return "handed off the work. Completion is unconfirmed";
  if (result.outcomeKind === "escalated") return "is blocked and needs input";
  if (result.outcomeReason === "still_working")
    return "stopped before finishing. No further automatic attempts";
  return "ended. Ultra could not verify completion";
}
