import { describe, expect, it } from "vite-plus/test";
import { RunId } from "@t3tools/contracts";
import {
  portalActivity,
  portalClip,
  showTyping,
  latestPortalCue,
  avatarCharacter,
  generatedAvatarFile,
  threadAvatarDraft,
  portalHostOffline,
  portalRunIsJob,
  portalStatus,
  portalStatusDetail,
} from "./botPortal.ts";
describe("Bot performances", () => {
  const runId = RunId.make("current");
  const search = { type: "web_search", status: "running", runId } as const;
  it("keeps the avatar on the current turn through search, results, and response", () => {
    const items = [
      { item: search },
      { item: { ...search, runId: RunId.make("previous"), type: "assistant_message" as const } },
    ];
    expect(latestPortalCue(items, runId)).toBe(search);
    expect(latestPortalCue(items, null)).toBeUndefined();
    const searching = portalActivity(true, false, search);
    expect(searching).toBe("web");
    expect(showTyping(searching)).toBe(true);
    expect(portalClip(portalActivity(true, false, { ...search, status: "completed" }))).toBe(
      "found",
    );
    expect(portalClip(portalActivity(true, false, { ...search, status: "failed" }))).toBe("work");
    const reply = portalActivity(true, false, { ...search, type: "assistant_message" });
    expect(reply).toBe("reply");
    expect(showTyping(reply)).toBe(false);
  });
  it("stops typing for approvals and terminal turns even with a stale tool", () => {
    expect(portalActivity(true, true, search)).toBe("waiting");
    expect(showTyping("waiting")).toBe(false);
    expect(portalActivity(false, false, search)).toBe("idle");
    expect(showTyping("idle")).toBe(false);
  });
  it("selects the generated capybara performance from a natural description", () => {
    expect(avatarCharacter("A CAPYBARA in a bathrobe and shades", "Fleet Harvest")).toBe(
      "capybara",
    );
    expect(avatarCharacter("a cat", "Fleet Harvest")).toBe("fox");
  });
  it("uses the same character across all clips and defaults old bots to Pip", () => {
    expect(avatarCharacter(undefined)).toBe("fox");
    expect(avatarCharacter(undefined, "Fleet Harvest")).toBe("heron");
    expect(avatarCharacter("A fox", "Fleet Harvest")).toBe("fox");
    expect(avatarCharacter("Quill the clockwork heron")).toBe("heron");
    expect(avatarCharacter("a friendly ROBOT")).toBe("robot");
    expect(avatarCharacter("brown bear in a hoodie")).toBe("bear");
  });
});
describe("Generated avatars", () => {
  const avatar = { description: "A moth", still: "still", clips: { work: "work-clip" } };
  it("plays the clip for a pose and falls back to the still when paused or missing", () => {
    expect(generatedAvatarFile(avatar, "work", true)).toBe("work-clip");
    expect(generatedAvatarFile(avatar, "work", false)).toBe("still");
    expect(generatedAvatarFile(avatar, "reply", true)).toBe("still");
    expect(generatedAvatarFile(undefined, "work", true)).toBeUndefined();
  });
  it("shows four options only in the thread that proposed them", () => {
    const draft = { description: "A moth", options: ["a", "b", "c", "d"], threadId: "t1" };
    const entries = [{ bot: { avatarDraft: draft } }, { bot: {} }] as unknown as Parameters<
      typeof threadAvatarDraft
    >[0];
    expect(threadAvatarDraft(entries, "t1")).toBe(entries[0]);
    expect(threadAvatarDraft(entries, "t2")).toBeUndefined();
    expect(threadAvatarDraft(entries, undefined)).toBeUndefined();
  });
});
describe("Bot portal status", () => {
  const status = (input: Partial<Parameters<typeof portalStatus>[0]>) =>
    portalStatus({ activity: "idle", request: null, offline: false, job: false, ...input });
  it("tells a chat answer from a job by whether the provider run started", () => {
    expect(portalRunIsJob("starting")).toBe(false);
    expect(portalRunIsJob("starting", { type: "user_message" })).toBe(false);
    expect(portalRunIsJob("running")).toBe(true);
    expect(portalRunIsJob("starting", { type: "reasoning" })).toBe(true);
    expect(status({ activity: "starting" })).toBe("answering");
    expect(status({ activity: "web", job: true })).toBe("job");
  });
  it("names the request a Bot waits on and puts an offline host first", () => {
    expect(status({ activity: "waiting", request: "approval", job: true })).toBe("approval");
    expect(status({ activity: "waiting", request: "input" })).toBe("input");
    expect(status({ activity: "waiting" })).toBe("waiting");
    expect(status({ activity: "web", request: "approval", offline: true })).toBe("offline");
    expect(status({ offline: true })).toBe("offline");
    expect(portalHostOffline("error")).toBe(true);
    expect(portalHostOffline("reconnecting")).toBe(false);
    expect(status({})).toBe("idle");
  });
  it("adds a job's current step only when it is specific", () => {
    expect(portalStatusDetail("job", "editing")).toBe("editing");
    expect(portalStatusDetail("job", "working")).toBeUndefined();
    expect(portalStatusDetail("job", "starting")).toBeUndefined();
    expect(portalStatusDetail("answering", "reply")).toBeUndefined();
  });
});
