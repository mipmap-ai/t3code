import { describe, expect, it } from "vite-plus/test";
import { RunId } from "@t3tools/contracts/baseSchemas";
import {
  portalActivity,
  portalClip,
  showTyping,
  latestPortalCue,
  avatarCharacter,
  generatedAvatarFile,
  threadAvatarDraft,
  portalHeadshot,
  portalHostOffline,
  portalRunIsJob,
  portalStatus,
  portalStatusDetail,
} from "./botPortal.ts";
import { headshotLayout, measureHeadshot, silhouetteHeadshot } from "./botHeadshot.ts";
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
describe("Idle headshots", () => {
  /** Solid ellipses on a transparent 128px tile, each as center x, center y, radius x, radius y. */
  const drawn = (...shapes: ReadonlyArray<readonly [number, number, number, number]>) => ({
    width: 128,
    height: 128,
    opaque: (index: number) => {
      const x = index % 128;
      const y = Math.floor(index / 128);
      return shapes.some(([cx, cy, rx, ry]) => ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1);
    },
  });
  const covers = (shot: { x: number; y: number; size: number }, x: number, y: number) =>
    Math.hypot(shot.x - x / 128, shot.y - y / 128) < shot.size / 4;

  it("closes in only while the Bot is idle or waiting and shows its body for every action", () => {
    const fox = { name: "Scout" };
    expect(portalHeadshot(fox, portalClip("idle"))).toMatchObject({ x: 0.5 });
    expect(portalHeadshot(fox, portalClip("waiting"))).toMatchObject({ x: 0.5 });
    for (const activity of ["starting", "thinking", "command", "found", "reply"] as const)
      expect(portalHeadshot(fox, portalClip(activity))).toBeNull();
  });
  it("finds a head at the far end of a long body, not the middle of the tile", () => {
    const shot = silhouetteHeadshot(drawn([28, 50, 18, 18], [72, 66, 48, 16], [114, 40, 4, 26]));
    expect(covers(shot, 28, 50)).toBe(true);
    expect(shot.x + shot.size / 2).toBeLessThan(0.7);
  });
  it("centers between two ears and ignores a thin raised prop", () => {
    const ears = [
      [46, 26, 12, 12],
      [82, 26, 12, 12],
    ] as const;
    const shot = silhouetteHeadshot(
      drawn(...ears, [64, 48, 28, 26], [64, 96, 30, 28], [108, 30, 3, 30]),
    );
    expect(covers(shot, 64, 48)).toBe(true);
  });
  it("ignores a thick prop far to the left that starts just below a head on the right", () => {
    const shot = silhouetteHeadshot(drawn([92, 44, 24, 24], [84, 96, 30, 28], [20, 39, 16, 16]));
    expect(covers(shot, 92, 44)).toBe(true);
  });
  it("holds a generated avatar back until measured, then keeps the frame when a read fails", async () => {
    const avatar = { description: "A moth", still: "moth-still", clips: {} };
    const bot = { name: "Moth", avatar };
    expect(portalHeadshot(bot, "idle")).toBe("measuring");
    expect(portalHeadshot(bot, "work")).toBeNull();
    await measureHeadshot("moth-still", () => Promise.reject(new Error("offline")));
    expect(portalHeadshot(bot, "idle")).toMatchObject({ x: 0.5 });
  });
  it("scales the art so the head's circle fills the lens", () => {
    expect(headshotLayout({ x: 0.25, y: 0.5, size: 0.5 })).toEqual({
      width: "200%",
      height: "200%",
      left: "0%",
      top: "-50%",
    });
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
    expect(portalStatusDetail("queue", "queue")).toBeUndefined();
  });
  it("maps waitingForCapacity to the queue clip and falls back to idle when absent", () => {
    expect(portalActivity(true, false, undefined, true)).toBe("queue");
    expect(portalActivity(true, true, undefined, true)).toBe("waiting");
    expect(portalClip("queue")).toBe("queue");
    expect(status({ activity: "queue" })).toBe("queue");
    expect(
      generatedAvatarFile(
        { description: "A snake", still: "still-1", clips: { idle: "idle-1", queue: "queue-1" } },
        "queue",
        true,
      ),
    ).toBe("queue-1");
    expect(
      generatedAvatarFile(
        { description: "A snake", still: "still-1", clips: { idle: "idle-1" } },
        "queue",
        true,
      ),
    ).toBe("idle-1");
  });
});
