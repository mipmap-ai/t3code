import { msg } from "gt-i18n";
import type {
  OrchestrationV2RunStatus,
  OrchestrationV2TurnItem,
  UltraBot,
} from "@t3tools/contracts";
import type { EnvironmentConnectionPhase } from "./connection/presentation.ts";
import type { ThreadFeedEntry } from "./work-log/threadFeed.ts";
import { type Headshot, measuredHeadshot } from "./botHeadshot.ts";

export const portalLabels = {
  starting: msg("Getting started"),
  working: msg("Working"),
  thinking: msg("Thinking"),
  web: msg("Searching the web"),
  files: msg("Searching files"),
  editing: msg("Editing files"),
  command: msg("Running a command"),
  tool: msg("Using a tool"),
  found: msg("Reviewing results"),
  reply: msg("Writing a reply"),
  waiting: msg("Waiting for you"),
  queue: msg("Waiting for capacity"),
};
export type PortalActivity = keyof typeof portalLabels | "idle";
export type PortalClip = "work" | "idle" | "reply" | "found" | "queue";
export function portalClip(activity: PortalActivity): PortalClip {
  if (activity === "idle" || activity === "waiting") return "idle";
  if (activity === "queue") return "queue";
  return activity === "reply" || activity === "found" ? activity : "work";
}
export function showTyping(activity: PortalActivity) {
  return portalClip(activity) === "work" || activity === "found";
}

// Existing skiing avatars predate separate scene attachments.
export function avatarScenery(description?: string) {
  return /\b(ski(?:s|ing|er|ers)?|snow\w*|winter|alpine)\b/iu.test(description ?? "")
    ? "snow"
    : "room";
}

export function avatarCharacter(description: UltraBot["avatarDescription"], name = "") {
  if (/\bcapybaras?\b/iu.test(description ?? "")) return "capybara";
  if (!description?.trim() && name.trim().toLowerCase() === "fleet harvest") return "heron";
  if (
    /(?<!\p{L})(heron|quill|reiher|garza|héron|czapla|garça|цапля|häger)(?!\p{L})|サギ|鷺|苍鹭|왜가리/iu.test(
      description ?? "",
    )
  )
    return "heron";
  if (
    /(?<!\p{L})(robot|android|droid|automaton|roboter|robô|робот)(?!\p{L})|ロボット|机器人|로봇/iu.test(
      description ?? "",
    )
  )
    return "robot";
  if (
    /(?<!\p{L})(bear|teddy|grizzly|cub|bär|oso|ours|niedźwiedź|urso|медведь|björn)(?!\p{L})|クマ|곰|熊/iu.test(
      description ?? "",
    )
  )
    return "bear";
  return "fox";
}

const stockHeadshots: Record<ReturnType<typeof avatarCharacter>, Headshot> = {
  fox: { x: 0.5, y: 0.39, size: 0.74 },
  bear: { x: 0.5, y: 0.42, size: 0.72 },
  robot: { x: 0.5, y: 0.39, size: 0.74 },
  capybara: { x: 0.42, y: 0.36, size: 0.52 },
  heron: { x: 0.5, y: 0.32, size: 0.62 },
};

/** The close-up an idle Bot shows, or null while it acts, when its whole body is in view. */
export function portalHeadshot(
  bot: Pick<UltraBot, "name" | "avatarDescription" | "avatar">,
  clip: PortalClip,
): Headshot | "measuring" | null {
  if (clip !== "idle") return null;
  if (bot.avatar) return measuredHeadshot(bot.avatar.still) ?? "measuring";
  return stockHeadshots[avatarCharacter(bot.avatarDescription, bot.name)];
}

type Cue = Pick<OrchestrationV2TurnItem, "type" | "status" | "runId">;
export function portalActivity(
  working: boolean,
  waiting: boolean,
  item?: Cue,
  waitingForCapacity = false,
): PortalActivity {
  if (waiting) return "waiting";
  if (waitingForCapacity) return "queue";
  if (!working) return "idle";
  if (!item || item.type === "user_message") return "starting";
  if (item.type === "assistant_message") return "reply";
  if (
    item.status === "completed" &&
    (item.type === "web_search" ||
      item.type === "file_search" ||
      item.type === "dynamic_tool" ||
      item.type === "command_execution")
  )
    return "found";
  if (item.status === "failed" || item.status === "cancelled" || item.status === "interrupted")
    return "working";
  switch (item.type) {
    case "reasoning":
      return "thinking";
    case "web_search":
      return "web";
    case "file_search":
      return "files";
    case "file_change":
      return "editing";
    case "command_execution":
      return "command";
    case "dynamic_tool":
      return "tool";
    default:
      return "working";
  }
}

export const portalStatusLabels = {
  answering: msg("Answering"),
  job: msg("Running a job"),
  approval: msg("Needs your approval"),
  input: msg("Needs your answer"),
  waiting: portalLabels.waiting,
  queue: portalLabels.queue,
  offline: msg("Host offline"),
};
/** What the chip under a Bot's name says and the color of the ring on its avatar. */
export type PortalStatus = keyof typeof portalStatusLabels | "idle";

/**
 * A Bot chat question is answered before any provider session starts, so its run never reaches
 * `running`. A job's run does, and only a job's provider emits tool or reasoning items.
 */
export function portalRunIsJob(
  runStatus: OrchestrationV2RunStatus | null | undefined,
  cue?: Pick<Cue, "type">,
) {
  if (runStatus === "running" || runStatus === "waiting") return true;
  return cue !== undefined && cue.type !== "user_message" && cue.type !== "assistant_message";
}

export function portalHostOffline(phase: EnvironmentConnectionPhase | null | undefined) {
  return phase === "offline" || phase === "error" || phase === "unsupported";
}

export function portalStatus(input: {
  readonly activity: PortalActivity;
  readonly request: "approval" | "input" | null;
  readonly offline: boolean;
  readonly job: boolean;
}): PortalStatus {
  if (input.offline) return "offline";
  if (input.request) return input.request;
  if (input.activity === "waiting") return "waiting";
  if (input.activity === "queue") return "queue";
  if (input.activity === "idle") return "idle";
  return input.job ? "job" : "answering";
}

/** The step a running job is on, when it says more than "working". */
export function portalStatusDetail(status: PortalStatus, activity: PortalActivity) {
  if (status !== "job" || activity === "idle" || activity === "waiting" || activity === "queue")
    return;
  return activity === "starting" || activity === "working" ? undefined : activity;
}

// Only use the current turn. Never copy a command, its arguments or model reasoning into the badge.
export function latestPortalCue(
  entries: readonly { readonly item: Cue }[],
  runId: string | null | undefined,
) {
  if (!runId) return;
  return entries.findLast(({ item }) => item.runId === runId)?.item;
}
export function mobilePortalCue(
  feed: readonly ThreadFeedEntry[],
  runId: string | null | undefined,
) {
  if (!runId) return;
  for (let i = feed.length - 1; i >= 0; i--) {
    const row = feed[i];
    if (row?.type === "message" && row.message.runId === runId)
      return row.message.projectedItem?.item;
    if (row?.type === "activity-group" && row.runId === runId)
      return row.activities.at(-1)?.projectedItem.item;
    if (row?.type === "work-toggle" && row.runId === runId && row.live) return row.liveItem;
  }
}

/** A generated avatar's file for a pose: its clip while animating, otherwise (or if missing) the still. */
export function generatedAvatarFile(
  avatar: UltraBot["avatar"],
  clip: PortalClip,
  animate: boolean,
): string | undefined {
  if (!avatar) return;
  const animated = animate
    ? (avatar.clips[clip] ?? (clip === "queue" ? avatar.clips.idle : undefined))
    : undefined;
  return animated ?? avatar.still;
}

/** Avatar files are attachments on the Bot's host, fetched by signed URL rather than over the socket. */
export function avatarAsset(attachmentId: string) {
  return { _tag: "attachment", attachmentId, disposition: "inline" } as const;
}

/** The Bot whose four avatar options were proposed in this thread, if any. */
export function threadAvatarDraft<T extends { readonly bot: UltraBot }>(
  entries: readonly T[],
  threadId: string | undefined,
) {
  if (!threadId) return;
  return entries.find((entry) => entry.bot.avatarDraft?.threadId === threadId);
}
