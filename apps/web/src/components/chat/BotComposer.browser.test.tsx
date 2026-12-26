import "~/index.css";

import type { BotChoice } from "@t3tools/client-runtime/bot-editor";
import {
  EMPTY_BOT_PREFERENCES,
  botInstallations,
  isBotHostRemembered,
  rememberBotHost,
  setBotHostRemembered,
  toggleBotPin,
} from "@t3tools/client-runtime/bot-preferences";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { createRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import {
  BotComposerContext,
  BotComposerStack,
  BotControls,
  BotPicker,
  type useBotComposer,
} from "./BotComposer";
import { BotPortal } from "./BotPortal";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";

type BotComposerValue = ReturnType<typeof useBotComposer>;

const ENV_ID = EnvironmentId.make("env-1");
const PROJECT_ID = ProjectId.make("proj-1");
const BOT_THREAD_ID = ThreadId.make("thread:bot-chat:1");

const CHOICE: BotChoice = {
  key: JSON.stringify([ENV_ID, "bot-scout"]),
  environmentId: ENV_ID,
  environment: "Mini",
  project: "Workshop",
  logicalBotId: "bot-scout",
  remote: false,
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
    recent: [],
    preferences: EMPTY_BOT_PREFERENCES,
    togglePin: () => undefined,
    installations: botInstallations([CHOICE], selected),
    hostRemembered: true,
    setHostRemembered: () => undefined,
    editBot: () => undefined,
    selected,
    paused: false,
    focusComposer: { current: null },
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

const REMOTE_ENV_ID = EnvironmentId.make("env-2");
const REMOTE_SCOUT: BotChoice = {
  ...CHOICE,
  key: JSON.stringify([REMOTE_ENV_ID, "bot-other-scout"]),
  environmentId: REMOTE_ENV_ID,
  environment: "VPS",
  logicalBotId: "bot-other-scout",
  remote: true,
  bot: { ...CHOICE.bot, id: "bot-other-scout" },
};
const MIRROR: BotChoice = {
  ...CHOICE,
  key: JSON.stringify([REMOTE_ENV_ID, "bot-scout"]),
  environmentId: REMOTE_ENV_ID,
  environment: "VPS",
  remote: true,
};

function PickerHarness(props: {
  readonly choices: readonly BotChoice[];
  readonly recent?: readonly string[];
  readonly initial?: BotChoice;
  readonly onFocusComposer?: () => void;
  readonly onSelect?: (choice: BotChoice | undefined) => void;
  readonly onEditBot?: (choice: Pick<BotChoice, "environmentId" | "bot">) => void;
  readonly belowRoom?: boolean;
}) {
  const [selected, setSelected] = useState<BotChoice | undefined>(props.initial);
  const [preferences, setPreferences] = useState(EMPTY_BOT_PREFERENCES);
  const value: BotComposerValue = {
    choices: [...props.choices],
    recent: props.recent ?? [],
    preferences,
    togglePin: (id) => setPreferences((current) => toggleBotPin(current, id)),
    installations: botInstallations(props.choices, selected),
    hostRemembered: isBotHostRemembered(preferences, selected?.logicalBotId ?? ""),
    setHostRemembered: (remember) => {
      if (selected) setPreferences((current) => setBotHostRemembered(current, selected, remember));
    },
    editBot: (choice) => props.onEditBot?.(choice),
    selected,
    paused: false,
    focusComposer: { current: props.onFocusComposer ?? null },
    lastSent: null,
    reason: null,
    select: (choice) => {
      props.onSelect?.(choice);
      setSelected(choice);
      if (choice) setPreferences((current) => rememberBotHost(current, choice));
    },
    openLastSent: () => undefined,
    dismissLastSent: () => undefined,
    busy: false,
    send: async () => undefined,
  };
  return (
    <BotComposerContext value={value}>
      {/* The composer sits low on screen, so its popovers open upward into this room. */}
      {props.belowRoom && <div style={{ height: 360 }} />}
      <BotPicker />
      <BotControls showPicker={false} />
      <textarea aria-label="Message" />
    </BotComposerContext>
  );
}

const groupNames = () =>
  [...document.querySelectorAll<HTMLElement>("[data-bot-group]")].map(
    (row) => row.dataset.botGroup,
  );

describe("BotPortal", () => {
  it("fills the lens with the head when idle and shows the whole body only during an action", async () => {
    const portal = (activity: "idle" | "command") => (
      <BotPortal
        environmentId={ENV_ID}
        bot={CHOICE.bot}
        activity={activity}
        status={activity === "idle" ? "idle" : "job"}
      />
    );
    await using screen = await render(portal("idle"));
    const scale = () => {
      const lens = screen.container.querySelector<HTMLElement>("[data-bot-lens]")!;
      const actor = lens.querySelector<HTMLElement>("img + img")!;
      return actor.offsetWidth / lens.offsetWidth;
    };
    expect(scale()).toBeGreaterThan(1.2);
    await screen.rerender(portal("command"));
    expect(scale()).toBeLessThan(1);
    await screen.rerender(portal("idle"));
    expect(scale()).toBeGreaterThan(1.2);
  });
});

describe("BotPicker", () => {
  it("lists this machine's Bot before a same-name remote one, marks the remote host and shows avatars", async () => {
    await using screen = await render(
      <PickerHarness choices={[REMOTE_SCOUT, CHOICE]} recent={["bot-other-scout"]} />,
      { router: false },
    );
    await userEvent.click(screen.getByRole("button", { name: /Choose Bot/i }));
    await expect.element(page.getByPlaceholder("Search Bots")).toBeInTheDocument();
    expect(groupNames()).toEqual(["bot-scout", "bot-other-scout"]);
    const remoteRow = document.querySelector('[data-bot-group="bot-other-scout"]')!;
    expect(remoteRow.querySelector('[aria-label="Remote"]')).not.toBeNull();
    expect(document.querySelector('[data-bot-group="bot-scout"] [aria-label="Remote"]')).toBeNull();
    expect(document.querySelectorAll("[data-bot-group] img[data-bot-avatar]")).toHaveLength(2);
  });

  it("picks the local install on Enter and hands focus back to the composer", async () => {
    const onFocusComposer = vi.fn();
    const onSelect = vi.fn();
    await using screen = await render(
      <PickerHarness
        choices={[REMOTE_SCOUT, CHOICE]}
        onFocusComposer={onFocusComposer}
        onSelect={onSelect}
      />,
      { router: false },
    );
    await userEvent.click(screen.getByRole("button", { name: /Choose Bot/i }));
    await userEvent.type(page.getByPlaceholder("Search Bots"), "sco{Enter}");
    await expect.element(page.getByPlaceholder("Search Bots")).not.toBeInTheDocument();
    expect(onSelect).toHaveBeenLastCalledWith(CHOICE);
    await vi.waitFor(() => expect(onFocusComposer).toHaveBeenCalled());
  });

  it("moves through results with the arrow keys", async () => {
    const onSelect = vi.fn();
    await using screen = await render(
      <PickerHarness choices={[REMOTE_SCOUT, CHOICE]} onSelect={onSelect} />,
      { router: false },
    );
    await userEvent.click(screen.getByRole("button", { name: /Choose Bot/i }));
    await userEvent.keyboard("{ArrowDown}{Enter}");
    expect(onSelect).toHaveBeenLastCalledWith(REMOTE_SCOUT);
  });

  it("offers each host of one logical Bot as a choice", async () => {
    const onSelect = vi.fn();
    await using screen = await render(
      <PickerHarness choices={[MIRROR, CHOICE]} onSelect={onSelect} />,
      {
        router: false,
      },
    );
    await userEvent.click(screen.getByRole("button", { name: /Choose Bot/i }));
    expect(groupNames()).toEqual(["bot-scout"]);
    const hosts = page.getByRole("group", { name: /Choose a host for Scout/i });
    await userEvent.click(hosts.getByRole("button", { name: /VPS/ }));
    expect(onSelect).toHaveBeenLastCalledWith(MIRROR);
  });

  it("explains an empty search and clears a selection without losing the picker", async () => {
    const onSelect = vi.fn();
    await using screen = await render(
      <PickerHarness choices={[CHOICE]} initial={CHOICE} onSelect={onSelect} />,
      { router: false },
    );
    await userEvent.click(screen.getByRole("button", { name: /^Scout/ }));
    await userEvent.type(page.getByPlaceholder("Search Bots"), "zzz");
    await expect.element(page.getByText("No Bots match your search.")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByPlaceholder("Search Bots")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Clear Bot" }));
    expect(onSelect).toHaveBeenLastCalledWith(undefined);
    await expect.element(screen.getByRole("button", { name: /Choose Bot/i })).toBeInTheDocument();
  });
});

describe("Bot favorites", () => {
  it("pins a Bot ahead of the others and unpins it again", async () => {
    await using screen = await render(<PickerHarness choices={[REMOTE_SCOUT, CHOICE]} />, {
      router: false,
    });
    await userEvent.click(screen.getByRole("button", { name: /Choose Bot/i }));
    expect(groupNames()).toEqual(["bot-scout", "bot-other-scout"]);
    const pin = page.getByRole("button", { name: "Pin Scout" }).nth(1);
    await userEvent.click(pin);
    expect(groupNames()).toEqual(["bot-other-scout", "bot-scout"]);
    const unpin = page.getByRole("button", { name: "Unpin Scout" });
    await expect.element(unpin).toHaveAttribute("aria-pressed", "true");
    await userEvent.click(unpin);
    expect(groupNames()).toEqual(["bot-scout", "bot-other-scout"]);
  });
});

describe("Bot composer chip", () => {
  it("names host, model and permissions once, and switches host from its rows", async () => {
    const onSelect = vi.fn();
    await using screen = await render(
      <PickerHarness belowRoom choices={[MIRROR, CHOICE]} initial={CHOICE} onSelect={onSelect} />,
      { router: false },
    );
    const chip = screen.getByRole("button", { name: "Where and how Scout runs" });
    await expect.element(chip).toHaveTextContent("Mini · demo · Asks before acting");
    await userEvent.click(chip);
    const hosts = page.getByRole("radiogroup", { name: "Runs on" });
    await expect.element(hosts.getByRole("radio", { name: /Mini/ })).toBeChecked();
    // The details spell out the full model and permissions, whatever the chip had room for.
    await expect.element(page.getByText("Asks before acting", { exact: true })).toBeVisible();
    await expect.element(page.getByText("demo", { exact: true })).toBeVisible();
    await userEvent.click(hosts.getByRole("radio", { name: /VPS/ }));
    expect(onSelect).toHaveBeenLastCalledWith(MIRROR);
    await expect.element(chip).toHaveTextContent("VPS · demo · Asks before acting");
  });

  it("disables a host that can't run the Bot and edits model and permissions in the Bot editor", async () => {
    const onEditBot = vi.fn();
    const pausedMirror = { ...MIRROR, bot: { ...MIRROR.bot, enabled: false } };
    await using screen = await render(
      <PickerHarness
        belowRoom
        choices={[pausedMirror, CHOICE]}
        initial={CHOICE}
        onEditBot={onEditBot}
      />,
      { router: false },
    );
    await userEvent.click(screen.getByRole("button", { name: "Where and how Scout runs" }));
    await expect.element(page.getByRole("radio", { name: /VPS/ })).toBeDisabled();
    await userEvent.click(page.getByRole("button", { name: "Edit Bot" }));
    expect(onEditBot).toHaveBeenCalledWith(CHOICE);
  });
});

describe("BotChip host memory", () => {
  it("turns host memory off without changing the target, and back on for the current host", async () => {
    await using screen = await render(
      <PickerHarness belowRoom choices={[MIRROR, CHOICE]} initial={CHOICE} />,
      { router: false },
    );
    const chip = screen.getByRole("button", { name: "Where and how Scout runs" });
    await userEvent.click(chip);
    const remember = page.getByRole("switch", { name: "Remember host" });
    await expect.element(remember).toBeChecked();
    await expect.element(page.getByText("Remember Mini for Scout")).toBeVisible();
    await userEvent.click(remember);
    await expect.element(remember).not.toBeChecked();
    await expect.element(chip).toHaveTextContent("Mini · demo · Asks before acting");
    // Picking another host leaves memory off.
    await userEvent.click(page.getByRole("radio", { name: /VPS/ }));
    await userEvent.click(chip);
    await expect.element(page.getByRole("switch", { name: "Remember host" })).not.toBeChecked();
    await userEvent.click(page.getByRole("switch", { name: "Remember host" }));
    await expect.element(page.getByRole("switch", { name: "Remember host" })).toBeChecked();
    await expect.element(page.getByText("Remember VPS for Scout")).toBeVisible();
  });

  it("offers no host memory when the Bot runs on one host", async () => {
    await using screen = await render(
      <PickerHarness belowRoom choices={[CHOICE]} initial={CHOICE} />,
      { router: false },
    );
    await userEvent.click(screen.getByRole("button", { name: "Where and how Scout runs" }));
    await expect.element(page.getByRole("button", { name: "Edit Bot" })).toBeVisible();
    expect(document.querySelector('[role="switch"]')).toBeNull();
  });
});

describe("Sent-Bot chip destination", () => {
  it("names the host the message went to", async () => {
    await using screen = await render(<StackHarness onOpen={vi.fn()} />, { router: false });
    await expect
      .element(screen.getByRole("button", { name: /Sent to Scout on Mini/i }))
      .toBeInTheDocument();
  });
});

describe("@ suggestions", () => {
  const botItem = (choice: BotChoice): ComposerCommandItem => ({
    type: "bot",
    id: "bot:" + choice.key,
    key: choice.key,
    label: choice.bot.name,
    description: choice.environment + " · " + choice.project,
    environmentId: choice.environmentId,
    bot: choice.bot,
    remote: choice.remote,
  });
  const fileItem: ComposerCommandItem = {
    type: "path",
    id: "path:scout.md",
    path: "scout.md",
    pathKind: "file",
    searchTarget: { environmentId: ENV_ID, cwd: "/repo", query: "sc" },
    label: "scout.md",
    description: "docs",
  };
  const menu = (items: ComposerCommandItem[]) => (
    <ComposerCommandMenu
      listId="composer-test"
      composerFormRef={createRef()}
      items={items}
      resolvedTheme="light"
      isLoading={false}
      triggerKind="path"
      activeItemId={null}
      onHighlightedItemChange={() => undefined}
      onSelect={() => undefined}
      onDismiss={() => undefined}
    />
  );

  it("puts Bots in their own labelled section with avatars, apart from files", async () => {
    await using screen = await render(menu([botItem(CHOICE), botItem(REMOTE_SCOUT), fileItem]), {
      router: false,
    });
    await expect.element(screen.getByText("Files & threads")).toBeInTheDocument();
    const sections = [...document.querySelectorAll<HTMLElement>("[data-composer-section]")];
    expect(sections.map((label) => label.dataset.composerSection)).toEqual(["bots", "items"]);
    const botOptions = [...document.querySelectorAll('[data-composer-item-id^="bot:"]')];
    expect(botOptions).toHaveLength(2);
    for (const option of botOptions)
      expect(option.querySelector("img[data-bot-avatar]")).not.toBeNull();
    expect(botOptions[0]!.querySelector('[aria-label="Remote"]')).toBeNull();
    expect(botOptions[1]!.querySelector('[aria-label="Remote"]')).not.toBeNull();
  });

  it("shows no section labels when only files match", async () => {
    await using screen = await render(menu([fileItem]), { router: false });
    await expect.element(screen.getByText("scout.md")).toBeInTheDocument();
    expect(document.querySelector("[data-composer-section]")).toBeNull();
  });
});
