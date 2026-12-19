import type { BotChoice } from "@t3tools/client-runtime/bot-editor";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { BotComposerStack, type useBotComposer } from "./BotComposer";

type BotComposerValue = ReturnType<typeof useBotComposer>;

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("proj-1");
const BOT_THREAD_ID = ThreadId.make("thread:bot-chat:1");

const CHOICE: BotChoice = {
  key: JSON.stringify([ENV_ID, "bot-scout"]),
  environmentId: ENV_ID,
  environment: "Mini",
  project: "Workshop",
  bot: {
    id: "bot-scout",
    name: "Scout",
    instructions: "Check releases",
    description: "",
    enabled: true,
    projectId: PROJECT_ID,
    modelSelection: {
      instanceId: ProviderInstanceId.make("replay"),
      model: "demo",
      options: [],
    },
    runtimeMode: "approval-required" as const,
    interactionMode: "default" as const,
    threadMode: "continue" as const,
    scheduling: "disabled" as const,
    limitMinutes: null,
  },
};

const SENT = {
  owner: "thread-current",
  environmentId: ENV_ID,
  threadId: BOT_THREAD_ID,
  botName: "Scout",
  environment: "Mini",
};

function StackHarness(props: {
  readonly initialSelected?: boolean;
  readonly onOpen: (target: { environmentId: EnvironmentId; threadId: ThreadId }) => void;
}) {
  const [selected, setSelected] = useState<BotChoice | undefined>(
    props.initialSelected ? CHOICE : undefined,
  );
  const [lastSent, setLastSent] = useState<typeof SENT | null>(SENT);

  const value: BotComposerValue = {
    choices: [CHOICE],
    selected,
    lastSent,
    reason: null,
    select: (choice) => setSelected(choice),
    openLastSent: () => {
      if (!lastSent) return;
      const target = { environmentId: lastSent.environmentId, threadId: lastSent.threadId };
      setLastSent(null);
      props.onOpen(target);
    },
    dismissLastSent: () => setLastSent(null),
    busy: false,
    send: async () => undefined,
  };

  return (
    <BotComposerStack value={value}>
      <div>composer body</div>
    </BotComposerStack>
  );
}

describe("BotComposerStack sent-Bot chip", () => {
  it("opens the Bot conversation and clears the chip when tapped", async () => {
    const onOpen = vi.fn();
    await using screen = await render(
      <StackHarness onOpen={onOpen} />,
      // Only testing BotComposerStack chip rendering and callbacks; no router needed.
      { router: false },
    );

    const chip = screen.getByRole("button", { name: /Sent to Scout/i });
    await expect.element(chip).toBeInTheDocument();

    await userEvent.click(chip);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith({
      environmentId: ENV_ID,
      threadId: BOT_THREAD_ID,
    });
    await expect.element(chip).not.toBeInTheDocument();
  });

  it("dismisses the chip without opening the Bot conversation", async () => {
    const onOpen = vi.fn();
    await using screen = await render(
      <StackHarness onOpen={onOpen} />,
      // Only testing BotComposerStack chip rendering and callbacks; no router needed.
      { router: false },
    );

    const chip = screen.getByRole("button", { name: /Sent to Scout/i });
    await expect.element(chip).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await expect.element(chip).not.toBeInTheDocument();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("hides the sent-Bot chip while another Bot is selected in the composer", async () => {
    await using screen = await render(
      <StackHarness initialSelected onOpen={vi.fn()} />,
      // Only testing BotComposerStack chip rendering and callbacks; no router needed.
      { router: false },
    );

    await expect
      .element(screen.getByRole("button", { name: /Sent to Scout/i }))
      .not.toBeInTheDocument();
  });
});
