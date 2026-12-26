import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { BotCommand, UltraBot, UltraBotAvatarDraft } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  animationPreview,
  applyAvatar,
  avatarFailure,
  runAvatarUndo,
} from "./avatarDistribution.ts";
import { hostAvatarPrepare } from "./botEditor.ts";

const bot = (id: string): UltraBot => ({
  id,
  name: "Moth",
  description: "",
  instructions: "Keep watch",
  enabled: true,
  projectId: ProjectId.make("project"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-test" },
  runtimeMode: "approval-required",
  interactionMode: "default",
  threadMode: "new_thread",
  scheduling: "disabled",
  limitMinutes: null,
});
const target = (env: string, environment: string, botId = `moth-${env}`) => ({
  environmentId: EnvironmentId.make(env),
  environment,
  key: JSON.stringify([env, botId]),
  bot: bot(botId),
});
const source = { ...target("here", "Mac mini", "moth"), avatarPrepare: true };
const laptop = target("laptop", "Laptop");
const studio = target("studio", "Studio");
const render = { description: "Snow", still: "bot_avatar-new", clips: { idle: "bot_avatar-idle" } };
const draft: UltraBotAvatarDraft = {
  description: "Snow",
  options: ["bot_avatar-1", "bot_avatar-2", "bot_avatar-3", "bot_avatar-4"],
  selected: 1,
  prepared: { option: 1, avatar: render },
};

type Sent = { environmentId: string; input: BotCommand };
/** Hosts in `down` refuse everything; `refuse` decides avatar commands per host. */
function transport(down: Set<string>, refuse?: (sent: Sent) => string | undefined) {
  const sent: Sent[] = [];
  const ok = <A>(value: A) => Promise.resolve(AsyncResult.success(value));
  const fail = (message: string) =>
    Promise.resolve(AsyncResult.failure(Cause.fail(new Error(message))));
  let upload = 0;
  const io = {
    sent,
    base: (id: EnvironmentId) => `https://${id}.test/`,
    request: () =>
      Promise.resolve({ ok: true, arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)) }),
    sign: () => ok({ relativeUrl: "/asset" }),
    remove: () => ok(undefined),
    mint: ({ environmentId }: { environmentId: EnvironmentId }) =>
      down.has(environmentId)
        ? fail("Environment disconnected.")
        : ok({ attachmentId: `pending-${++upload}`, relativeUrl: "/upload" }),
    command: ({ environmentId, input }: { environmentId: EnvironmentId; input: BotCommand }) => {
      sent.push({ environmentId, input });
      if (down.has(environmentId)) return fail("Environment disconnected.");
      const refused = refuse?.({ environmentId, input });
      if (refused) return fail(refused);
      return ok(
        input.type === "avatar" && input.change.action === "import"
          ? { runs: [], savedAvatar: { ...render, still: `still-on-${environmentId}` } }
          : { runs: [] },
      );
    },
  };
  return io as typeof io & Parameters<typeof applyAvatar>[0];
}
const changes = (sent: Sent[]) =>
  sent.flatMap(({ environmentId, input }) =>
    input.type === "avatar" ? [[environmentId, input.change.action] as const] : [],
  );

describe("multi-host avatar saves", () => {
  it("saves every reachable host, names the rest and keeps them for a retry of the same render", async () => {
    const io = transport(new Set(["studio"]));
    const error = await applyAvatar(io, source, [source, laptop, studio], draft, 1, false).then(
      () => undefined,
      (cause: Error) => cause,
    );
    expect(error?.message).toBe(
      "Saved on Mac mini, Laptop. Could not update Studio. Retry sends the same animation only there.",
    );
    expect(avatarFailure(error)).toEqual({ message: error?.message, canUseStill: false });
    // Studio fails at upload, so it never receives an import.
    expect(changes(io.sent)).toEqual([
      ["laptop", "import"],
      ["here", "deliver"],
      ["here", "finish"],
    ]);
    const deliver = io.sent[1]!.input;
    expect(deliver.type === "avatar" && deliver.change).toEqual({
      action: "deliver",
      still: render.still,
      copy: {
        environmentId: "laptop",
        environment: "Laptop",
        botId: "moth-laptop",
        still: "still-on-laptop",
      },
    });
    const finish = io.sent[2]!.input;
    expect(finish.type === "avatar" && finish.change).toMatchObject({ apply: true, done: false });

    // The host now records Laptop and this host; the retry sends the same render only to Studio.
    const retry = transport(new Set());
    await applyAvatar(
      retry,
      source,
      [source, laptop, studio],
      {
        ...draft,
        prepared: {
          ...draft.prepared!,
          applied: true,
          copies: [
            { environmentId: "laptop", environment: "Laptop", botId: "moth-laptop", still: "s" },
          ],
        },
      },
      1,
      false,
    );
    expect(changes(retry.sent)).toEqual([
      ["studio", "import"],
      ["here", "deliver"],
      ["here", "finish"],
    ]);
    expect(changes(retry.sent).some(([, action]) => action === "prepare")).toBe(false);
  });

  it("starts a host render and returns without waiting for it", async () => {
    const io = transport(new Set());
    const unprepared = { ...draft, prepared: undefined };
    await applyAvatar(io, source, [source, laptop], unprepared, 2, false);
    expect(changes(io.sent)).toEqual([["here", "prepare"]]);
    expect(animationPreview({ avatarDraft: { ...unprepared, animation: { option: 2 } } })).toEqual({
      description: "Snow",
      still: "bot_avatar-2",
      clips: {},
    });
    const failed = { ...unprepared, animation: { option: 2, error: "timed out" } };
    expect(animationPreview({ avatarDraft: failed })).toBeUndefined();
  });

  it("sends nothing to a host that can't preview, names it and keeps the designs", async () => {
    // A c74eaa0 host decodes `apply` (even `stillOnly`) as an immediate paid render.
    for (const host of [
      { ...source, avatarPrepare: false },
      { ...source, avatarPrepare: undefined },
    ]) {
      for (const stillOnly of [false, true]) {
        const io = transport(new Set());
        const unprepared = { ...draft, prepared: undefined };
        const error = await applyAvatar(io, host, [host], unprepared, 2, stillOnly).then(
          () => undefined,
          (cause: unknown) => cause,
        );
        expect(error).toMatchObject({ _tag: "AvatarHostOutdatedError", host: "Mac mini" });
        expect(io.sent).toEqual([]);
        expect(avatarFailure(error)).toEqual({
          message:
            "Mac mini needs an Ultra update before it can preview avatars. Your designs are kept here until then.",
          canUseStill: false,
        });
      }
    }
  });

  it("detects preview support on hosts deployed before the explicit flag", () => {
    expect(hostAvatarPrepare(undefined)).toBe(false);
    expect(hostAvatarPrepare({ skills: true, cloud: false })).toBe(false);
    expect(hostAvatarPrepare({ skills: true, cloud: false, messageRequests: true })).toBe(true);
    expect(hostAvatarPrepare({ skills: true, cloud: false, avatarPrepare: true })).toBe(true);
  });

  it("explains a preview that never started without implying anything was saved", async () => {
    const io = transport(new Set(["here"]));
    const error = await applyAvatar(
      io,
      source,
      [source],
      { ...draft, prepared: undefined },
      2,
      false,
    ).then(
      () => undefined,
      (cause: unknown) => cause,
    );
    expect(changes(io.sent)).toEqual([["here", "prepare"]]);
    const failure = avatarFailure(error);
    expect(failure).toEqual({
      message:
        "Couldn’t start the preview on Mac mini. Nothing was applied and your designs are kept. Check the connection and retry.",
      canUseStill: false,
    });
    expect(failure.message).not.toMatch(/save/iu);
  });

  it("never shows renderer stderr, and still offers safe advice and the still", () => {
    const stderr =
      "warning: override user /Users/brett/.config/ultra-bots/avatar-studio OPENROUTER_API_KEY=sk-or-v1-abc123 Avatar diagnosis: leaked";
    for (const message of [
      // Older hosts appended the renderer's stderr to the failure.
      `The host avatar generator failed: ${stderr}`,
      "The host avatar generator stopped. No local video output was found.",
    ]) {
      const failure = avatarFailure(new Error(message));
      expect(failure).toEqual({
        message: "The renderer stopped. Check Avatar Studio on the source host, or use the still.",
        canUseStill: true,
      });
    }
  });

  it("explains a render a restart cut short without suggesting it was free", () => {
    const failure = avatarFailure(
      new Error(
        "The host restarted before the animation finished. The renderer may already have charged for it, so check Avatar Studio before retrying, or use the still.",
      ),
    );
    expect(failure.canUseStill).toBe(true);
    expect(failure.message).toMatch(/may already be paid for/u);
  });
});

describe("chat undo on other hosts", () => {
  const copies = [
    { environmentId: "laptop", environment: "Laptop", botId: "moth-laptop", still: "s-laptop" },
    { environmentId: "studio", environment: "Studio", botId: "moth-studio", still: "s-studio" },
    { environmentId: "den", environment: "Den", botId: "moth-den", still: "s-den" },
  ];
  const asking = (id: string, claim?: string) => ({
    environmentId: source.environmentId,
    bot: {
      id: "moth",
      previousAvatar: { here: false, copies, undo: { id, ...(claim ? { claim } : {}) } },
    },
  });

  it("claims the request, undoes only copies that still match and reports each outcome", async () => {
    const io = transport(new Set(), ({ environmentId }) =>
      environmentId === "studio"
        ? "The avatar changed. Check the current avatar before undoing."
        : undefined,
    );
    await runAvatarUndo(io, asking("u1"), [source, laptop, studio]);
    expect(io.sent.map(({ environmentId, input }) => [environmentId, input])).toEqual([
      [
        "here",
        expect.objectContaining({
          change: expect.objectContaining({ action: "undoCopies", id: "u1" }),
        }),
      ],
      [
        "laptop",
        {
          type: "avatar",
          id: "moth-laptop",
          change: { action: "undo", expectedStill: "s-laptop" },
        },
      ],
      [
        "studio",
        {
          type: "avatar",
          id: "moth-studio",
          change: { action: "undo", expectedStill: "s-studio" },
        },
      ],
      [
        "here",
        expect.objectContaining({
          change: expect.objectContaining({
            results: [
              { environmentId: "laptop", botId: "moth-laptop", outcome: "restored" },
              { environmentId: "studio", botId: "moth-studio", outcome: "changed" },
              { environmentId: "den", botId: "moth-den", outcome: "unreachable" },
            ],
          }),
        }),
      ],
    ]);
    // A re-render with the same request never undoes a host twice.
    await runAvatarUndo(io, asking("u1"), [source, laptop, studio]);
    expect(io.sent).toHaveLength(4);
  });

  it("leaves a request another app claimed, and touches no host when its claim is refused", async () => {
    const io = transport(new Set());
    await runAvatarUndo(io, asking("u2", "other-app"), [source, laptop]);
    expect(io.sent).toEqual([]);
    const refused = transport(new Set(), ({ environmentId }) =>
      environmentId === "here" ? "Another app is already undoing this change." : undefined,
    );
    await runAvatarUndo(refused, asking("u3"), [source, laptop]);
    expect(changes(refused.sent)).toEqual([["here", "undoCopies"]]);
  });
});
