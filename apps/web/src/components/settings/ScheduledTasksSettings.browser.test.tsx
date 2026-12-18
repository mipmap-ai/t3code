import { RegistryContext } from "@effect/atom-react";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type UnifiedSettings,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask,
  type UltraBot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { createModelCapabilities } from "@t3tools/shared/model";
import { act, render } from "../../../test/render";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { ConfirmDialogHost } from "../ConfirmDialogHost";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");
const task: ScheduledTask = {
  id: ScheduledTaskId.make("nightly"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId,
  threadId: ThreadId.make("older-thread"),
  workspaceStrategy: { type: "root" },
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-09-17T00:00:00.000Z",
  updatedAt: "2026-09-17T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
};

// Stands in for the thread family read the editor makes when the shell lacks the bound thread.
const threadFamilyRead = {
  snapshotSequence: 1,
  threads: [
    {
      id: task.threadId,
      title: "Fix login bug",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    },
  ],
};

const state = vi.hoisted(() => ({
  connected: true,
  tasksLoaded: true,
  remove: vi.fn(),
  tasks: [] as ScheduledTask[],
  bots: [] as UltraBot[],
  botFeatures: undefined as { readonly skills: boolean; readonly cloud: boolean } | undefined,
  secondary: false,
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  settings: null as unknown as UnifiedSettings,
  bot: vi.fn(),
  upsert: vi.fn(),
}));
const secondaryId = EnvironmentId.make("secondary");
const permissions = new Map<string, Atom.Writable<boolean>>();
type TaskList = { readonly tasks: ReadonlyArray<ScheduledTask>; readonly timeZone: string };
// The list each machine streams when several are in scope; unset machines are still loading.
const taskLists = new Map<string, Atom.Writable<AsyncResult.AsyncResult<TaskList>>>();
function taskList(id: string) {
  const existing = taskLists.get(id);
  if (existing) return existing;
  const created = Atom.make<AsyncResult.AsyncResult<TaskList>>(AsyncResult.initial());
  taskLists.set(id, created);
  return created;
}

function setup() {
  state.connected = true;
  state.tasksLoaded = true;
  state.remove.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  state.tasks = [task];
  state.bots = [];
  state.botFeatures = undefined;
  state.secondary = false;
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([]);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.bot.mockReset().mockReturnValue(Effect.succeed({ runs: [] }));
  state.upsert.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  permissions.clear();
  taskLists.clear();
  permissions.set(environmentId, Atom.make(true));
  permissions.set(secondaryId, Atom.make(true));
  permissions.set("", Atom.make(false));
}

function secondaryEnvironment() {
  return { ...environment(), environmentId: secondaryId, label: "Secondary" };
}

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

function environment() {
  return {
    environmentId,
    label: "Laptop",
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: state.connected ? "connected" : "disconnected" },
    serverConfig: state.connected
      ? { environment: { platform: "linux", capabilities: { oneTimeSchedules: true } } }
      : null,
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const scope = () => {
    const entry = environment();
    return {
      scope: { kind: "all", label: "All", members: [], environmentIds: [environmentId] },
      environments: state.secondary ? [entry, secondaryEnvironment()] : [entry],
      connectedEnvironments: state.connected
        ? state.secondary
          ? [entry, secondaryEnvironment()]
          : [entry]
        : [],
      environment: entry,
      target: null,
      targets: [],
    };
  };
  return {
    ...(await original()),
    useSettingsScope: scope as never,
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      deleteScheduledTask: {
        ...actual.serverEnvironment.deleteScheduledTask,
        run: state.remove,
      },
      providersValueAtom: (() => state.providers) as never,
      scheduledTasksLive: (({ environmentId }: { environmentId: string }) =>
        taskList(environmentId)) as never,
      botCommand: {
        ...actual.serverEnvironment.botCommand,
        run: state.bot,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        run: state.upsert,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
    },
  };
});
vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    threadFamilies: { ...actual.threadFamilies, familyAtom: (() => threadFamilyRead) as never },
  };
});
// Mirrors the real query: a null request (disconnected environment) has no data.
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: unknown) => ({
    data:
      request === null || request === threadFamilyRead
        ? request
        : {
            tasks: state.tasksLoaded ? state.tasks : [],
            bots: state.bots,
            ...(state.botFeatures ? { botFeatures: state.botFeatures } : {}),
          },
    error: null,
    isPending: false,
    refresh: vi.fn(),
  })) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId) =>
    id === secondaryId ? secondaryEnvironment() : environment()) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [{ id: projectId, environmentId, title: "Project" }]) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
}));

function setupEffortTask() {
  setup();
  const selection = {
    ...task.modelSelection,
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  state.tasks = [{ ...task, threadId: null, modelSelection: selection }];
  state.settings = { ...DEFAULT_UNIFIED_SETTINGS, defaultModelSelection: selection };
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([
    {
      instanceId: selection.instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-03T00:00:00.000Z",
      models: [
        {
          slug: selection.model,
          name: "GPT-5.4",
          isCustom: false,
          capabilities: createModelCapabilities({
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning effort",
                type: "select",
                options: [
                  { id: "low", label: "Low", isDefault: true },
                  { id: "high", label: "High" },
                ],
                currentValue: "low",
              },
            ],
          }),
        },
        { slug: "plain", name: "Plain model", isCustom: false, capabilities: null },
        { slug: "gpt-5.5", name: "Bound model", isCustom: false, capabilities: null },
      ],
      skills: [],
      slashCommands: [],
    },
  ]);
  return selection;
}

async function fillTitleAndPrompt() {
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Effort task");
  await userEvent.fill(page.getByRole("textbox", { name: "Prompt", exact: true }), "Review issues");
}

describe("ScheduledTasksSettings", () => {
  it("creates a manual Bot with the selected reasoning and no implicit trigger", async () => {
    const selection = setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New Bot" }).click();
    await expect.element(page.getByRole("heading", { name: "New Bot" })).toBeVisible();
    await expect.element(page.getByText(/On demand only\./)).toBeVisible();
    await page.getByRole("button", { name: /Run settings/ }).click();
    for (const label of ["Disabled", "Approval required", "New thread each run"]) {
      await expect.element(page.getByText(label, { exact: true }).first()).toBeVisible();
    }
    expect(page.getByLabelText("Cloudflare execution").query()).toBeNull();
    expect(page.getByLabelText("Assigned skills").query()).toBeNull();
    expect(page.getByRole("textbox", { name: "Description" }).query()).toBeNull();
    expect(page.getByText(/Helps you find this Bot/).query()).toBeNull();
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Fixture");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Standing instructions" }),
      "Review fixtures",
    );
    await page.getByRole("button", { name: "Save Bot" }).click();
    await vi.waitFor(() =>
      expect(state.bot).toHaveBeenCalledWith(expect.anything(), {
        environmentId,
        input: {
          type: "save",
          create: true,
          bot: expect.objectContaining({
            instructions: "Review fixtures",
            description: "",
            name: "Fixture",
            modelSelection: selection,
            limitMinutes: null,
            scheduling: "disabled",
            runtimeMode: "approval-required",
          }),
        },
      }),
    );
    expect(state.upsert).not.toHaveBeenCalled();
  });

  it("opens an owned trigger from the directory without copying instructions or exposing model overrides", async () => {
    const selection = setupEffortTask();
    state.bots = [
      {
        id: "fixture",
        name: "Reviewer",
        description: "",
        instructions: "Check issues",
        projectId,
        modelSelection: selection,
        enabled: true,
        threadMode: "new_thread",
        scheduling: "disabled",
        runtimeMode: "approval-required",
        interactionMode: "default",
        limitMinutes: null,
      },
    ];
    state.tasks = [
      ...state.tasks,
      {
        ...task,
        id: ScheduledTaskId.make("trigger"),
        title: "Morning",
        botId: "fixture",
        threadId: null,
      },
    ];
    await using screen = await render(<ScheduledTasksSettings />);
    await expect.element(screen.getByText("Trigger · Morning")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Edit", exact: true }).first())
      .toBeVisible();
    await screen.getByRole("button", { name: "Add trigger" }).click();
    await expect.element(page.getByRole("heading", { name: "New trigger" })).toBeVisible();
    await expect.element(page.getByText("Next 3 runs")).toBeVisible();
    await page.getByRole("button", { name: "Optional assignment for this trigger" }).click();
    await expect
      .element(page.getByRole("textbox", { name: "Optional assignment for this trigger" }))
      .toHaveValue("");
    expect(page.getByRole("dialog").getByText("Model", { exact: true }).query()).toBeNull();
    await page.getByRole("button", { name: "Save trigger" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          botId: "fixture",
          title: "Every 30 minutes",
          prompt: "",
          modelSelection: selection,
        }),
      }),
    );
    expect(state.bot).not.toHaveBeenCalled();
  });

  it("creates a Bot with triggers, retries a failed trigger without duplicating the Bot, and saves advertised skills and cloud mode", async () => {
    setupEffortTask();
    state.botFeatures = { skills: true, cloud: true };
    state.upsert
      .mockReturnValueOnce(Effect.succeed({ id: ScheduledTaskId.make("t1") }))
      .mockReturnValueOnce(
        Effect.fail(new ScheduledTaskError({ message: "Webhook temporarily unavailable" })),
      )
      .mockReturnValueOnce(Effect.succeed({ id: ScheduledTaskId.make("t2") }));

    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New Bot" }).click();
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Joker");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Standing instructions" }),
      "Tell a fresh joke",
    );

    // Add an unnamed interval trigger via preset (tests fallback title + live next runs).
    await page.getByRole("button", { name: "Add trigger" }).click();
    await page.getByRole("button", { name: "1 hr" }).click();
    await expect.element(page.getByText("Next 3 runs")).toBeVisible();
    await page.getByRole("button", { name: "Add trigger" }).click();
    await expect.element(page.getByText("Every 1 hour", { exact: true })).toBeVisible();

    // Add a named webhook trigger with an optional assignment.
    await page.getByRole("button", { name: "Add trigger" }).click();
    await userEvent.fill(page.getByRole("textbox", { name: "Trigger name" }), "Disk alert");
    await page.getByRole("button", { name: "Webhook" }).click();
    await page.getByRole("button", { name: "Optional assignment for this trigger" }).click();
    await userEvent.fill(
      page.getByRole("textbox", { name: "Optional assignment for this trigger" }),
      "Joke about low disk space",
    );
    await page.getByRole("button", { name: "Add trigger" }).click();
    await expect.element(page.getByText("Disk alert", { exact: true })).toBeVisible();

    // Configure advertised Cloudflare mode and assigned skills under Run settings.
    await page.getByRole("button", { name: /Run settings/ }).click();
    await page.getByRole("combobox", { name: "Cloudflare execution" }).click();
    await page.getByRole("option", { name: "Cloud · Pinned host" }).click();
    await userEvent.fill(page.getByLabelText("Assigned skills"), "file-pr");
    await page.getByRole("button", { name: "Add", exact: true }).click();

    await page.getByRole("button", { name: "Save Bot" }).click();
    await expect.element(page.getByText(/Bot saved, but 1 trigger change failed/)).toBeVisible();
    expect(state.bot).toHaveBeenCalledTimes(1);
    expect(state.bot).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: {
        type: "save",
        create: true,
        bot: expect.objectContaining({
          name: "Joker",
          skills: ["file-pr"],
          cloudMode: "pinned",
        }),
      },
    });
    expect(state.upsert).toHaveBeenCalledTimes(2);
    const secondUpsert = state.upsert.mock.calls[1]?.[1] as { input?: { id?: string } } | undefined;
    const failedTriggerId = secondUpsert?.input?.id;
    expect(failedTriggerId).toBeTruthy();

    // Retry saves only the failed trigger using the same stable UUID without re-saving the Bot.
    await page.getByRole("button", { name: "Retry save" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledTimes(3));
    expect(state.bot).toHaveBeenCalledTimes(1);
    expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
      environmentId,
      input: expect.objectContaining({
        id: failedTriggerId,
        title: "Disk alert",
        prompt: "Joke about low disk space",
      }),
    });
  });

  it("edits a Bot with existing triggers, independently toggling one and removing another without re-upserting untouched triggers", async () => {
    const selection = setupEffortTask();
    state.bots = [
      {
        id: "bot-edit",
        name: "Ops Bot",
        description: "Watches services",
        instructions: "Check service status",
        projectId,
        modelSelection: selection,
        enabled: true,
        threadMode: "continue",
        scheduling: "self",
        runtimeMode: "approval-required",
        interactionMode: "default",
        limitMinutes: 15,
      },
    ];
    state.tasks = [
      ...state.tasks,
      {
        ...task,
        id: ScheduledTaskId.make("keep-clean"),
        title: "Untouched check",
        botId: "bot-edit",
        threadId: null,
      },
      {
        ...task,
        id: ScheduledTaskId.make("toggle-me"),
        title: "Hourly check",
        botId: "bot-edit",
        threadId: null,
      },
      {
        ...task,
        id: ScheduledTaskId.make("remove-me"),
        title: "Old check",
        botId: "bot-edit",
        threadId: null,
      },
    ];

    await using screen = await render(<ScheduledTasksSettings />);
    expect(screen.getByText("Watches services").query()).toBeNull();
    expect(screen.getByText("Check service status").query()).toBeNull();
    await screen.getByRole("button", { name: "Edit", exact: true }).first().click();
    await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
    expect(page.getByRole("textbox", { name: "Description" }).query()).toBeNull();
    expect(page.getByText("Watches services").query()).toBeNull();
    await expect.element(page.getByText("Untouched check", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Hourly check", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Old check", { exact: true })).toBeVisible();

    // Independently pause "Hourly check".
    await page.getByRole("switch", { name: "Enable Hourly check" }).click();

    // Open and remove "Old check" with two-step confirmation.
    await page.getByRole("button", { name: "Edit Old check" }).click();
    await page.getByRole("button", { name: "Remove trigger" }).click();
    await page.getByRole("button", { name: "Confirm removal" }).click();
    expect(page.getByText("Old check", { exact: true }).query()).toBeNull();

    await page.getByRole("button", { name: "Save Bot" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          id: ScheduledTaskId.make("toggle-me"),
          requireExisting: true,
          enabled: false,
        }),
      }),
    );
    expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      environmentId,
      input: { id: ScheduledTaskId.make("remove-me") },
    });
    expect(state.bot).not.toHaveBeenCalled();
  });

  it("hides legacy Bot description in the directory and editor while preserving it opaquely when saving Bot edits", async () => {
    const selection = setupEffortTask();
    state.bots = [
      {
        id: "bot-legacy-desc",
        name: "Ops Bot",
        description: "Legacy old-host metadata",
        instructions: "Check service status",
        projectId,
        modelSelection: selection,
        enabled: true,
        threadMode: "continue",
        scheduling: "self",
        runtimeMode: "approval-required",
        interactionMode: "default",
        limitMinutes: 15,
      },
    ];

    await using screen = await render(<ScheduledTasksSettings />);
    expect(screen.getByText("Legacy old-host metadata").query()).toBeNull();
    await screen.getByRole("button", { name: "Edit", exact: true }).first().click();
    await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
    expect(page.getByRole("textbox", { name: "Description" }).query()).toBeNull();
    expect(page.getByText("Legacy old-host metadata").query()).toBeNull();

    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Ops Bot v2");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Standing instructions" }),
      "Check status and alert",
    );
    await page.getByRole("button", { name: "Save Bot" }).click();
    await vi.waitFor(() =>
      expect(state.bot).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: {
          type: "save",
          create: false,
          bot: expect.objectContaining({
            id: "bot-legacy-desc",
            name: "Ops Bot v2",
            instructions: "Check status and alert",
            description: "Legacy old-host metadata",
          }),
        },
      }),
    );
  });

  it("keeps edits dirty when updating an existing Bot fails so retrying re-dispatches the Bot update", async () => {
    const selection = setupEffortTask();
    state.bots = [
      {
        id: "bot-retry",
        name: "Ops Bot",
        description: "",
        instructions: "Initial instructions",
        projectId,
        modelSelection: selection,
        enabled: true,
        threadMode: "continue",
        scheduling: "disabled",
        runtimeMode: "approval-required",
        interactionMode: "default",
        limitMinutes: null,
      },
    ];
    state.bot
      .mockReturnValueOnce(Effect.fail(new ScheduledTaskError({ message: "Temporary host error" })))
      .mockReturnValueOnce(Effect.succeed({ runs: [] }));

    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "Edit", exact: true }).first().click();
    await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
    await userEvent.fill(
      page.getByRole("textbox", { name: "Standing instructions" }),
      "Updated instructions",
    );

    await page.getByRole("button", { name: "Save Bot" }).click();
    await expect.element(page.getByText("Could not save Bot")).toBeVisible();
    await expect.element(page.getByText(/Temporary host error/).first()).toBeVisible();
    expect(state.bot).toHaveBeenCalledTimes(1);

    // Retry must still dispatch the Bot update rather than silently closing with botDirty=false.
    await page.getByRole("button", { name: "Save Bot" }).click();
    await vi.waitFor(() => expect(state.bot).toHaveBeenCalledTimes(2));
    expect(state.bot).toHaveBeenLastCalledWith(expect.anything(), {
      environmentId,
      input: {
        type: "save",
        create: false,
        bot: expect.objectContaining({
          id: "bot-retry",
          instructions: "Updated instructions",
          description: "",
        }),
      },
    });
  });

  it("shows human-readable durations for Bot triggers in directory and preserves 90-second intervals and remote HMAC on edit", async () => {
    const selection = setupEffortTask();
    state.bots = [
      {
        id: "bot-dur",
        name: "Health Bot",
        description: "",
        instructions: "Check health",
        projectId,
        modelSelection: selection,
        enabled: true,
        threadMode: "continue",
        scheduling: "disabled",
        runtimeMode: "approval-required",
        interactionMode: "default",
        limitMinutes: null,
      },
    ];
    const botSixHour: ScheduledTask = {
      ...task,
      id: ScheduledTaskId.make("bot-6h"),
      title: "Six-hour sweep",
      botId: "bot-dur",
      threadId: null,
      schedule: { type: "interval", everyMs: 6 * 60 * 60_000 },
    };
    const botNinetySec: ScheduledTask = {
      ...task,
      id: ScheduledTaskId.make("bot-90s"),
      title: "Fast probe",
      botId: "bot-dur",
      threadId: null,
      schedule: { type: "interval", everyMs: 90_000 },
    };
    const botWebhook: ScheduledTask = {
      ...task,
      id: ScheduledTaskId.make("bot-hook"),
      title: "Deploy hook",
      botId: "bot-dur",
      threadId: null,
      schedule: { type: "webhook", signature: null },
      webhook: { path: "/api/hooks/bot-hook/tok", url: null, hasSecret: false },
    };
    const standaloneSixHour: ScheduledTask = {
      ...task,
      id: ScheduledTaskId.make("standalone-6h"),
      title: "Standalone six-hour",
      schedule: { type: "interval", everyMs: 6 * 60 * 60_000 },
    };
    state.tasks = [standaloneSixHour, botSixHour, botNinetySec, botWebhook];

    await using screen = await render(<ScheduledTasksSettings />);
    // Bot directory uses human-readable hours/seconds while standalone keeps existing formatting.
    await expect.element(screen.getByText(/Every 6 hours/)).toBeVisible();
    await expect.element(screen.getByText(/Every 90 seconds/)).toBeVisible();
    await expect.element(screen.getByText(/Every 360 min/)).toBeVisible();

    // Open Edit Bot while Deploy hook has no HMAC, then simulate another device enabling HMAC.
    await screen.getByRole("button", { name: "Edit", exact: true }).first().click();
    await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();

    state.tasks = state.tasks.map((entry) =>
      entry.id === botWebhook.id
        ? {
            ...entry,
            schedule: {
              type: "webhook",
              signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
            },
            webhook: { path: "/api/hooks/bot-hook/tok", url: null, hasSecret: true },
          }
        : entry,
    );

    // Rename the 90-second trigger without touching its interval.
    await page.getByRole("button", { name: "Edit Fast probe" }).click();
    await expect
      .element(page.getByText(/Keeping existing interval \(Every 90 seconds\)/))
      .toBeVisible();
    await userEvent.fill(page.getByRole("textbox", { name: "Trigger name" }), "Fast probe v2");
    await page.getByRole("button", { name: "Done", exact: true }).click();

    // Rename the webhook trigger without touching signature controls.
    await page.getByRole("button", { name: "Edit Deploy hook" }).click();
    await userEvent.fill(page.getByRole("textbox", { name: "Trigger name" }), "Deploy hook v2");
    await page.getByRole("button", { name: "Done", exact: true }).click();

    await page.getByRole("button", { name: "Save Bot" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledTimes(2));

    expect(state.upsert).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: expect.objectContaining({
        id: botNinetySec.id,
        title: "Fast probe v2",
        schedule: { type: "interval", everyMs: 90_000 },
      }),
    });
    expect(state.upsert).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: expect.objectContaining({
        id: botWebhook.id,
        title: "Deploy hook v2",
        schedule: { type: "webhook" },
      }),
    });
    const webhookCall = state.upsert.mock.calls.find(
      (call) => (call[1] as { input?: { id?: string } })?.input?.id === botWebhook.id,
    );
    const webhookSchedule = (
      webhookCall?.[1] as { input?: { schedule?: Record<string, unknown> } } | undefined
    )?.input?.schedule;
    expect(webhookSchedule).toEqual({ type: "webhook" });
    expect(webhookSchedule).not.toHaveProperty("signature");
    expect(webhookSchedule).not.toHaveProperty("maxDeliveryAgeMinutes");
    expect(webhookSchedule).not.toHaveProperty("dedupe");
    expect(webhookSchedule).not.toHaveProperty("filters");
  });

  it("persists generated title on partial save so removing a failed unnamed trigger never reuses (2)", async () => {
    setupEffortTask();
    state.tasks = [];
    state.bots = [];
    state.upsert
      .mockReturnValueOnce(Effect.fail(new ScheduledTaskError({ message: "first failed" })))
      .mockReturnValueOnce(Effect.undefined)
      .mockReturnValueOnce(Effect.undefined);

    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New Bot" }).click();
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Retry Bot");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Standing instructions" }),
      "Check status.",
    );

    // Add two identical unnamed 30-minute triggers.
    await page.getByRole("button", { name: "Add trigger" }).click();
    await page.getByRole("button", { name: "Add trigger" }).click();
    await page.getByRole("button", { name: "Add trigger" }).click();
    await page.getByRole("button", { name: "Add trigger" }).click();

    await page.getByRole("button", { name: "Save Bot" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledTimes(2));
    expect(state.upsert).toHaveBeenNthCalledWith(1, expect.anything(), {
      environmentId,
      input: expect.objectContaining({ title: "Every 30 minutes" }),
    });
    expect(state.upsert).toHaveBeenNthCalledWith(2, expect.anything(), {
      environmentId,
      input: expect.objectContaining({ title: "Every 30 minutes (2)" }),
    });

    // Remove the failed first trigger, then add another unnamed 30-minute trigger -> must not reuse (2).
    await page.getByRole("button", { name: "Edit Every 30 minutes", exact: true }).click();
    await page.getByRole("button", { name: "Remove trigger" }).click();
    await page.getByRole("button", { name: "Confirm removal" }).click();

    await page.getByRole("button", { name: "Add trigger" }).click();
    await page.getByRole("button", { name: "Add trigger" }).click();

    // The already-saved trigger keeps "(2)" and the newly added unnamed trigger gets "Every 30 minutes".
    await expect.element(page.getByText("Every 30 minutes (2)", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Every 30 minutes", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Save Bot" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledTimes(3));
    expect(state.upsert).toHaveBeenNthCalledWith(3, expect.anything(), {
      environmentId,
      input: expect.objectContaining({ title: "Every 30 minutes" }),
    });
  });

  it("only deletes a scheduled task after confirmation, including after cancelling", async () => {
    setup();
    await using screen = await render(
      <>
        <ScheduledTasksSettings />
        <ConfirmDialogHost />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await expect.element(page.getByRole("alertdialog")).toBeVisible();
    expect(state.remove).not.toHaveBeenCalled();
    await userEvent.click(page.getByRole("button", { name: "Cancel", exact: true }));
    expect(state.remove).not.toHaveBeenCalled();
    await expect
      .element(screen.getByRole("button", { name: "Actions for Review issues" }))
      .toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Actions for Review issues" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete", exact: true }));
    await userEvent.click(page.getByRole("button", { name: "Confirm", exact: true }));
    await vi.waitFor(() =>
      expect(state.remove).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
        environmentId,
        input: { id: task.id },
      }),
    );
  });

  it.each([false])(
    "keeps model options when the same model is reselected (existing task: %s)",
    async (editing) => {
      const selection = setupEffortTask();
      await using screen = await render(
        <ScheduledTasksSettings {...(editing ? { taskId: task.id } : {})} />,
      );
      if (!editing) {
        await screen.getByRole("button", { name: "New task" }).click();
        await page.getByRole("combobox", { name: "Workspace" }).click();
        await page.getByRole("option", { name: "Use the project checkout" }).click();
      }
      await fillTitleAndPrompt();
      await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
      await page.getByRole("option", { name: /GPT-5.4/ }).click();
      await expect.element(page.getByRole("button", { name: "High", exact: true })).toBeVisible();
      await page.getByRole("button", { name: editing ? "Save task" : "Create task" }).click();
      await vi.waitFor(() =>
        expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
          environmentId,
          input: expect.objectContaining({ modelSelection: selection }),
        }),
      );
    },
  );

  it("saves a changed effort and drops options when switching models", async () => {
    const selection = setupEffortTask();
    await using screen = await render(<ScheduledTasksSettings taskId={task.id} />);
    await fillTitleAndPrompt();
    await page.getByRole("button", { name: "High", exact: true }).click();
    await page.getByRole("menuitemradio", { name: /^Low/ }).click();
    await expect.element(page.getByRole("button", { name: "Low", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: {
            ...selection,
            options: expect.arrayContaining([{ id: "reasoningEffort", value: "low" }]),
          },
        }),
      }),
    );

    await screen.rerender(<ScheduledTasksSettings />);
    await screen.rerender(<ScheduledTasksSettings taskId={task.id} />);
    await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
    await page.getByRole("option", { name: /Plain model/ }).click();
    expect(page.getByRole("button", { name: "High", exact: true }).query()).toBeNull();
    await page.getByRole("button", { name: "Save task" }).click();
    await vi.waitFor(() =>
      expect(state.upsert).toHaveBeenLastCalledWith(expect.anything(), {
        environmentId,
        input: expect.objectContaining({
          modelSelection: { instanceId: selection.instanceId, model: "plain" },
        }),
      }),
    );
  });
  it("creates on a permitted secondary and reacts to permission changes", async () => {
    setup();
    state.secondary = true;
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    registry.set(permissions.get(environmentId)!, false);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <ScheduledTasksSettings />
      </RegistryContext.Provider>,
    );
    const create = screen.getByRole("button", { name: "New task" });
    await expect.element(create).toBeEnabled();
    await act(() => registry.set(permissions.get(secondaryId)!, false));
    await expect.element(create).toBeDisabled();
    await act(() => registry.set(permissions.get(secondaryId)!, true));
    await expect.element(create).toBeEnabled();
    await create.click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
  });
});
