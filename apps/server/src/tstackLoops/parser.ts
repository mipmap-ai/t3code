import {
  TSTACK_INNER_STEP_IDS,
  TSTACK_MIDDLE_STAGE_IDS,
  type TstackInnerStepId,
  type TstackLoopRunStatus,
  type TstackLoopRunSummary,
  type TstackLoopStageRow,
  type TstackLoopThreadBinding,
  type TstackMiddleStageId,
  type TstackOuterLoopStatus,
  type TstackStageSegmentStatus,
} from "@t3tools/contracts/tstackLoops";

const VALID_LOOKUP_RUN_ID = /^[A-Za-z0-9._-]{1,128}$/u;

export interface RawRunParseInput {
  readonly runId: string;
  readonly journalContent: string;
  readonly requestText?: string | null | undefined;
}

export interface ParsedRunInternal {
  readonly summary: TstackLoopRunSummary;
  readonly splitChildRunIds: ReadonlyArray<string>;
}

interface RawJournalEntry {
  readonly seq: number;
  readonly ts: string;
  readonly type: string;
  readonly stage: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

export function isValidTstackRunId(runId: string): boolean {
  return runId !== "." && runId !== ".." && VALID_LOOKUP_RUN_ID.test(runId);
}

function stageIndexOf(stageId: TstackMiddleStageId): number {
  return TSTACK_MIDDLE_STAGE_IDS.indexOf(stageId) + 1;
}

function mapRoleToMiddleStage(role: string, fallback: TstackMiddleStageId): TstackMiddleStageId {
  const lower = role.toLowerCase();
  if (lower.includes("split")) return "split";
  if (lower.includes("key") || lower.includes("harness_writer")) {
    return fallback === "split" ? "split" : "key";
  }
  if (lower.includes("integrity")) return "integrity";
  if (lower.includes("arbiter")) {
    return fallback === "split" || fallback === "key" ? fallback : "review";
  }
  if (lower.includes("review")) return "review";
  if (lower.includes("correct")) return "merge";
  if (lower.includes("build") || lower.includes("fix")) return fallback;
  return fallback;
}

function mapRawStageToMiddleStage(
  rawStage: string,
  fallback: TstackMiddleStageId,
): TstackMiddleStageId {
  switch (rawStage) {
    case "intake":
    case "issue":
    case "preflight":
      return "intake_issue";
    case "split":
      return "split";
    case "key":
      return "key";
    case "build":
      return "build";
    case "harness":
      return "harness";
    case "proof":
    case "grade":
    case "sweep":
      return "proof_grade";
    case "integrity":
      return "integrity";
    case "review":
    case "arbiter":
      return "review";
    case "pr":
    case "ci_wait":
      return "pr_ci";
    case "merge":
    case "correction":
    case "report":
      return "merge";
    default:
      return fallback;
  }
}

function deriveInnerStep(input: {
  readonly status: TstackLoopRunStatus;
  readonly activeRawStage: string | null;
  readonly fixInFlight: boolean;
  readonly proofCommandsHint: string;
}): { readonly stepId: TstackInnerStepId; readonly stepIndex: number } | null {
  if (input.status !== "running") return null;
  if (input.fixInFlight || input.activeRawStage === "build" || input.activeRawStage === "fix") {
    return { stepId: "edit", stepIndex: 1 };
  }
  if (input.activeRawStage === "harness" || input.activeRawStage === "sweep") {
    return { stepId: "diff", stepIndex: 6 };
  }
  if (input.activeRawStage === "grade") {
    return { stepId: "tests", stepIndex: 4 };
  }
  if (input.activeRawStage === "proof") {
    const hint = input.proofCommandsHint.toLowerCase();
    const stepId: TstackInnerStepId =
      hint.includes("journey") || hint.includes("verify")
        ? "journeys"
        : hint.includes("tsc") || hint.includes("typecheck")
          ? "compiler"
          : hint.includes("lint") || hint.includes("arch")
            ? "static_gates"
            : "tests";
    return {
      stepId,
      stepIndex: TSTACK_INNER_STEP_IDS.indexOf(stepId) + 1,
    };
  }
  return null;
}

function summarizeTitle(input: {
  readonly prTitle: string | null;
  readonly requestText: string | null | undefined;
  readonly repoSlug: string | null;
  readonly branch: string | null;
  readonly runId: string;
}): string {
  if (input.prTitle) return input.prTitle.slice(0, 96);
  if (typeof input.requestText === "string") {
    const firstLine = input.requestText
      .split(/\r?\n/u)
      .map((line) => line.trim().replace(/^#+\s*/u, ""))
      .find((line) => line.length > 0);
    if (firstLine) {
      return firstLine.length > 84 ? `${firstLine.slice(0, 81).trimEnd()}...` : firstLine;
    }
  }
  if (input.branch) return input.branch;
  if (input.repoSlug) {
    const repoName = input.repoSlug.split("/").at(-1) ?? input.repoSlug;
    return `${repoName} (${input.runId.slice(-8)})`;
  }
  return input.runId;
}

function parseTimestampMs(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function parseJournalLines(content: string): {
  readonly entries: ReadonlyArray<RawJournalEntry>;
  readonly truncatedTail: boolean;
} {
  const rawLines = content.split(/\r?\n/u);
  const nonEmptyLines: string[] = [];
  for (const line of rawLines) {
    const trimmed = line.trim();
    if (trimmed.length > 0) nonEmptyLines.push(trimmed);
  }

  const entries: RawJournalEntry[] = [];
  let truncatedTail = false;

  for (let i = 0; i < nonEmptyLines.length; i += 1) {
    const line = nonEmptyLines[i]!;
    const isLast = i === nonEmptyLines.length - 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (isLast) truncatedTail = true;
      continue;
    }
    if (!isRecord(parsed)) {
      if (isLast) truncatedTail = true;
      continue;
    }
    const seq = positiveInt(parsed.seq);
    const ts = nonEmptyString(parsed.ts);
    const type = nonEmptyString(parsed.type);
    const stage = nonEmptyString(parsed.stage);
    const payload = isRecord(parsed.payload) ? parsed.payload : null;
    if (seq === null || ts === null || type === null || stage === null || payload === null) {
      if (isLast) truncatedTail = true;
      continue;
    }
    entries.push({ seq, ts, type, stage, payload });
  }

  return { entries, truncatedTail };
}

export function parseJournalRun(input: RawRunParseInput): ParsedRunInternal | null {
  if (!isValidTstackRunId(input.runId)) return null;
  const { entries, truncatedTail } = parseJournalLines(input.journalContent);
  if (entries.length === 0) return null;

  const createdEntry = entries.find((entry) => entry.type === "run_created");
  if (!createdEntry) return null;

  let repoSlug = nonEmptyString(createdEntry.payload.repoSlug);
  let repoRoot = nonEmptyString(createdEntry.payload.repoRoot);
  let projectId = nonEmptyString(createdEntry.payload.projectId);
  let branch = nonEmptyString(createdEntry.payload.branch);
  const splitParentObj = isRecord(createdEntry.payload.splitParent)
    ? createdEntry.payload.splitParent
    : null;
  const splitParentRunId = splitParentObj ? nonEmptyString(splitParentObj.runId) : null;
  const originThreadId =
    splitParentRunId === null ? nonEmptyString(createdEntry.payload.originThreadId) : null;

  const initialProofCommands = Array.isArray(createdEntry.payload.proofCommands)
    ? createdEntry.payload.proofCommands
        .filter((cmd): cmd is string => typeof cmd === "string")
        .join(" ")
    : "";
  let proofCommandsHint = initialProofCommands;

  let status: TstackLoopRunStatus = "running";
  let currentStageId: TstackMiddleStageId = "intake_issue";
  let activeRawStage: string | null = "intake";
  let highestReachedIndex = 1;

  const completedStages = new Set<TstackMiddleStageId>();
  const skippedStages = new Set<TstackMiddleStageId>();
  const retriedStages = new Set<TstackMiddleStageId>();
  const stageAttempts = new Map<TstackMiddleStageId, number>();
  const stageStartedMs = new Map<TstackMiddleStageId, number>();
  const stageDurationMs = new Map<TstackMiddleStageId, number>();
  const stageThreadId = new Map<TstackMiddleStageId, string>();

  const threadBindings = new Map<
    string,
    { role: string; stageId: TstackMiddleStageId; order: number }
  >();
  let latestActiveThreadId: string | null = null;
  let bindingOrder = 0;

  const recordThread = (
    threadId: string | null,
    role: string,
    stageId: TstackMiddleStageId,
    markActive: boolean,
  ) => {
    if (!threadId) return;
    const existing = threadBindings.get(threadId);
    bindingOrder += 1;
    const resolvedRole =
      existing && (existing.role === "origin" || role === "stopped") ? existing.role : role;
    threadBindings.set(threadId, {
      role: resolvedRole,
      stageId,
      order: existing ? existing.order : bindingOrder,
    });
    if (resolvedRole !== "origin" && (role !== "stopped" || !stageThreadId.has(stageId))) {
      stageThreadId.set(stageId, threadId);
    }
    if (markActive) {
      latestActiveThreadId = threadId;
    }
  };

  recordThread(originThreadId, "origin", "intake_issue", false);

  const distinctFixKeys = new Set<string>();
  const resumedStopSeqs = new Set<number>();
  let fixInFlight = false;
  let fixTriggerStage: TstackMiddleStageId | null = null;
  let legacyFixCount = 0;
  let checkerCapRetries = 0;

  let splitPartCount: number | null = null;
  const splitChildRunIds: string[] = [];

  let keyRulesCount: number | null = null;
  let reviewRound = 0;
  let maxReviewRounds = 3;
  let openBlockers = 0;
  const openBlockerIds = new Set<string>();
  let issueNumber: number | null = null;
  let issueUrl: string | null = null;
  let prNumber: number | null = null;
  let prUrl: string | null = null;
  let prTitle: string | null = null;
  let ciSummary: string | null = null;
  let stopReason: string | null = null;
  let stopQuestion: string | null = null;
  let stoppedStageId: TstackMiddleStageId | null = null;

  let outerStatus: TstackOuterLoopStatus = "idle";
  let outerCandidateCount = 0;
  const outerRulePrUrls = new Set<string>();
  let outerThreadId: string | null = null;

  const bumpAttempt = (stageId: TstackMiddleStageId) => {
    stageAttempts.set(stageId, (stageAttempts.get(stageId) ?? 0) + 1);
  };

  const advanceStage = (stageId: TstackMiddleStageId, tsMs: number | null) => {
    currentStageId = stageId;
    const idx = stageIndexOf(stageId);
    if (idx > highestReachedIndex) highestReachedIndex = idx;
    if (tsMs !== null && !stageStartedMs.has(stageId)) {
      stageStartedMs.set(stageId, tsMs);
    }
  };

  const completeStage = (stageId: TstackMiddleStageId, tsMs: number | null) => {
    completedStages.add(stageId);
    const started = stageStartedMs.get(stageId);
    if (tsMs !== null && started !== undefined && tsMs >= started) {
      stageDurationMs.set(stageId, (stageDurationMs.get(stageId) ?? 0) + (tsMs - started));
      stageStartedMs.delete(stageId);
    }
  };

  const startedAt = entries[0]!.ts;
  let updatedAt = entries[0]!.ts;

  for (const entry of entries) {
    updatedAt = entry.ts;
    const tsMs = parseTimestampMs(entry.ts);
    const p = entry.payload;

    switch (entry.type) {
      case "transition_started": {
        status = "running";
        stopReason = null;
        stopQuestion = null;
        stoppedStageId = null;
        activeRawStage = entry.stage;
        if (entry.stage !== "fix") {
          fixInFlight = false;
        }
        const mapped = mapRawStageToMiddleStage(entry.stage, currentStageId);
        advanceStage(mapped, tsMs);
        break;
      }

      case "transition_progress": {
        if (entry.stage === "issue") {
          issueNumber = positiveInt(p.number) ?? issueNumber;
          issueUrl = nonEmptyString(p.url) ?? issueUrl;
        }
        break;
      }

      case "transition_completed": {
        repoSlug = nonEmptyString(p.repoSlug) ?? repoSlug;
        repoRoot = nonEmptyString(p.repoRoot) ?? repoRoot;
        projectId = nonEmptyString(p.projectId) ?? projectId;
        if (entry.stage === "issue" && isRecord(p.issue)) {
          issueNumber = positiveInt(p.issue.number) ?? issueNumber;
          issueUrl = nonEmptyString(p.issue.url) ?? issueUrl;
        }
        if (entry.stage === "preflight") {
          completeStage("intake_issue", tsMs);
        } else if (
          entry.stage !== "intake" &&
          entry.stage !== "issue" &&
          entry.stage !== "proof" &&
          entry.stage !== "grade" &&
          entry.stage !== "pr" &&
          entry.stage !== "merge"
        ) {
          const mapped = mapRawStageToMiddleStage(entry.stage, currentStageId);
          completeStage(mapped, tsMs);
        }
        break;
      }

      case "split_proposed": {
        advanceStage("split", tsMs);
        break;
      }

      case "split_decided": {
        advanceStage("split", tsMs);
        bumpAttempt("split");
        const didSplit = p.split === true;
        if (!didSplit) {
          skippedStages.add("split");
          completeStage("split", tsMs);
        } else if (Array.isArray(p.parts) && p.parts.length > 0) {
          splitPartCount = p.parts.length;
        }
        break;
      }

      case "part_started": {
        advanceStage("split", tsMs);
        const childId = nonEmptyString(p.childRunId);
        if (childId && !splitChildRunIds.includes(childId)) {
          splitChildRunIds.push(childId);
        }
        break;
      }

      case "part_completed": {
        const childId = nonEmptyString(p.childRunId);
        if (childId && !splitChildRunIds.includes(childId)) {
          splitChildRunIds.push(childId);
        }
        break;
      }

      case "key_stage_decided": {
        advanceStage("key", tsMs);
        bumpAttempt("key");
        const decision = nonEmptyString(p.decision);
        if (decision === "skipped_no_contract") {
          keyRulesCount = 0;
          skippedStages.add("key");
          completeStage("key", tsMs);
        } else if (decision === "contract_required") {
          if (isRecord(p.lockedSpec) && Array.isArray(p.lockedSpec.rules)) {
            keyRulesCount = p.lockedSpec.rules.length;
          }
          completeStage("key", tsMs);
        }
        break;
      }

      case "harness_decided": {
        const harnessStatus = nonEmptyString(p.status);
        if (
          harnessStatus === "not_applicable" ||
          harnessStatus === "skipped" ||
          p.allowed === false
        ) {
          skippedStages.add("harness");
        }
        break;
      }

      case "harness_recorded": {
        activeRawStage = "harness";
        advanceStage("harness", tsMs);
        bumpAttempt("harness");
        const harnessStatus = nonEmptyString(p.status);
        if (harnessStatus === "passed") {
          completeStage("harness", tsMs);
        } else if (harnessStatus === "differences" || harnessStatus === "run_failed") {
          retriedStages.add("harness");
        }
        break;
      }

      case "harness_variants_ruled": {
        advanceStage("harness", tsMs);
        break;
      }

      case "build_completed": {
        advanceStage("build", tsMs);
        bumpAttempt("build");
        branch = nonEmptyString(p.branch) ?? branch;
        recordThread(nonEmptyString(p.threadId), "builder", "build", true);
        completeStage("build", tsMs);
        break;
      }

      case "proof_recorded": {
        activeRawStage = "proof";
        advanceStage("proof_grade", tsMs);
        bumpAttempt("proof_grade");
        if (Array.isArray(p.commands)) {
          const joined = p.commands.filter((c): c is string => typeof c === "string").join(" ");
          if (joined.length > 0) proofCommandsHint = joined;
        }
        if (p.passed === true) {
          fixInFlight = false;
          completeStage("proof_grade", tsMs);
        } else {
          retriedStages.add("proof_grade");
        }
        break;
      }

      case "grade_plan_recorded": {
        if (Array.isArray(p.requiredRules) && keyRulesCount === null) {
          keyRulesCount = p.requiredRules.length;
        }
        break;
      }

      case "grade_recorded": {
        activeRawStage = "grade";
        advanceStage("proof_grade", tsMs);
        const gradeStatus = nonEmptyString(p.status);
        if (gradeStatus === "passed" || gradeStatus === "skipped_no_contract") {
          completeStage("proof_grade", tsMs);
        } else if (gradeStatus) {
          retriedStages.add("proof_grade");
        }
        break;
      }

      case "sweep_recorded": {
        activeRawStage = "sweep";
        advanceStage("proof_grade", tsMs);
        const sweepStatus = nonEmptyString(p.status);
        if (sweepStatus === "passed" || sweepStatus === "skipped") {
          completeStage("proof_grade", tsMs);
        } else if (sweepStatus) {
          retriedStages.add("proof_grade");
        }
        break;
      }

      case "integrity_recorded": {
        activeRawStage = "integrity";
        advanceStage("integrity", tsMs);
        bumpAttempt("integrity");
        const integrityStatus = nonEmptyString(p.status);
        if (
          integrityStatus === "clean" ||
          integrityStatus === "passed" ||
          integrityStatus === "keep"
        ) {
          completeStage("integrity", tsMs);
        } else if (integrityStatus) {
          retriedStages.add("integrity");
        }
        break;
      }

      case "review_round_started": {
        activeRawStage = "review";
        advanceStage("review", tsMs);
        const round = positiveInt(p.round);
        if (round !== null) reviewRound = Math.max(reviewRound, round);
        const maxR = positiveInt(p.maxRounds);
        if (maxR !== null) maxReviewRounds = maxR;
        bumpAttempt("review");
        if (reviewRound > 1) {
          retriedStages.add("review");
        }
        break;
      }

      case "review_round_completed": {
        advanceStage("review", tsMs);
        const round = positiveInt(p.round);
        if (round !== null) reviewRound = Math.max(reviewRound, round);
        if (Array.isArray(p.findings)) {
          let blockers = 0;
          openBlockerIds.clear();
          for (const finding of p.findings) {
            if (isRecord(finding)) {
              if (finding.in_scope === false) continue;
              const sev = nonEmptyString(finding.severity) ?? nonEmptyString(finding.level);
              if (!sev || sev === "blocker") {
                blockers += 1;
                const fid = nonEmptyString(finding.id);
                if (fid) openBlockerIds.add(fid);
              }
            }
          }
          openBlockers = blockers;
        }
        if (nonEmptyString(p.verdict) === "APPROVE") {
          openBlockers = 0;
          openBlockerIds.clear();
          completeStage("review", tsMs);
        }
        break;
      }

      case "finding_category_downgraded": {
        const fid = nonEmptyString(p.findingId) ?? nonEmptyString(p.id);
        const fromCat = nonEmptyString(p.from) ?? nonEmptyString(p.previousSeverity);
        const removedTracked = fid !== null && openBlockerIds.delete(fid);
        if (
          (removedTracked || (fid === null && (!fromCat || fromCat === "blocker"))) &&
          openBlockers > 0
        ) {
          openBlockers -= 1;
        }
        break;
      }

      case "review_loop_approved": {
        openBlockers = 0;
        openBlockerIds.clear();
        completeStage("review", tsMs);
        break;
      }

      case "builder_reply_requested": {
        recordThread(nonEmptyString(p.threadId), "builder", "review", true);
        break;
      }

      case "arbiter_ruling_recorded": {
        const outcome = nonEmptyString(p.outcome);
        if ((outcome === "dismissed" || outcome === "decided_for_builder") && openBlockers > 0) {
          openBlockers -= 1;
        }
        break;
      }

      case "pending_fix_started": {
        fixInFlight = true;
        activeRawStage = "fix";
        const triggerRaw = nonEmptyString(p.stage) ?? entry.stage;
        const triggerStage = mapRawStageToMiddleStage(triggerRaw, currentStageId);
        fixTriggerStage = triggerStage;
        retriedStages.add(triggerStage);
        branch = nonEmptyString(p.branch) ?? branch;
        const reqKey = nonEmptyString(p.clientRequestId) ?? `seq:${entry.seq}`;
        distinctFixKeys.add(reqKey);
        const fixRole = nonEmptyString(p.fixRole) ?? "fix_builder";
        recordThread(nonEmptyString(p.threadId), fixRole, triggerStage, true);
        break;
      }

      case "pending_fix_progress": {
        fixInFlight = true;
        const targetStage = fixTriggerStage ?? currentStageId;
        recordThread(nonEmptyString(p.threadId), "fix_builder", targetStage, true);
        recordThread(nonEmptyString(p.firstThreadId), "fix_builder", targetStage, false);
        break;
      }

      case "pending_fix_completed": {
        fixInFlight = false;
        activeRawStage = null;
        const targetStage = fixTriggerStage ?? currentStageId;
        const fixRole = nonEmptyString(p.fixRole) ?? "fix_builder";
        recordThread(nonEmptyString(p.threadId), fixRole, targetStage, true);
        break;
      }

      case "fix_completed": {
        fixInFlight = false;
        activeRawStage = null;
        if (distinctFixKeys.size === 0) {
          legacyFixCount += 1;
        }
        retriedStages.add("review");
        break;
      }

      case "checker_started":
      case "checker_progress":
      case "checker_completed":
      case "checker_failed":
      case "checker_no_output_repair_requested":
      case "checker_no_output":
      case "checker_capped": {
        const role = nonEmptyString(p.role) ?? "checker";
        const roleStage = mapRoleToMiddleStage(role, currentStageId);
        if (currentStageId === "intake_issue" && roleStage === "key") {
          advanceStage("key", tsMs);
        }
        const isActiveEvent =
          entry.type === "checker_started" ||
          entry.type === "checker_progress" ||
          entry.type === "checker_no_output_repair_requested";
        recordThread(nonEmptyString(p.threadId), role, roleStage, isActiveEvent);
        if (entry.type === "checker_capped") {
          checkerCapRetries += 1;
          retriedStages.add(roleStage);
        }
        break;
      }

      case "attempt_bound":
      case "attempt_verified":
      case "attempt_accepted":
      case "attempt_quarantined": {
        const slot = nonEmptyString(p.slot) ?? "worker";
        const slotStage = mapRoleToMiddleStage(slot, currentStageId);
        recordThread(nonEmptyString(p.threadId), slot, slotStage, entry.type === "attempt_bound");
        break;
      }

      case "pr_progress": {
        activeRawStage = "pr";
        advanceStage("pr_ci", tsMs);
        branch = nonEmptyString(p.branch) ?? branch;
        break;
      }

      case "pr_recorded": {
        activeRawStage = "pr";
        advanceStage("pr_ci", tsMs);
        bumpAttempt("pr_ci");
        prNumber = positiveInt(p.number) ?? prNumber;
        prUrl = nonEmptyString(p.url) ?? prUrl;
        prTitle = nonEmptyString(p.title) ?? prTitle;
        branch = nonEmptyString(p.branch) ?? branch;
        break;
      }

      case "ci_check_recorded": {
        activeRawStage = "ci_wait";
        advanceStage("pr_ci", tsMs);
        prNumber = positiveInt(p.prNumber) ?? prNumber;
        ciSummary = nonEmptyString(p.summary) ?? ciSummary;
        const ciStatus = nonEmptyString(p.status);
        if (ciStatus === "passed" || ciStatus === "green" || ciStatus === "success") {
          completeStage("pr_ci", tsMs);
        } else if (ciStatus === "failed" || ciStatus === "failure") {
          retriedStages.add("pr_ci");
        }
        break;
      }

      case "gate_receipts_recorded":
      case "merge_progress": {
        activeRawStage = "merge";
        advanceStage("merge", tsMs);
        prNumber = positiveInt(p.prNumber) ?? prNumber;
        break;
      }

      case "merge_recorded": {
        activeRawStage = "merge";
        advanceStage("merge", tsMs);
        bumpAttempt("merge");
        prNumber = positiveInt(p.prNumber) ?? prNumber;
        prUrl = nonEmptyString(p.prUrl) ?? prUrl;
        completeStage("pr_ci", tsMs);
        completeStage("merge", tsMs);
        break;
      }

      case "correction_candidates_detected": {
        outerStatus = "detected";
        if (Array.isArray(p.candidates)) {
          outerCandidateCount = p.candidates.length;
        }
        break;
      }

      case "correction_loop_recorded": {
        const corrStatus = nonEmptyString(p.status);
        if (
          corrStatus === "skipped_no_candidates" ||
          corrStatus === "routed" ||
          corrStatus === "failed" ||
          corrStatus === "detected"
        ) {
          outerStatus = corrStatus;
        }
        if (Array.isArray(p.candidates)) {
          outerCandidateCount = p.candidates.length;
        }
        const corrThread = nonEmptyString(p.threadId);
        if (corrThread) {
          outerThreadId = corrThread;
          recordThread(corrThread, "correction", "merge", false);
        }
        if (Array.isArray(p.results)) {
          for (const item of p.results) {
            if (!isRecord(item)) continue;
            const pr1 = nonEmptyString(item.pr_url) ?? nonEmptyString(item.prUrl);
            const pr2 = nonEmptyString(item.bstack_pr_url) ?? nonEmptyString(item.bstackPrUrl);
            if (pr1) outerRulePrUrls.add(pr1);
            if (pr2) outerRulePrUrls.add(pr2);
          }
        }
        break;
      }

      case "stage_stopped": {
        const mapped = mapRawStageToMiddleStage(entry.stage, currentStageId);
        stoppedStageId = mapped;
        stopReason = nonEmptyString(p.reason) ?? stopReason;
        break;
      }

      case "run_stopped": {
        status = "stopped";
        fixInFlight = false;
        activeRawStage = null;
        const stopStageRaw = nonEmptyString(p.stage) ?? entry.stage;
        const fallbackStage: TstackMiddleStageId = currentStageId;
        const mapped: TstackMiddleStageId =
          entry.stage === "intake" && fallbackStage !== "intake_issue"
            ? fallbackStage
            : mapRawStageToMiddleStage(stopStageRaw, fallbackStage);
        stoppedStageId = mapped;
        currentStageId = mapped;
        stopReason = nonEmptyString(p.stopReason) ?? stopReason ?? "stopped";
        stopQuestion = nonEmptyString(p.question) ?? nonEmptyString(p.error) ?? stopQuestion;
        const stoppedRole = nonEmptyString(p.role) ?? "stopped";
        recordThread(nonEmptyString(p.threadId), stoppedRole, mapped, false);
        recordThread(nonEmptyString(p.firstThreadId), stoppedRole, mapped, false);
        break;
      }

      case "stop_resumed": {
        const stopSeq = nonNegativeInt(p.stopSeq) ?? entry.seq;
        if (!resumedStopSeqs.has(stopSeq)) {
          resumedStopSeqs.add(stopSeq);
          status = "running";
          stopReason = null;
          stopQuestion = null;
          stoppedStageId = null;
        }
        break;
      }

      case "run_completed": {
        status = "completed";
        fixInFlight = false;
        activeRawStage = null;
        stopReason = null;
        stopQuestion = null;
        stoppedStageId = null;
        completeStage("merge", tsMs);
        currentStageId = "merge";
        highestReachedIndex = 10;
        break;
      }

      case "report_emitted": {
        if (nonEmptyString(p.status) === "completed") {
          status = "completed";
          fixInFlight = false;
          activeRawStage = null;
          currentStageId = "merge";
          highestReachedIndex = 10;
        }
        break;
      }

      default:
        break;
    }
  }

  const retryCount = distinctFixKeys.size + legacyFixCount + checkerCapRetries;
  const currentIndex = stageIndexOf(currentStageId);
  if (currentIndex > highestReachedIndex) highestReachedIndex = currentIndex;

  const segments: TstackStageSegmentStatus[] = TSTACK_MIDDLE_STAGE_IDS.map((stageId, idx) => {
    const stepNumber = idx + 1;
    if (status === "stopped" && (stoppedStageId === stageId || currentStageId === stageId)) {
      return "stopped";
    }
    if (status === "running" && currentStageId === stageId) {
      return "current";
    }
    if (skippedStages.has(stageId)) {
      return status === "completed" || stepNumber < currentIndex ? "skipped" : "pending";
    }
    if (
      retriedStages.has(stageId) &&
      (completedStages.has(stageId) || stepNumber <= highestReachedIndex)
    ) {
      return "retry";
    }
    if (completedStages.has(stageId) || status === "completed" || stepNumber < currentIndex) {
      return "done";
    }
    return "pending";
  });

  const inner = deriveInnerStep({
    status,
    activeRawStage,
    fixInFlight,
    proofCommandsHint,
  });

  const startMs = parseTimestampMs(startedAt);
  const endMs = parseTimestampMs(updatedAt);
  const elapsedMs = startMs !== null && endMs !== null && endMs >= startMs ? endMs - startMs : 0;

  const sortedThreads: TstackLoopThreadBinding[] = [...threadBindings.entries()]
    .sort((a, b) => a[1].order - b[1].order)
    .map(([threadId, meta]) => ({
      threadId,
      role: meta.role,
      stageId: meta.stageId,
      active: status === "running" && threadId === latestActiveThreadId,
    }));

  const primaryThreadId =
    originThreadId ?? latestActiveThreadId ?? sortedThreads[0]?.threadId ?? null;

  const stageRows: TstackLoopStageRow[] = TSTACK_MIDDLE_STAGE_IDS.map((stageId, idx) => ({
    stageId,
    index: idx + 1,
    status: segments[idx]!,
    attempts: stageAttempts.get(stageId) ?? 0,
    durationMs: stageDurationMs.get(stageId) ?? null,
    threadId: stageThreadId.get(stageId) ?? (stageId === "intake_issue" ? originThreadId : null),
    url:
      stageId === "intake_issue"
        ? issueUrl
        : stageId === "pr_ci" || stageId === "merge"
          ? prUrl
          : null,
    rulesCount: stageId === "key" ? keyRulesCount : null,
    reviewRound: stageId === "review" && reviewRound > 0 ? reviewRound : null,
    maxReviewRounds: stageId === "review" ? maxReviewRounds : null,
    openBlockers: stageId === "review" ? openBlockers : null,
    prNumber: stageId === "pr_ci" || stageId === "merge" ? prNumber : null,
    ciSummary: stageId === "pr_ci" ? ciSummary : null,
  }));

  const title = summarizeTitle({
    prTitle,
    requestText: input.requestText,
    repoSlug,
    branch,
    runId: input.runId,
  });

  return {
    summary: {
      runId: input.runId,
      title,
      repoSlug,
      repoRoot,
      projectId,
      branch,
      originThreadId,
      primaryThreadId,
      splitParentRunId,
      splitPartCount,
      status,
      middleStageId: currentStageId,
      middleStageIndex: currentIndex,
      segments,
      innerStepId: inner?.stepId ?? null,
      innerStepIndex: inner?.stepIndex ?? null,
      outerLoop: {
        status: outerStatus,
        candidateCount: outerCandidateCount,
        rulePrUrls: [...outerRulePrUrls],
        threadId: outerThreadId,
      },
      retryCount,
      reviewRound,
      maxReviewRounds,
      openBlockers,
      keyRulesCount,
      issueNumber,
      issueUrl,
      prNumber,
      prUrl,
      ciSummary,
      stopReason,
      stopQuestion,
      startedAt,
      updatedAt,
      elapsedMs,
      truncatedTail,
      threads: sortedThreads,
      stageRows,
    },
    splitChildRunIds,
  };
}

const STATUS_PRIORITY: Readonly<Record<TstackLoopRunStatus, number>> = {
  running: 0,
  stopped: 1,
  completed: 2,
};

function sortLoopRuns(
  runs: ReadonlyArray<TstackLoopRunSummary>,
): ReadonlyArray<TstackLoopRunSummary> {
  return [...runs].sort((a, b) => {
    const statusDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status];
    if (statusDiff !== 0) return statusDiff;
    if (a.updatedAt !== b.updatedAt) {
      return a.updatedAt > b.updatedAt ? -1 : 1;
    }
    return a.runId.localeCompare(b.runId);
  });
}

/**
 * Folds split child runs' thread constellations and active stage progress into their parent run
 * when the parent exists in the same state directory, preventing duplicate top-level rows while
 * ensuring opening any child role thread still resolves to the parent run.
 */
export function linkAndSortParsedRuns(
  parsedRuns: ReadonlyArray<ParsedRunInternal>,
  maxRuns = 40,
): ReadonlyArray<TstackLoopRunSummary> {
  const byId = new Map<string, ParsedRunInternal>();
  for (const item of parsedRuns) {
    byId.set(item.summary.runId, item);
  }

  const childrenByParent = new Map<string, TstackLoopRunSummary[]>();
  const foldedChildIds = new Set<string>();

  for (const item of parsedRuns) {
    const parentId = item.summary.splitParentRunId;
    if (parentId && byId.has(parentId)) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(item.summary);
      childrenByParent.set(parentId, list);
      foldedChildIds.add(item.summary.runId);
    }
  }

  for (const item of parsedRuns) {
    for (const childId of item.splitChildRunIds) {
      const child = byId.get(childId);
      if (child && !foldedChildIds.has(childId)) {
        const list = childrenByParent.get(item.summary.runId) ?? [];
        list.push(child.summary);
        childrenByParent.set(item.summary.runId, list);
        foldedChildIds.add(childId);
      }
    }
  }

  const merged: TstackLoopRunSummary[] = [];

  for (const item of parsedRuns) {
    if (foldedChildIds.has(item.summary.runId)) continue;
    const children = childrenByParent.get(item.summary.runId);
    if (!children || children.length === 0) {
      merged.push(item.summary);
      continue;
    }

    const sortedChildren = sortLoopRuns(children);
    const activeOrStoppedChild =
      sortedChildren.find((c) => c.status === "stopped") ??
      sortedChildren.find((c) => c.status === "running") ??
      sortedChildren[0]!;

    const mergedThreads = new Map<string, TstackLoopThreadBinding>();
    for (const binding of item.summary.threads) {
      mergedThreads.set(binding.threadId, binding);
    }
    for (const child of sortedChildren) {
      for (const binding of child.threads) {
        if (!mergedThreads.has(binding.threadId)) {
          mergedThreads.set(binding.threadId, binding);
        }
      }
    }

    const totalRetries =
      item.summary.retryCount + children.reduce((sum, child) => sum + child.retryCount, 0);
    const latestUpdatedAt = children.reduce(
      (max, child) => (child.updatedAt > max ? child.updatedAt : max),
      item.summary.updatedAt,
    );

    const parentInSplit =
      item.summary.middleStageId === "split" && item.summary.status !== "completed";

    const mergedRulePrUrls = new Set<string>(item.summary.outerLoop.rulePrUrls);
    let mergedCandidateCount = item.summary.outerLoop.candidateCount;
    let mergedOuterStatus: TstackOuterLoopStatus = item.summary.outerLoop.status;
    let mergedOuterThreadId = item.summary.outerLoop.threadId;
    for (const child of sortedChildren) {
      for (const url of child.outerLoop.rulePrUrls) {
        mergedRulePrUrls.add(url);
      }
      mergedCandidateCount += child.outerLoop.candidateCount;
      if (child.outerLoop.status === "routed") {
        mergedOuterStatus = "routed";
      } else if (child.outerLoop.status === "detected" && mergedOuterStatus === "idle") {
        mergedOuterStatus = "detected";
      }
      mergedOuterThreadId ??= child.outerLoop.threadId;
    }

    const projectedSegments: TstackLoopRunSummary["segments"] = parentInSplit
      ? [
          item.summary.segments[0] === "pending"
            ? activeOrStoppedChild.segments[0]!
            : item.summary.segments[0]!,
          "done",
          ...activeOrStoppedChild.segments.slice(2),
        ]
      : item.summary.segments;

    const projectedStageRows: ReadonlyArray<TstackLoopStageRow> = parentInSplit
      ? TSTACK_MIDDLE_STAGE_IDS.map((_, idx) => {
          const baseRow =
            idx <= 1 ? item.summary.stageRows[idx]! : activeOrStoppedChild.stageRows[idx]!;
          return {
            ...baseRow,
            status: projectedSegments[idx]!,
          };
        })
      : item.summary.stageRows;

    merged.push({
      ...item.summary,
      status:
        item.summary.status === "stopped"
          ? "stopped"
          : activeOrStoppedChild.status === "stopped"
            ? "stopped"
            : item.summary.status === "running" || activeOrStoppedChild.status === "running"
              ? "running"
              : "completed",
      middleStageId: parentInSplit
        ? activeOrStoppedChild.middleStageId
        : item.summary.middleStageId,
      middleStageIndex: parentInSplit
        ? activeOrStoppedChild.middleStageIndex
        : item.summary.middleStageIndex,
      segments: projectedSegments,
      stageRows: projectedStageRows,
      innerStepId: parentInSplit ? activeOrStoppedChild.innerStepId : item.summary.innerStepId,
      innerStepIndex: parentInSplit
        ? activeOrStoppedChild.innerStepIndex
        : item.summary.innerStepIndex,
      reviewRound: parentInSplit ? activeOrStoppedChild.reviewRound : item.summary.reviewRound,
      maxReviewRounds: parentInSplit
        ? activeOrStoppedChild.maxReviewRounds
        : item.summary.maxReviewRounds,
      openBlockers: parentInSplit ? activeOrStoppedChild.openBlockers : item.summary.openBlockers,
      keyRulesCount:
        parentInSplit && activeOrStoppedChild.keyRulesCount !== null
          ? activeOrStoppedChild.keyRulesCount
          : item.summary.keyRulesCount,
      prNumber:
        parentInSplit && activeOrStoppedChild.prNumber !== null
          ? activeOrStoppedChild.prNumber
          : item.summary.prNumber,
      prUrl:
        parentInSplit && activeOrStoppedChild.prUrl !== null
          ? activeOrStoppedChild.prUrl
          : item.summary.prUrl,
      ciSummary:
        parentInSplit && activeOrStoppedChild.ciSummary !== null
          ? activeOrStoppedChild.ciSummary
          : item.summary.ciSummary,
      outerLoop: {
        status: mergedOuterStatus,
        candidateCount: mergedCandidateCount,
        rulePrUrls: [...mergedRulePrUrls],
        threadId: mergedOuterThreadId,
      },
      stopReason: item.summary.stopReason ?? activeOrStoppedChild.stopReason,
      stopQuestion: item.summary.stopQuestion ?? activeOrStoppedChild.stopQuestion,
      retryCount: totalRetries,
      splitPartCount: item.summary.splitPartCount ?? children.length,
      updatedAt: latestUpdatedAt,
      elapsedMs: (() => {
        const sMs = parseTimestampMs(item.summary.startedAt);
        const eMs = parseTimestampMs(latestUpdatedAt);
        return sMs !== null && eMs !== null && eMs >= sMs ? eMs - sMs : item.summary.elapsedMs;
      })(),
      threads: [...mergedThreads.values()],
    });
  }

  return sortLoopRuns(merged).slice(0, maxRuns);
}
