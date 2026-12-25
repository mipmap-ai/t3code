import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  defaultStringifySearch,
  Outlet,
  RouterProvider,
  useSearch,
} from "@tanstack/react-router";
import { buildBotFleet, type BotFleetQuery } from "@t3tools/client-runtime/bot-fleet";
import type { BotRunShell } from "@t3tools/client-runtime/bot-run-live";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import {
  BOT_MUTATION_VERSION,
  BotFleetResult,
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  RunId,
  type ServerProvider,
  type UnifiedSettings,
  ScheduledTaskError,
  ScheduledTaskId,
  ThreadId,
  type BotMutationInput,
  type BotMutationResult,
  type ScheduledTask,
  type ScheduledTaskListResult,
  type UltraBot,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { createModelCapabilities } from "@t3tools/shared/model";
import { act, render } from "../../../test/render";
import { BotsSettings } from "./BotsSettings";
import { validateBotsSettingsSearch } from "./botsSettings.logic";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";
import { retainSettingsScope, validateSettingsRouteSearch } from "./settingsScopeNavigation";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { ToastProvider } from "../ui/toast";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");
const secondaryProjectId = ProjectId.make("secondary-project");
const task: ScheduledTask = {
  id: ScheduledTaskId.make("nightly"),
  title: "Review issues",
  prompt: "Review open issues",
  enabled: true,
  schedule: { type: "interval", everyMs: 60_000 },
  projectId,
  threadId: ThreadId.make("older-thread"),
  sendMode: "queue",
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
  secondaryConnected: true,
  pendingPhase: null as "connecting" | "connected" | null,
  tasksLoaded: true,
  taskError: null as string | null,
  taskErrorByEnv: null as Map<string, string> | null,
  refreshTasks: vi.fn(),
  remove: vi.fn(),
  tasks: [] as ScheduledTask[],
  bots: [] as UltraBot[],
  tasksByEnv: null as Map<string, ScheduledTask[]> | null,
  botsByEnv: null as Map<string, UltraBot[]> | null,
  selectedEnvironmentId: null as EnvironmentId | null,
  botFeatures: undefined as
    | {
        readonly skills: boolean;
        readonly cloud: boolean;
        readonly configPatchVersion?: number;
        readonly mutationVersion?: number;
        readonly fleetVersion?: number;
      }
    | undefined,
  botIdentities: undefined as ScheduledTaskListResult["botIdentities"],
  canPatch: false,
  patch: vi.fn(),
  secondary: false,
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  settings: null as unknown as UnifiedSettings,
  bot: vi.fn(),
  upsert: vi.fn(),
  mutate: vi.fn(),
  refreshFleet: vi.fn(),
  // A host's Fleet read; null serves no reads, like a host that predates them.
  fleetBots: null as null | ReadonlyArray<Record<string, unknown>>,
}));
// Live thread shells of a Bot's run threads, keyed like `botRunShellOf`.
const runShellsAtom = Atom.make<ReadonlyMap<string, BotRunShell | null>>(new Map()).pipe(
  Atom.keepAlive,
);
const secondaryId = EnvironmentId.make("secondary");
const permissions = new Map<string, Atom.Writable<boolean>>();
const deniedScopes = new Map<string, Atom.Writable<boolean>>();
type TaskList = { readonly tasks: ReadonlyArray<ScheduledTask>; readonly timeZone: string };
// The list each machine streams when several are in scope; unset machines are still loading.
const taskLists = new Map<string, Atom.Writable<AsyncResult.AsyncResult<TaskList>>>();
const taskListEnvIds = new WeakMap<object, string>();
function taskList(id: string) {
  const existing = taskLists.get(id);
  if (existing) return existing;
  const created = Atom.make<AsyncResult.AsyncResult<TaskList>>(AsyncResult.initial());
  taskListEnvIds.set(created, id);
  taskLists.set(id, created);
  return created;
}

function setup() {
  state.connected = true;
  state.secondaryConnected = true;
  state.pendingPhase = null;
  state.tasksLoaded = true;
  state.taskError = null;
  state.taskErrorByEnv = null;
  state.refreshTasks.mockReset();
  state.remove.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  state.tasks = [task];
  state.bots = [];
  state.tasksByEnv = null;
  state.botsByEnv = null;
  state.selectedEnvironmentId = null;
  state.botFeatures = undefined;
  state.botIdentities = undefined;
  state.canPatch = false;
  state.patch.mockReset();
  state.secondary = false;
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([]);
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.bot.mockReset().mockReturnValue(Effect.succeed({ runs: [] }));
  state.upsert.mockReset().mockReturnValue(Effect.succeed({ id: task.id }));
  state.mutate.mockReset();
  state.refreshFleet.mockReset();
  state.fleetBots = null;
  permissions.clear();
  deniedScopes.clear();
  taskLists.clear();
  permissions.set(environmentId, Atom.make(true).pipe(Atom.keepAlive));
  permissions.set(secondaryId, Atom.make(true).pipe(Atom.keepAlive));
  permissions.set("", Atom.make(false).pipe(Atom.keepAlive));
  deniedScopes.set(environmentId, Atom.make(false).pipe(Atom.keepAlive));
  deniedScopes.set(secondaryId, Atom.make(false).pipe(Atom.keepAlive));
  deniedScopes.set("", Atom.make(false).pipe(Atom.keepAlive));
}

function secondaryEnvironment() {
  const connected = state.connected && state.secondaryConnected;
  return {
    ...environment(),
    environmentId: secondaryId,
    label: "Secondary",
    connection: { phase: state.pendingPhase ?? (connected ? "connected" : "disconnected") },
    serverConfig: connected
      ? { environment: { platform: "linux", capabilities: { oneTimeSchedules: true } } }
      : null,
  };
}

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScopeDenied: ((id: string | null) =>
    useAtomValue(deniedScopes.get(id ?? "")!)) as never,
}));

// The catalog each host streams to the Fleet, from the same state the query mock serves.
function fleetCatalog(
  id: string,
  connected: boolean,
): AsyncResult.AsyncResult<ScheduledTaskListResult, unknown> {
  if (!connected) return AsyncResult.initial();
  const error = state.taskErrorByEnv?.get(id) ?? state.taskError;
  if (error) return AsyncResult.failure(Cause.fail(error));
  if (!state.tasksLoaded) return AsyncResult.initial();
  return AsyncResult.success({
    tasks: state.tasksByEnv ? (state.tasksByEnv.get(id) ?? []) : state.tasks,
    bots: state.botsByEnv ? (state.botsByEnv.get(id) ?? []) : state.bots,
    ...(state.botFeatures ? { botFeatures: state.botFeatures } : {}),
    ...(state.botIdentities ? { botIdentities: state.botIdentities } : {}),
  } as ScheduledTaskListResult);
}

const decodeFleetRead = Schema.decodeUnknownSync(BotFleetResult);
function fleetRead(query: BotFleetQuery, bots: ReadonlyArray<Record<string, unknown>>) {
  const at = "2026-01-02T00:00:00.000Z";
  return decodeFleetRead({
    version: 1,
    generatedAt: at,
    window: query.window,
    timeZone: query.timeZone ?? "UTC",
    windowStart: "2026-01-01T00:00:00.000Z",
    windowEnd: at,
    bucketStarts: [],
    coverage: { complete: true, since: at, pendingRecords: 0, truncatedBots: 0, gaps: [] },
    bots: bots.map((bot) => ({
      revision: 1,
      enabled: true,
      active: 0,
      queued: 0,
      totals: {
        completed: 0,
        failed: 0,
        timedOut: 0,
        interrupted: 0,
        cancelled: 0,
        neverStarted: 0,
        refused: 0,
        dispatchFailed: 0,
      },
      buckets: [],
      latest: null,
      lastCompleted: null,
      lastProblem: null,
      lastDispatchProblem: null,
      fieldLinks: [],
      ...bot,
    })),
  });
}

vi.mock(import("../../state/botFleet"), async (original) => ({
  ...(await original()),
  useBotRunShells: () => useAtomValue(runShellsAtom),
  refreshBotFleet: state.refreshFleet,
  useBotFleet: (query: BotFleetQuery) =>
    buildBotFleet(
      query.environments.map((host) => ({
        environmentId: host.environmentId,
        connected: host.connected,
        projectIds: host.projectIds,
        catalog: fleetCatalog(host.environmentId, host.connected),
        fleet: state.fleetBots ? AsyncResult.success(fleetRead(query, state.fleetBots)) : null,
        canPatch: state.canPatch,
      })),
      query,
    ),
}));

function environment() {
  return {
    environmentId,
    label: "Laptop",
    entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: state.pendingPhase ?? (state.connected ? "connected" : "disconnected") },
    serverConfig: state.connected
      ? { environment: { platform: "linux", capabilities: { oneTimeSchedules: true } } }
      : null,
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const scope = () => {
    const entry = environment();
    const all = state.secondary ? [entry, secondaryEnvironment()] : [entry];
    const environments = state.selectedEnvironmentId
      ? all.filter((item) => item.environmentId === state.selectedEnvironmentId)
      : all;
    const connectedEnvironments = environments.filter(
      (item) => item.connection.phase === "connected" && item.serverConfig !== null,
    );
    return {
      scope: {
        kind: state.selectedEnvironmentId ? "environment" : "all",
        label: state.selectedEnvironmentId ? (environments[0]?.label ?? "Host") : "All",
        members: [],
        environmentIds: environments.map((item) => item.environmentId),
      },
      environments,
      connectedEnvironments,
      environment: environments.length === 1 ? environments[0]! : entry,
      groups: [],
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
    providersIgnoringCheckedAtAtom: (() => state.providers) as never,
    serverEnvironment: {
      ...actual.serverEnvironment,
      deleteScheduledTask: {
        ...actual.serverEnvironment.deleteScheduledTask,
        run: state.remove,
      },
      scheduledTasksLive: (({ environmentId }: { environmentId: string }) =>
        taskList(environmentId)) as never,
      botCommand: {
        ...actual.serverEnvironment.botCommand,
        run: state.bot,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
      patchBotConfig: {
        ...actual.serverEnvironment.patchBotConfig,
        run: state.patch,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
      upsertScheduledTask: {
        ...actual.serverEnvironment.upsertScheduledTask,
        run: state.upsert,
        permissionAtom: (id: string | null) => permissions.get(id ?? "")!,
      },
      mutateBot: {
        ...actual.serverEnvironment.mutateBot,
        run: state.mutate,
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
vi.mock(import("../../state/query"), async (original) => {
  const mockQuery = (request: unknown) => {
    const envId =
      request !== null && typeof request === "object" ? taskListEnvIds.get(request) : undefined;
    const envError = envId ? (state.taskErrorByEnv?.get(envId) ?? state.taskError) : null;
    if (envId && (!state.tasksLoaded || envError)) {
      return {
        data: null,
        error: envError,
        isPending: !envError,
        refresh: state.refreshTasks,
      };
    }
    return {
      data:
        request === null || request === threadFamilyRead
          ? request
          : {
              tasks: state.tasksLoaded
                ? envId && state.tasksByEnv
                  ? (state.tasksByEnv.get(envId) ?? [])
                  : state.tasks
                : [],
              bots: envId && state.botsByEnv ? (state.botsByEnv.get(envId) ?? []) : state.bots,
              ...(state.botFeatures ? { botFeatures: state.botFeatures } : {}),
            },
      error: null,
      isPending: false,
      refresh: vi.fn(),
    };
  };
  return {
    ...(await original()),
    useEnvironmentQuery: mockQuery as never,
    useEnvironmentQueryList: ((_listAtom: unknown, atoms: readonly unknown[]) =>
      atoms.map((atom) => mockQuery(atom))) as never,
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => {
    const all = state.secondary ? [environment(), secondaryEnvironment()] : [environment()];
    return { isReady: true, environments: all };
  }) as never,
  useEnvironment: ((id: EnvironmentId | null) =>
    id === environmentId
      ? environment()
      : id === secondaryId && state.secondary
        ? secondaryEnvironment()
        : null) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [
    { id: projectId, environmentId, title: "Project" },
    { id: secondaryProjectId, environmentId: secondaryId, title: "Secondary Project" },
  ]) as never,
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

// Mounts the real settings route stack so search validation, scope retention and history apply.
async function renderRoutedBots(initialEntry: string) {
  const liveTick = Atom.make(0).pipe(Atom.keepAlive);
  const rootRoute = createRootRoute({ component: Outlet });
  const originRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "threads/$threadId",
    component: () => <div>Origin thread</div>,
  });
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
    component: Outlet,
  });
  const botsRoute = createRoute({
    getParentRoute: () => settingsRoute,
    path: "bots",
    validateSearch: validateBotsSettingsSearch,
    component: function RoutedBotsSettings() {
      useAtomValue(liveTick);
      const search = useSearch({ strict: false });
      return (
        <BotsSettings
          environmentId={search.environmentId}
          taskId={search.taskId}
          botId={search.botId}
          view={
            search.view === "manage" || search.view === "bot" || search.view === "configure"
              ? search.view
              : undefined
          }
          logicalBotId={search.logicalBotId}
        />
      );
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([originRoute, settingsRoute.addChildren([botsRoute])]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
  await router.load();
  const registry = AtomRegistry.make();
  const screen = await render(
    <RegistryContext.Provider value={registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  return {
    screen,
    router,
    registry,
    // Rerenders the routed page after a test changes the mocked host data.
    pushLiveUpdate: () => act(() => registry.set(liveTick, registry.get(liveTick) + 1)),
    async [Symbol.asyncDispose]() {
      try {
        await screen[Symbol.asyncDispose]();
      } finally {
        registry.dispose();
      }
    },
  };
}

// What a current host answers to one revision-checked Bot step.
function mutationAnswer(
  input: BotMutationInput,
  answer:
    | { readonly status: "applied"; readonly triggerRevision?: number }
    | { readonly status: "conflict" },
): BotMutationResult {
  const { step } = input;
  const base = {
    version: BOT_MUTATION_VERSION,
    operationId: input.operationId,
    step: step.type,
    botId: step.type === "createBot" ? step.bot.id : step.botId,
    ...(step.type === "upsertTrigger" || step.type === "deleteTrigger"
      ? { triggerId: step.triggerId }
      : {}),
  };
  return answer.status === "applied"
    ? {
        status: "applied",
        ...base,
        botRevision: 7,
        ...(answer.triggerRevision === undefined
          ? {}
          : { triggerRevision: answer.triggerRevision }),
        appliedAt: "2026-12-20T12:00:00.000Z",
        replayed: false,
      }
    : { status: "conflict", ...base, target: "trigger", expectedRevision: 3, currentRevision: 4 };
}

const mutationInputs = () =>
  state.mutate.mock.calls.map((call) => (call[1] as { input: BotMutationInput }).input);

async function fillTitleAndPrompt() {
  await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Effort task");
  await userEvent.fill(page.getByRole("textbox", { name: "Prompt", exact: true }), "Review issues");
}

describe("BotsSettings", () => {
  it("shows the host while Bots load and offers a retry after a failed request", async () => {
    setup();
    state.tasksLoaded = false;
    await using screen = await render(<BotsSettings />, { router: "/settings/bots" });
    await expect.element(screen.getByText("Checking Laptop…")).toBeVisible();
    await expect.element(screen.getByText("Loading run activity…")).toBeVisible();
    state.taskError = "Laptop did not respond";
    await screen.rerender(<BotsSettings />);
    await expect.element(screen.getByText("Could not load Bots")).toBeVisible();
    await expect.element(screen.getByText("Laptop did not respond")).toBeVisible();
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(state.refreshTasks).toHaveBeenCalledOnce();
    state.taskError = null;
    state.tasksLoaded = true;
    await screen.rerender(<BotsSettings />);
    await expect.element(screen.getByRole("button", { name: "New Bot" })).toBeVisible();
  });

  it("keeps an open Bot draft when a late link resolves to a standalone task", async () => {
    setupEffortTask();
    state.tasks = [];
    await using screen = await render(
      <BotsSettings environmentId={environmentId} taskId={task.id} />,
      { router: "/settings/bots" },
    );
    await screen.getByRole("button", { name: "New Bot" }).click();
    const field = page.getByRole("textbox", { name: "Name" });
    await userEvent.fill(field, "Light keeper");
    state.tasks = [task];
    await screen.rerender(<BotsSettings environmentId={environmentId} taskId={task.id} />);
    await expect.element(field).toHaveValue("Light keeper");
    expect(screen.router?.state.location.pathname).toBe("/settings/bots");
  });

  it("keeps an open task draft when a late link resolves to a Bot trigger", async () => {
    setupEffortTask();
    state.tasks = [];
    await using screen = await render(
      <ScheduledTasksSettings environmentId={environmentId} taskId={task.id} />,
      { router: "/settings/scheduled-tasks" },
    );
    await screen.getByRole("button", { name: "New task" }).click();
    const field = page.getByRole("textbox", { name: "Name" });
    await userEvent.fill(field, "Check build");
    state.tasks = [{ ...task, botId: "fixture" }];
    await screen.rerender(
      <ScheduledTasksSettings environmentId={environmentId} taskId={task.id} />,
    );
    await expect.element(field).toHaveValue("Check build");
    expect(screen.router?.state.location.pathname).toBe("/settings/scheduled-tasks");
  });

  it("renders dedicated Bots page without standalone tasks and creates a manual Bot with the selected reasoning and no description", async () => {
    const selection = setupEffortTask();
    await using screen = await render(<BotsSettings />, { router: "/settings/bots" });
    await expect.element(screen.getByRole("heading", { name: "Bots", exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "New task" }).query()).toBeNull();
    expect(screen.getByText("Review issues").query()).toBeNull();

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
            limitMinutes: 15,
            scheduling: "disabled",
            runtimeMode: "approval-required",
          }),
        },
      }),
    );
    expect(state.upsert).not.toHaveBeenCalled();
  });

  it("supports per-host filtering, History, and owned triggers on the dedicated Bots page", async () => {
    const selection = setupEffortTask();
    state.secondary = true;
    state.botsByEnv = new Map([
      [
        environmentId,
        [
          {
            id: "bot-laptop",
            name: "Laptop Reviewer",
            description: "",
            instructions: "Check laptop repos",
            projectId,
            modelSelection: selection,
            enabled: true,
            threadMode: "new_thread",
            scheduling: "disabled",
            runtimeMode: "approval-required",
            interactionMode: "default",
            limitMinutes: null,
          },
        ],
      ],
      [
        secondaryId,
        [
          {
            id: "bot-secondary",
            name: "Server Watcher",
            description: "",
            instructions: "Check server health",
            projectId: secondaryProjectId,
            modelSelection: selection,
            enabled: true,
            threadMode: "new_thread",
            scheduling: "disabled",
            runtimeMode: "approval-required",
            interactionMode: "default",
            limitMinutes: null,
          },
        ],
      ],
    ]);
    state.tasksByEnv = new Map([
      [
        environmentId,
        [
          task,
          {
            ...task,
            id: ScheduledTaskId.make("trigger"),
            title: "Morning",
            botId: "bot-laptop",
            threadId: null,
          },
        ],
      ],
      [secondaryId, []],
    ]);

    await using routed = await renderRoutedBots("/settings/bots?view=manage");
    const { screen, router, pushLiveUpdate } = routed;
    await expect.element(screen.getByText("Laptop Reviewer")).toBeVisible();
    await expect.element(screen.getByText("Server Watcher")).toBeVisible();
    expect(state.bot).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: /^Laptop Reviewer/ }).click();
    await vi.waitFor(() =>
      expect(router.state.location.search).toEqual({ view: "bot", logicalBotId: "bot-laptop" }),
    );
    await expect
      .element(screen.getByRole("heading", { name: "Laptop Reviewer", exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: "Trigger · Morning", exact: true }))
      .toBeVisible();
    expect(screen.getByText("Server Watcher").query()).toBeNull();

    await screen.getByRole("button", { name: "History", exact: true }).click();
    await vi.waitFor(() =>
      expect(state.bot).toHaveBeenCalledWith(expect.anything(), {
        environmentId,
        input: { type: "history", id: "bot-laptop", offset: 0 },
      }),
    );
    await expect.element(screen.getByText("No runs yet.")).toBeVisible();

    state.selectedEnvironmentId = secondaryId;
    await screen.getByRole("button", { name: "Manage Bots" }).click();
    await pushLiveUpdate();
    await expect.element(screen.getByText("Server Watcher")).toBeVisible();
    expect(screen.getByText("Laptop Reviewer").query()).toBeNull();
    expect(
      screen.getByRole("heading", { name: "Trigger · Morning", exact: true }).query(),
    ).toBeNull();
  });

  it("opens an owned trigger deep link on /settings/bots and redirects standalone task links safely", async () => {
    const selection = setupEffortTask();
    const triggerId = ScheduledTaskId.make("deep-trigger");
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
        id: triggerId,
        title: "Deep trigger",
        botId: "fixture",
        threadId: null,
      },
    ];

    await using screen = await render(
      <BotsSettings environmentId={environmentId} taskId={triggerId} />,
      { router: "/settings/bots" },
    );
    await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/settings/bots"));

    await screen.rerender(<BotsSettings environmentId={environmentId} taskId={task.id} />);
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/settings/scheduled-tasks"),
    );
  });

  it("opens an owned trigger from the Bot overview without copying instructions or exposing model overrides", async () => {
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
    await using screen = await render(<BotsSettings view="bot" logicalBotId="fixture" />, {
      router: "/settings/bots",
    });
    await expect
      .element(screen.getByRole("heading", { name: "Trigger · Morning", exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Configure", exact: true }))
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

    await using screen = await render(<BotsSettings />, { router: "/settings/bots" });
    await screen.getByRole("button", { name: "New Bot" }).click();
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Joker");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Standing instructions" }),
      "Tell a fresh joke",
    );

    await page.getByRole("button", { name: "Add trigger" }).click();
    await page.getByRole("button", { name: "1 hr" }).click();
    await expect.element(page.getByText("Next 3 runs")).toBeVisible();
    await page.getByRole("button", { name: "Add trigger" }).click();
    await expect.element(page.getByText("Every 1 hour", { exact: true })).toBeVisible();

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

    await page.getByRole("button", { name: /Run settings/ }).click();
    const cloudSelect = page.getByRole("combobox", { name: "Cloudflare execution" });
    cloudSelect.element().scrollIntoView({ block: "center" });
    await cloudSelect.click();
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

    await using screen = await render(<BotsSettings view="bot" logicalBotId="bot-edit" />, {
      router: "/settings/bots",
    });
    expect(screen.getByText("Watches services").query()).toBeNull();
    expect(screen.getByText("Check service status").query()).toBeNull();
    await screen.getByRole("button", { name: "Configure", exact: true }).click();
    await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
    expect(page.getByRole("textbox", { name: "Description" }).query()).toBeNull();
    expect(page.getByText("Watches services").query()).toBeNull();
    await expect.element(page.getByText("Untouched check", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Hourly check", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Old check", { exact: true })).toBeVisible();

    await page.getByRole("switch", { name: "Enable Hourly check" }).click();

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

  describe("revision-checked trigger edits", () => {
    function setupCurrentHost() {
      const selection = setupEffortTask();
      state.botFeatures = { skills: false, cloud: false, mutationVersion: BOT_MUTATION_VERSION };
      state.botIdentities = [{ botId: "bot-edit", logicalBotId: "bot-edit", revision: 7 }];
      state.bots = [
        {
          id: "bot-edit",
          name: "Ops Bot",
          description: "",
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
      const trigger = (id: string, title: string, revision: number): ScheduledTask => ({
        ...task,
        id: ScheduledTaskId.make(id),
        title,
        botId: "bot-edit",
        threadId: null,
        revision,
      });
      state.tasks = [
        ...state.tasks,
        trigger("keep-clean", "Untouched check", 9),
        trigger("toggle-me", "Hourly check", 3),
        trigger("remove-me", "Old check", 5),
      ];
    }
    // Another device saves the trigger after the editor opened.
    const moveOnElsewhere = (id: string) => {
      state.tasks = state.tasks.map((entry) =>
        entry.id === id ? { ...entry, revision: (entry.revision ?? 0) + 1 } : entry,
      );
    };

    it("pins full-editor trigger saves and removals to the revisions it opened, and never resends an applied step", async () => {
      setupCurrentHost();
      state.mutate.mockImplementation((_context: unknown, { input }: { input: BotMutationInput }) =>
        Effect.succeed(
          mutationAnswer(
            input,
            input.step.type === "deleteTrigger" ? { status: "applied" } : { status: "conflict" },
          ),
        ),
      );

      await using _screen = await render(<BotsSettings view="bot" logicalBotId="bot-edit" />, {
        router: "/settings/bots",
      });
      await page.getByRole("button", { name: "Configure", exact: true }).click();
      await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
      moveOnElsewhere("toggle-me");

      await page.getByRole("switch", { name: "Enable Hourly check" }).click();
      await page.getByRole("button", { name: "Edit Old check" }).click();
      await page.getByRole("button", { name: "Remove trigger" }).click();
      await page.getByRole("button", { name: "Confirm removal" }).click();
      await page.getByRole("button", { name: "Save Bot" }).click();

      await vi.waitFor(() => expect(state.mutate).toHaveBeenCalledTimes(2));
      const [save, removal] = mutationInputs();
      expect(save?.step).toEqual({
        type: "upsertTrigger",
        botId: "bot-edit",
        triggerId: ScheduledTaskId.make("toggle-me"),
        expectedBotRevision: 7,
        expectedTriggerRevision: 3,
        trigger: expect.objectContaining({ title: "Hourly check", enabled: false }),
      });
      expect(removal?.step).toEqual({
        type: "deleteTrigger",
        botId: "bot-edit",
        triggerId: ScheduledTaskId.make("remove-me"),
        expectedBotRevision: 7,
        expectedTriggerRevision: 5,
      });
      expect(state.upsert).not.toHaveBeenCalled();
      expect(state.remove).not.toHaveBeenCalled();
      expect(state.bot).not.toHaveBeenCalled();
      await expect
        .element(page.getByText(/Hourly check: It changed on Laptop since you opened it/))
        .toBeVisible();

      // The retry sends the conflicted change as a new step; the applied removal is not resent.
      await page.getByRole("button", { name: "Retry save" }).click();
      await vi.waitFor(() => expect(state.mutate).toHaveBeenCalledTimes(3));
      const retried = mutationInputs()[2];
      expect(retried?.step).toEqual(save?.step);
      expect(retried?.operationId).not.toBe(save?.operationId);
      await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
    });

    it("resends an unanswered full-editor trigger change with its original operation", async () => {
      setupCurrentHost();
      state.mutate
        .mockReturnValueOnce(Effect.fail(new ScheduledTaskError({ message: "Connection lost" })))
        .mockImplementation((_context: unknown, { input }: { input: BotMutationInput }) =>
          Effect.succeed(mutationAnswer(input, { status: "applied", triggerRevision: 4 })),
        );

      await using _screen = await render(<BotsSettings view="bot" logicalBotId="bot-edit" />, {
        router: "/settings/bots",
      });
      await page.getByRole("button", { name: "Configure", exact: true }).click();
      await page.getByRole("switch", { name: "Enable Hourly check" }).click();
      await page.getByRole("button", { name: "Save Bot" }).click();
      await expect.element(page.getByText(/Hourly check: Not confirmed yet/)).toBeVisible();

      await page.getByRole("button", { name: "Retry save" }).click();
      await vi.waitFor(() => expect(state.mutate).toHaveBeenCalledTimes(2));
      const [first, second] = mutationInputs();
      expect(second).toEqual(first);
      await vi.waitFor(() =>
        expect(page.getByRole("heading", { name: "Edit Bot" }).query()).toBeNull(),
      );
      expect(state.upsert).not.toHaveBeenCalled();
    });

    it("saves triggers before raising the Bot to full access, and leaves it unraised when one fails", async () => {
      setupCurrentHost();
      state.mutate
        .mockImplementationOnce((_context: unknown, { input }: { input: BotMutationInput }) =>
          Effect.succeed(mutationAnswer(input, { status: "conflict" })),
        )
        .mockImplementation((_context: unknown, { input }: { input: BotMutationInput }) =>
          Effect.succeed(mutationAnswer(input, { status: "applied", triggerRevision: 4 })),
        );

      await using _screen = await render(<BotsSettings view="bot" logicalBotId="bot-edit" />, {
        router: "/settings/bots",
      });
      await page.getByRole("button", { name: "Configure", exact: true }).click();
      await page.getByRole("switch", { name: "Enable Hourly check" }).click();
      await page.getByRole("button", { name: /^Run settings/ }).click();
      await page.getByRole("combobox", { name: "Approval mode" }).click();
      await page.getByRole("option", { name: "Full access" }).click();
      await page.getByRole("button", { name: "Save Bot" }).click();
      await expect.element(page.getByText(/Hourly check: It changed on Laptop/)).toBeVisible();
      const botSaves = () =>
        state.bot.mock.calls.flatMap(([, { input }], index) =>
          input.type === "save"
            ? [{ mode: input.bot.runtimeMode, order: state.bot.mock.invocationCallOrder[index]! }]
            : [],
        );
      expect(botSaves()).toEqual([]);

      await page.getByRole("button", { name: "Retry save" }).click();
      await vi.waitFor(() => expect(botSaves()).toMatchObject([{ mode: "full-access" }]));
      expect(state.mutate).toHaveBeenCalledTimes(2);
      expect(state.mutate.mock.invocationCallOrder[1]).toBeLessThan(botSaves()[0]!.order);
    });

    it("pins a standalone trigger edit to the revision it opened, even after the host moves on", async () => {
      setupCurrentHost();
      state.mutate.mockImplementation((_context: unknown, { input }: { input: BotMutationInput }) =>
        Effect.succeed(mutationAnswer(input, { status: "conflict" })),
      );

      // The standalone trigger editor reports a refused save as a toast.
      await using screen = await render(
        <ToastProvider>
          <BotsSettings view="bot" logicalBotId="bot-edit" />
        </ToastProvider>,
        { router: "/settings/bots" },
      );
      await userEvent.click(screen.getByRole("button", { name: "Actions for Hourly check" }));
      await userEvent.click(page.getByRole("menuitem", { name: "Edit", exact: true }));
      await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
      moveOnElsewhere("toggle-me");
      await userEvent.fill(page.getByRole("textbox", { name: "Trigger name" }), "Hourly digest");
      await page.getByRole("button", { name: "Save trigger" }).click();

      await vi.waitFor(() => expect(state.mutate).toHaveBeenCalledTimes(1));
      expect(mutationInputs()[0]?.step).toMatchObject({
        type: "upsertTrigger",
        triggerId: ScheduledTaskId.make("toggle-me"),
        expectedTriggerRevision: 3,
        trigger: { title: "Hourly digest" },
      });
      await expect.element(page.getByText(/changed on Laptop since you opened it/)).toBeVisible();
      await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
      expect(state.upsert).not.toHaveBeenCalled();
    });
  });

  it("hides legacy Bot description in the Bot overview and editor while preserving it opaquely when saving Bot edits", async () => {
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

    await using screen = await render(<BotsSettings view="bot" logicalBotId="bot-legacy-desc" />, {
      router: "/settings/bots",
    });
    expect(screen.getByText("Legacy old-host metadata").query()).toBeNull();
    await screen.getByRole("button", { name: "Configure", exact: true }).click();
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

    await using screen = await render(<BotsSettings view="bot" logicalBotId="bot-retry" />, {
      router: "/settings/bots",
    });
    await screen.getByRole("button", { name: "Configure", exact: true }).click();
    await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
    await userEvent.fill(
      page.getByRole("textbox", { name: "Standing instructions" }),
      "Updated instructions",
    );

    await page.getByRole("button", { name: "Save Bot" }).click();
    await expect.element(page.getByText("Could not save Bot")).toBeVisible();
    await expect.element(page.getByText(/Temporary host error/).first()).toBeVisible();
    expect(state.bot).toHaveBeenCalledTimes(1);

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

  it("shows human-readable durations for Bot triggers in the Bot overview and preserves 90-second intervals and remote HMAC on edit", async () => {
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

    await using screen = await render(<BotsSettings view="bot" logicalBotId="bot-dur" />, {
      router: "/settings/bots",
    });
    await expect.element(screen.getByText(/Every 6 hours/)).toBeVisible();
    await expect.element(screen.getByText(/Every 90 seconds/)).toBeVisible();
    expect(screen.getByText("Standalone six-hour").query()).toBeNull();

    await screen.getByRole("button", { name: "Configure", exact: true }).click();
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

    await page.getByRole("button", { name: "Edit Fast probe" }).click();
    await expect
      .element(page.getByText(/Keeping existing interval \(Every 90 seconds\)/))
      .toBeVisible();
    await userEvent.fill(page.getByRole("textbox", { name: "Trigger name" }), "Fast probe v2");
    await page.getByRole("button", { name: "Done", exact: true }).click();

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

    await using screen = await render(<BotsSettings />, { router: "/settings/bots" });
    await screen.getByRole("button", { name: "New Bot" }).click();
    await userEvent.fill(page.getByRole("textbox", { name: "Name" }), "Retry Bot");
    await userEvent.fill(
      page.getByRole("textbox", { name: "Standing instructions" }),
      "Check status.",
    );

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

    await page.getByRole("button", { name: "Edit Every 30 minutes", exact: true }).click();
    await page.getByRole("button", { name: "Remove trigger" }).click();
    await page.getByRole("button", { name: "Confirm removal" }).click();

    await page.getByRole("button", { name: "Add trigger" }).click();
    await page.getByRole("button", { name: "Add trigger" }).click();

    await expect.element(page.getByText("Every 30 minutes (2)", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Every 30 minutes", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Save Bot" }).click();
    await vi.waitFor(() => expect(state.upsert).toHaveBeenCalledTimes(3));
    expect(state.upsert).toHaveBeenNthCalledWith(3, expect.anything(), {
      environmentId,
      input: expect.objectContaining({ title: "Every 30 minutes" }),
    });
  });

  it("suppresses promised next run for triggers of a paused Bot while keeping cadence and individual trigger state clear", async () => {
    const selection = setupEffortTask();
    const nextRunAt = "2027-10-23T02:12:00.000Z";
    const jokerBot = {
      id: "bot-joker",
      name: "Joker",
      description: "",
      instructions: "Tell a joke",
      projectId,
      modelSelection: selection,
      enabled: false,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      limitMinutes: null,
    };
    state.bots = [jokerBot];
    state.tasks = [
      {
        ...task,
        id: ScheduledTaskId.make("joker-enabled"),
        botId: jokerBot.id,
        title: "Joke cadence",
        enabled: true,
        schedule: { type: "interval", everyMs: 6 * 3_600_000 },
        nextRunAt,
        threadId: null,
      },
      {
        ...task,
        id: ScheduledTaskId.make("joker-paused"),
        botId: jokerBot.id,
        title: "Muted joke",
        enabled: false,
        schedule: { type: "interval", everyMs: 6 * 3_600_000 },
        nextRunAt: null,
        threadId: null,
      },
    ];

    await using screen = await render(<BotsSettings view="bot" logicalBotId="bot-joker" />, {
      router: "/settings/bots",
    });
    await expect
      .element(screen.getByText("Every 6 hours · Trigger on · waits until the Bot is enabled"))
      .toBeVisible();
    await expect
      .element(screen.getByText("Every 6 hours · Trigger off", { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByText(/The Bot is paused, so its triggers start no runs/))
      .toBeVisible();
    expect(screen.getByText(/Next run/).query()).toBeNull();
    await expect.element(screen.getByRole("switch", { name: "Enable Joke cadence" })).toBeChecked();
    await expect
      .element(screen.getByRole("switch", { name: "Enable Muted joke" }))
      .not.toBeChecked();

    state.bots = [{ ...jokerBot, enabled: true }];
    await screen.rerender(<BotsSettings view="bot" logicalBotId="bot-joker" />);
    await expect.element(screen.getByText(/Every 6 hours · Next run/)).toBeVisible();
    expect(screen.getByText(/The Bot is paused, so its triggers start no runs/).query()).toBeNull();
  });

  it("shows a run held by an approval as waiting on the Fleet and the overview, then running once answered", async () => {
    const selection = setupEffortTask();
    state.tasks = [];
    state.bots = [
      {
        id: "bot-held",
        name: "Studio Bot",
        description: "",
        instructions: "Check things",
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
    state.botFeatures = { skills: true, cloud: true, fleetVersion: 1 };
    state.fleetBots = [
      { botId: "bot-held", logicalBotId: "bot-held", active: 1, awaitingInput: 1 },
    ];

    await using routed = await renderRoutedBots("/settings/bots");
    const { screen, router } = routed;
    const attention = screen.getByRole("region", { name: "Needs attention" });
    await expect.element(attention.getByText("Waiting for approval on Laptop")).toBeVisible();
    await expect.element(attention.getByText("1 affected")).toBeVisible();
    // The waiting run leads Needs attention with one way into its chat, and is not repeated as
    // running activity.
    await expect
      .element(attention.getByRole("button", { name: "Open chat · Studio Bot" }))
      .toBeVisible();
    expect(screen.getByText("Running", { exact: true }).query()).toBeNull();

    const heldThread = ThreadId.make("bot-held-thread");
    const heldRun = {
      threadId: heldThread,
      runId: RunId.make("run-held"),
      messageId: MessageId.make("message-held"),
      assignment: "Check the deploy",
      triggerName: null,
      taskId: null,
      requestedAt: "2026-01-02T00:00:00.000Z",
      mode: "new_thread" as const,
      status: "running" as const,
      timedOut: false,
    };
    state.bot.mockReturnValue(Effect.succeed({ runs: [heldRun] }));
    act(() =>
      routed.registry.set(
        runShellsAtom,
        new Map([
          [
            JSON.stringify([environmentId, heldThread]),
            {
              latestRun: { runId: heldRun.runId, status: "running" },
              pendingRequest: "approval",
              lastError: null,
            },
          ],
        ]),
      ),
    );
    // Opening the overview reads one history page to name the waiting run, so its link is direct.
    await router.navigate({
      to: "/settings/bots",
      search: { view: "bot", logicalBotId: "bot-held" },
    });
    await expect.element(screen.getByText("A run is waiting for your approval.")).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Open approval" }))
      .toHaveAttribute("href", expect.stringContaining(heldThread));
    expect(screen.getByRole("button", { name: "Find the waiting run" }).query()).toBeNull();
    expect(state.bot).toHaveBeenCalledTimes(1);
    expect(state.bot).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: { type: "history", id: "bot-held", offset: 0 },
    });

    state.fleetBots = [{ botId: "bot-held", logicalBotId: "bot-held", active: 1 }];
    await router.navigate({ to: "/settings/bots", search: {} });
    await expect.element(screen.getByText("Running", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Nothing needs attention.")).toBeVisible();
  });

  it("shows a failed Bot's last success on the Fleet, and Retry opens Run once without running it", async () => {
    const selection = setupEffortTask();
    state.tasks = [];
    state.bots = [
      {
        id: "bot-nightly",
        name: "Nightly Bot",
        description: "",
        instructions: "Audit dependencies",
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
    state.botFeatures = { skills: true, cloud: true, fleetVersion: 1 };
    const timedOut = {
      executionId: "execution-timed-out",
      outcome: "timed_out",
      occurredAt: "2026-01-01T03:00:00.000Z",
      triggerId: null,
      origin: "manual",
      configRevision: 1,
    };
    state.fleetBots = [
      {
        botId: "bot-nightly",
        logicalBotId: "bot-nightly",
        latest: timedOut,
        lastProblem: timedOut,
        lastCompleted: {
          ...timedOut,
          executionId: "execution-completed",
          outcome: "completed",
          occurredAt: "2025-12-30T03:00:00.000Z",
        },
      },
    ];

    await using routed = await renderRoutedBots("/settings/bots");
    const { screen } = routed;
    const attention = screen.getByRole("region", { name: "Needs attention" });
    await expect.element(attention.getByText("Last run timed out on Laptop")).toBeVisible();
    await expect.element(attention.getByText(/^Last success /)).toBeVisible();

    await attention.getByRole("button", { name: "Retry… · Nightly Bot" }).click();
    await expect.element(screen.getByRole("button", { name: "Run Bot" })).toBeVisible();
    expect(state.bot).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ input: expect.objectContaining({ type: "run" }) }),
    );
  });

  it("follows a Run once run live in the header and history, including a pending approval", async () => {
    const selection = setupEffortTask();
    state.tasks = [];
    state.bots = [
      {
        id: "bot-live",
        name: "Live Bot",
        description: "",
        instructions: "Check things",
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
    const threadId = ThreadId.make("bot-live-thread");
    const runId = RunId.make("run-live");
    const historyRun = {
      threadId,
      runId,
      messageId: MessageId.make("message-live"),
      assignment: "Check the deploy",
      triggerName: null,
      taskId: null,
      requestedAt: "2026-01-02T00:00:00.000Z",
      mode: "new_thread" as const,
      status: "preparing" as const,
      timedOut: false,
    };
    // A newer run on another thread is the latest, but it is not the one waiting.
    const newerRun = {
      ...historyRun,
      threadId: ThreadId.make("bot-other-thread"),
      runId: RunId.make("run-other"),
      messageId: MessageId.make("message-other"),
      requestedAt: "2026-01-03T00:00:00.000Z",
      status: "cancelled" as const,
      origin: "composer",
    };
    state.bot.mockImplementation((_registry: unknown, target: { input: { type: string } }) =>
      Effect.succeed(
        target.input.type === "history" ? { runs: [newerRun, historyRun] } : { runs: [] },
      ),
    );
    const shellKey = JSON.stringify([environmentId, threadId]);
    const liveShell = (
      status: "running" | "completed",
      pendingRequest: BotRunShell["pendingRequest"] = null,
    ): BotRunShell => ({
      latestRun: { runId, status },
      pendingRequest,
      lastError: null,
    });

    await using routed = await renderRoutedBots("/settings/bots?view=bot&logicalBotId=bot-live");
    const { screen, registry } = routed;
    await expect.element(screen.getByText("Idle", { exact: true })).toBeVisible();

    await screen.getByRole("button", { name: "Run once" }).click();
    await screen.getByRole("button", { name: "Run Bot" }).click();
    await vi.waitFor(() =>
      expect(state.bot).toHaveBeenCalledWith(expect.anything(), {
        environmentId,
        input: { type: "run", id: "bot-live", assignment: "" },
      }),
    );
    // The run starts the Fleet re-read here instead of waiting up to a minute.
    expect(state.refreshFleet).toHaveBeenCalledWith(expect.anything(), [environmentId]);
    await expect.element(screen.getByText("Starting", { exact: true }).first()).toBeVisible();
    expect(screen.getByText("Idle", { exact: true }).query()).toBeNull();
    expect(screen.getByText("Preparing", { exact: true }).query()).toBeNull();

    act(() => registry.set(runShellsAtom, new Map([[shellKey, liveShell("running")]])));
    await expect.element(screen.getByText("Running", { exact: true }).first()).toBeVisible();
    expect(screen.getByText("Starting", { exact: true }).query()).toBeNull();

    act(() => registry.set(runShellsAtom, new Map([[shellKey, liveShell("running", "approval")]])));
    await expect
      .element(screen.getByText("Waiting for approval", { exact: true }).first())
      .toBeVisible();
    await expect
      .element(screen.getByText("A run is waiting for your approval.", { exact: true }))
      .toBeVisible();
    // The link says what it does and opens the waiting run's thread, not the latest one.
    const openApproval = screen.getByRole("link", { name: "Open approval" });
    await expect.element(openApproval).toHaveAttribute("href", expect.stringContaining(threadId));

    act(() => registry.set(runShellsAtom, new Map([[shellKey, liveShell("running", "input")]])));
    await expect
      .element(screen.getByText("Waiting for input", { exact: true }).first())
      .toBeVisible();
    await expect
      .element(screen.getByText("A run is waiting for your input.", { exact: true }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Open request" }))
      .toHaveAttribute("href", expect.stringContaining(threadId));
    expect(screen.getByText("Waiting for approval", { exact: true }).query()).toBeNull();

    act(() => registry.set(runShellsAtom, new Map([[shellKey, liveShell("running", "approval")]])));
    // A run time is in the past, never "in under a minute".
    await expect.element(screen.getByText(/\dd ago · Manual/).first()).toBeVisible();
    await expect.element(screen.getByText(/\dd ago · Direct message/).first()).toBeVisible();
    expect(screen.getByText(/^in /).query()).toBeNull();

    const historyReads = () =>
      state.bot.mock.calls.filter(
        ([, target]) => (target as { input: { type: string } }).input.type === "history",
      ).length;
    const readsBeforeFinish = historyReads();
    act(() => registry.set(runShellsAtom, new Map([[shellKey, liveShell("completed")]])));
    await expect.element(screen.getByText("Idle", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Completed", { exact: true })).toBeVisible();
    expect(screen.getByText("Waiting for approval", { exact: true }).query()).toBeNull();
    // A finished run re-reads the counts and the history snapshot once.
    expect(state.refreshFleet).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(historyReads()).toBe(readsBeforeFinish + 1));
  });

  it("opens exact (environmentId, botId) deep links on linked hosts without mutating, protects active drafts, handles Back/re-open, and rejects missing or denied targets without guessing", async () => {
    const selection = setupEffortTask();
    state.secondary = true;
    state.selectedEnvironmentId = environmentId;
    const sharedBotId = "bot-joker";
    const deletedOnSecondaryId = "bot-deleted";
    const makeBot = (
      overrides: Partial<UltraBot> & Pick<UltraBot, "id" | "name" | "instructions" | "projectId">,
    ): UltraBot => ({
      description: "",
      modelSelection: selection,
      enabled: true,
      threadMode: "new_thread",
      scheduling: "disabled",
      runtimeMode: "approval-required",
      interactionMode: "default",
      limitMinutes: null,
      ...overrides,
    });
    state.botsByEnv = new Map([
      [
        environmentId,
        [
          makeBot({
            id: sharedBotId,
            name: "Joker",
            instructions: "Laptop standup joke",
            projectId,
          }),
          makeBot({
            id: deletedOnSecondaryId,
            name: "Laptop-only Joker",
            instructions: "Only exists on Laptop",
            projectId,
          }),
        ],
      ],
      [
        secondaryId,
        [
          makeBot({
            id: "bot-joker-alt",
            name: "Joker",
            instructions: "Wrong secondary Joker",
            projectId: secondaryProjectId,
          }),
          makeBot({
            id: sharedBotId,
            name: "Joker",
            instructions: "Secondary linked-host joke",
            projectId: secondaryProjectId,
          }),
        ],
      ],
    ]);
    state.tasksByEnv = new Map([
      [
        environmentId,
        [
          {
            ...task,
            id: ScheduledTaskId.make("laptop-joker-trigger"),
            title: "Laptop punchline",
            botId: sharedBotId,
            threadId: null,
          },
        ],
      ],
      [
        secondaryId,
        [
          {
            ...task,
            id: ScheduledTaskId.make("secondary-joker-trigger"),
            title: "Secondary punchline",
            botId: sharedBotId,
            threadId: null,
          },
          {
            ...task,
            id: ScheduledTaskId.make("secondary-alt-trigger"),
            title: "Alt punchline",
            botId: "bot-joker-alt",
            threadId: null,
          },
        ],
      ],
    ]);

    await using routed = await renderRoutedBots("/threads/origin");
    const { screen, router, registry, pushLiveUpdate } = routed;
    await expect.element(screen.getByText("Origin thread")).toBeVisible();

    // 1. Cold load: Bot data arrives before permission resolves — stays loading (no false denial)
    // and opens the exact linked-host Bot once permission resolves, without mutating.
    await act(() => registry.set(permissions.get(secondaryId)!, false));
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await expect.element(screen.getByText("Loading Bots…")).toBeVisible();
    expect(
      screen.getByText("You do not have permission to edit Bots on Secondary.").query(),
    ).toBeNull();
    expect(page.getByRole("dialog").query()).toBeNull();

    await act(() => registry.set(permissions.get(secondaryId)!, true));
    await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
    await expect.element(page.getByRole("textbox", { name: "Name" })).toHaveValue("Joker");
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Secondary linked-host joke");
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
    await expect.element(page.getByText("Secondary punchline", { exact: true })).toBeVisible();
    expect(page.getByText("Laptop punchline", { exact: true }).query()).toBeNull();
    expect(page.getByText("Alt punchline", { exact: true }).query()).toBeNull();

    // 2. Dismiss strips botId via replace so it does not reopen, Back returns directly to the thread, and re-open works.
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());
    // The link names its host only to find the Bot; it never narrows the scope behind it.
    await vi.waitFor(() => {
      expect(router.state.location.pathname).toBe("/settings/bots");
      expect(router.state.location.search).toEqual({});
    });
    await pushLiveUpdate();
    expect(page.getByRole("dialog").query()).toBeNull();
    await act(() => router.history.back());
    await expect.element(screen.getByText("Origin thread")).toBeVisible();

    // 3. Navigate from unedited linked Joker A to Joker B opens B; Browser Back from B to A's directory closes B.
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Secondary linked-host joke");
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId, botId: sharedBotId },
      }),
    );
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Laptop standup joke");
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Laptop");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Secondary linked-host joke");
    await act(() => router.history.back());
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());
    // Dismissing the in-scope Laptop link left that Bot's Overview behind it.
    await vi.waitFor(() =>
      expect(router.state.location.search).toEqual({ view: "bot", logicalBotId: sharedBotId }),
    );
    await expect.element(screen.getByRole("heading", { name: "Joker", exact: true })).toBeVisible();

    // 4. Protect real drafts (including child trigger editing) and preserve manual editors.
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await page.getByRole("button", { name: "Edit Secondary punchline" }).click();
    const triggerName = page.getByRole("textbox", { name: "Trigger name" });
    await userEvent.fill(triggerName, "Draft punchline");
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId, botId: sharedBotId },
      }),
    );
    await expect.element(triggerName).toHaveValue("Draft punchline");
    await page.getByRole("button", { name: "Done", exact: true }).click();
    await expect.element(page.getByText("Draft punchline", { exact: true })).toBeVisible();
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: "bot-joker-alt" },
      }),
    );
    await expect.element(page.getByText("Draft punchline", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());

    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { view: "bot", logicalBotId: sharedBotId },
      }),
    );
    await screen.getByRole("button", { name: "Edit Joker on Laptop" }).click();
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Laptop standup joke");
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Laptop standup joke");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());

    // 5. Cached Joker followed by authoritative missing closes untouched editor with notice, but preserves edits.
    const secondaryBotsSnapshot = state.botsByEnv!.get(secondaryId)!;
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Secondary linked-host joke");
    state.botsByEnv!.set(
      secondaryId,
      secondaryBotsSnapshot.filter((bot) => bot.id !== sharedBotId),
    );
    await pushLiveUpdate();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());
    await expect
      .element(screen.getByText("This Bot was deleted or is not available on Secondary."))
      .toBeVisible();

    state.botsByEnv!.set(secondaryId, secondaryBotsSnapshot);
    await pushLiveUpdate();
    const instructionsField = page.getByRole("textbox", { name: "Standing instructions" });
    await expect.element(instructionsField).toHaveValue("Secondary linked-host joke");
    await userEvent.fill(instructionsField, "Edited before delete");
    state.botsByEnv!.set(
      secondaryId,
      secondaryBotsSnapshot.filter((bot) => bot.id !== sharedBotId),
    );
    await pushLiveUpdate();
    await expect.element(instructionsField).toHaveValue("Edited before delete");
    await expect
      .element(page.getByText("This Bot was deleted or is not available on Secondary."))
      .toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());
    state.botsByEnv!.set(secondaryId, secondaryBotsSnapshot);

    // 6. Reject unpaired/missing without guessing, and keep denied, disconnected, and load errors retryable.
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { botId: sharedBotId } as never,
      }),
    );
    await vi.waitFor(() => expect(router.state.location.search).not.toHaveProperty("botId"));
    expect(page.getByRole("dialog").query()).toBeNull();

    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: EnvironmentId.make("missing-host"), botId: sharedBotId },
      }),
    );
    await expect
      .element(screen.getByText("This environment is no longer available."))
      .toBeVisible();
    expect(page.getByRole("dialog").query()).toBeNull();

    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: deletedOnSecondaryId },
      }),
    );
    await expect
      .element(screen.getByText("This Bot was deleted or is not available on Secondary."))
      .toBeVisible();
    expect(page.getByRole("dialog").query()).toBeNull();

    await act(() => {
      registry.set(permissions.get(secondaryId)!, false);
      registry.set(deniedScopes.get(secondaryId)!, true);
    });
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await expect
      .element(screen.getByText("You do not have permission to edit Bots on Secondary."))
      .toBeVisible();
    expect(page.getByRole("dialog").query()).toBeNull();
    await act(() => {
      registry.set(deniedScopes.get(secondaryId)!, false);
      registry.set(permissions.get(secondaryId)!, true);
    });
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Secondary linked-host joke");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());

    state.secondaryConnected = false;
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: "bot-joker-alt" },
      }),
    );
    await expect.element(screen.getByText("Reconnect Secondary to view its Bots.")).toBeVisible();
    expect(page.getByRole("dialog").query()).toBeNull();
    state.secondaryConnected = true;
    await pushLiveUpdate();
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Wrong secondary Joker");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());

    state.taskErrorByEnv = new Map([[secondaryId, "Secondary did not respond"]]);
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await expect.element(screen.getByText("Secondary did not respond")).toBeVisible();
    expect(page.getByRole("dialog").query()).toBeNull();
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(state.refreshTasks).toHaveBeenCalledOnce();
    state.taskErrorByEnv = null;
    await pushLiveUpdate();
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Secondary linked-host joke");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());

    // 7. Untouched deep-linked trigger follows cross-host Bot/directory/Back navigation and obsolete-target removal,
    // while edited trigger drafts and manual trigger editors stay protected.
    const laptopTriggerId = ScheduledTaskId.make("laptop-joker-trigger");
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId, taskId: laptopTriggerId },
      }),
    );
    await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Trigger name" }))
      .toHaveValue("Laptop punchline");
    await expect.element(page.getByText("Joker · Laptop", { exact: true })).toBeVisible();

    // Navigating directly to ready host B Bot settings replaces the untouched trigger on host A, and Back restores it.
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Secondary linked-host joke");
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
    await act(() => router.history.back());
    await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Trigger name" }))
      .toHaveValue("Laptop punchline");

    // Navigating to host B Bot settings while permission is pending closes the untouched trigger and opens B on late grant.
    await act(() => registry.set(permissions.get(secondaryId)!, false));
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());
    await expect.element(screen.getByText("Loading Bots…")).toBeVisible();
    await act(() => registry.set(permissions.get(secondaryId)!, true));
    await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Standing instructions" }))
      .toHaveValue("Secondary linked-host joke");
    await act(() => router.history.back());
    await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Trigger name" }))
      .toHaveValue("Laptop punchline");

    // Navigating to host B's directory closes the untouched trigger; Back reopens it.
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { machine: secondaryId },
      }),
    );
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());
    await act(() => router.history.back());
    await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Trigger name" }))
      .toHaveValue("Laptop punchline");

    // Removing the obsolete trigger closes the untouched linked editor and shows the unavailability notice.
    const laptopTasksSnapshot = state.tasksByEnv!.get(environmentId)!;
    state.tasksByEnv!.set(
      environmentId,
      laptopTasksSnapshot.filter((entry) => entry.id !== laptopTriggerId),
    );
    await pushLiveUpdate();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());
    await expect.element(screen.getByText("Trigger unavailable")).toBeVisible();
    state.tasksByEnv!.set(environmentId, laptopTasksSnapshot);
    await pushLiveUpdate();
    await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();

    // Edited deep-linked trigger draft stays protected across navigation to host B's Bot settings.
    const deepTriggerName = page.getByRole("textbox", { name: "Trigger name" });
    await userEvent.fill(deepTriggerName, "Edited laptop punchline");
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
    await expect.element(deepTriggerName).toHaveValue("Edited laptop punchline");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());

    // Untouched manual trigger editor on host A stays protected across navigation to host B's Bot settings.
    // The dismissed link was out of scope, so the Fleet is behind it; the trigger lives on its Bot.
    await vi.waitFor(() => expect(router.state.location.search).toEqual({}));
    await screen.getByRole("button", { name: "Manage Bots" }).click();
    await screen.getByRole("button", { name: /^Joker/ }).click();
    await vi.waitFor(() =>
      expect(router.state.location.search).toEqual({ view: "bot", logicalBotId: sharedBotId }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Actions for Laptop punchline" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Edit", exact: true }));
    await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Trigger name" }))
      .toHaveValue("Laptop punchline");
    await act(() =>
      router.navigate({
        to: "/settings/bots",
        search: { environmentId: secondaryId, botId: sharedBotId },
      }),
    );
    await expect.element(page.getByRole("heading", { name: "Edit trigger" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "Trigger name" }))
      .toHaveValue("Laptop punchline");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());

    expect(state.bot).not.toHaveBeenCalled();
    expect(state.upsert).not.toHaveBeenCalled();
    expect(state.remove).not.toHaveBeenCalled();
  });

  describe("Fleet navigation", () => {
    // Desktop acceptance identities: Laptop's Scout and Secondary's Ranger share id "1"; Laptop's
    // second Scout has id "2". Same name, different identity, so it must stay its own row.
    function setupIdentities() {
      const selection = setupEffortTask();
      state.secondary = true;
      const bot = (id: string, name: string, project: ProjectId): UltraBot => ({
        id,
        name,
        description: "",
        instructions: `${name} instructions`,
        projectId: project,
        modelSelection: selection,
        enabled: true,
        threadMode: "new_thread",
        scheduling: "disabled",
        runtimeMode: "approval-required",
        interactionMode: "default",
        limitMinutes: null,
      });
      state.botsByEnv = new Map([
        [environmentId, [bot("1", "Scout", projectId), bot("2", "Scout", projectId)]],
        [secondaryId, [bot("1", "Ranger", secondaryProjectId)]],
      ]);
      state.tasksByEnv = new Map([
        [environmentId, []],
        [secondaryId, []],
      ]);
    }

    it("opens on the Fleet, walks Manage Bots and a Bot overview through the header, and keeps same-name identities apart", async () => {
      setupIdentities();
      await using routed = await renderRoutedBots("/settings/bots");
      const { screen, router } = routed;
      await expect
        .element(screen.getByRole("heading", { name: "Bots", exact: true }))
        .toBeVisible();
      await expect.element(screen.getByText("Run activity", { exact: true })).toBeVisible();
      await expect.element(screen.getByText("Bot health", { exact: true })).toBeVisible();
      // Hosts that do not serve Fleet reads explain why there is no chart instead of drawing zeros.
      await expect
        .element(screen.getByText("Update your environments to see run activity."))
        .toBeVisible();

      await screen.getByRole("button", { name: "Manage Bots" }).click();
      await vi.waitFor(() => expect(router.state.location.search).toEqual({ view: "manage" }));
      await expect
        .element(screen.getByRole("heading", { name: "Manage Bots", exact: true }))
        .toBeVisible();
      expect(screen.getByText("Scout", { exact: true }).elements()).toHaveLength(2);
      await expect
        .element(
          screen.getByText(
            /Bots with the same name are listed separately when one environment has more than one/,
          ),
        )
        .toBeVisible();

      // Each row leads with its environments' icons, then the name.
      const mirrored = screen.getByRole("button", { name: /^Scout.*2 of 2 enabled/ });
      const mirroredRow = mirrored.element();
      const icons = mirroredRow.querySelector("[aria-hidden]");
      const name = [...mirroredRow.querySelectorAll("span")].find(
        (node) => node.textContent === "Scout",
      );
      expect(icons?.querySelectorAll("svg")).toHaveLength(2);
      expect(name).toBeDefined();
      expect(icons!.compareDocumentPosition(name!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      await screen.getByRole("button", { name: "Open Scout overview" }).click();
      await vi.waitFor(() =>
        expect(router.state.location.search).toEqual({ view: "bot", logicalBotId: "1" }),
      );
      await expect
        .element(screen.getByRole("button", { name: "Edit Scout on Laptop" }))
        .toBeVisible();
      await expect
        .element(screen.getByRole("button", { name: "Edit Ranger on Secondary" }))
        .toBeVisible();

      await screen.getByRole("button", { name: "Manage Bots" }).click();
      await vi.waitFor(() => expect(router.state.location.search).toEqual({ view: "manage" }));
      await screen.getByRole("button", { name: "Bots", exact: true }).click();
      await vi.waitFor(() => expect(router.state.location.search).toEqual({}));
      await expect
        .element(screen.getByRole("heading", { name: "Bots", exact: true }))
        .toBeVisible();
    });

    it("edits same-name Bots with separate identities from one parent, and one environment from its row", async () => {
      setupIdentities();
      const [first, second] = state.botsByEnv!.get(environmentId)!;
      state.botsByEnv = new Map([
        [environmentId, [{ ...first!, name: "Disk Cleanup" }]],
        [secondaryId, [{ ...second!, name: "Disk Cleanup", projectId: secondaryProjectId }]],
      ]);
      await using routed = await renderRoutedBots("/settings/bots?view=manage");
      const { screen, router } = routed;

      await screen.getByRole("button", { name: "Edit Disk Cleanup on Secondary" }).click();
      await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());

      await screen.getByRole("button", { name: /^Disk Cleanup.*2 of 2 enabled/ }).click();
      await vi.waitFor(() =>
        expect(router.state.location.search).toEqual({
          view: "configure",
          logicalBotId: 'same-name:["1","2"]',
        }),
      );
      // The group has no Overview of its own, so its page sits directly under Manage Bots.
      const pages = screen.getByRole("navigation", { name: "Bots pages" });
      await expect
        .element(pages.getByRole("heading", { name: "Configure Disk Cleanup" }))
        .toBeVisible();
      expect(pages.getByRole("button").elements()).toHaveLength(2);
      await pages.getByRole("button", { name: "Manage Bots" }).click();
      await vi.waitFor(() => expect(router.state.location.search).toEqual({ view: "manage" }));

      await screen.getByRole("button", { name: "Open Disk Cleanup overview on Secondary" }).click();
      await vi.waitFor(() =>
        expect(router.state.location.search).toEqual({ view: "bot", logicalBotId: "2" }),
      );
      expect(state.bot).not.toHaveBeenCalled();
      expect(state.patch).not.toHaveBeenCalled();
    });

    it("configures one chosen installation of the identity, leaving its mirror and same-name Bots untouched", async () => {
      setupIdentities();
      await using routed = await renderRoutedBots(
        `/settings/bots${defaultStringifySearch({ view: "bot", logicalBotId: "1" })}`,
      );
      const { screen, router } = routed;
      await screen.getByRole("button", { name: "Configure", exact: true }).click();
      // Two hosts run this identity, so Configure edits them together; neither host takes shared
      // patches here, so each one's own editor is the way in and nothing fans out.
      await vi.waitFor(() =>
        expect(router.state.location.search).toEqual({ view: "configure", logicalBotId: "1" }),
      );
      await expect
        .element(screen.getByText("Needs an update to edit with other environments").first())
        .toBeVisible();
      // With nothing staged, the footer compares current settings read-only and comes back.
      await screen.getByRole("button", { name: "Compare", exact: true }).click();
      await expect
        .element(screen.getByRole("heading", { name: "Compare current settings" }))
        .toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Save changes" })).toBeDisabled();
      await expect
        .element(screen.getByRole("button", { name: "Discard", exact: true }))
        .toBeDisabled();
      await screen.getByRole("button", { name: "Keep editing" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Compare", exact: true }))
        .toBeVisible();
      expect(state.patch).not.toHaveBeenCalled();
      await screen.getByRole("button", { name: "Open Scout settings on Secondary" }).click();
      await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Secondary");
      const instructions = page.getByRole("textbox", { name: "Standing instructions" });
      await expect.element(instructions).toHaveValue("Ranger instructions");
      await userEvent.fill(instructions, "Secondary-only instructions");
      await page.getByRole("button", { name: "Save Bot" }).click();
      const saves = () =>
        state.bot.mock.calls.flatMap((call) => {
          const request = call[1] as {
            readonly environmentId: EnvironmentId;
            readonly input: {
              readonly type: string;
              readonly bot?: { readonly id: string; readonly name: string };
            };
          };
          return request.input.type === "save" && request.input.bot
            ? [[request.environmentId, request.input.bot.id, request.input.bot.name]]
            : [];
        });
      await vi.waitFor(() => expect(saves()).toHaveLength(1));
      expect(saves()).toEqual([[secondaryId, "1", "Ranger"]]);
      expect(state.bot).toHaveBeenCalledTimes(1);
    });

    it("opens an exact Bot link without narrowing the Fleet, then lands on that Bot's overview", async () => {
      setupIdentities();
      await using routed = await renderRoutedBots(
        `/settings/bots${defaultStringifySearch({ environmentId, botId: "2" })}`,
      );
      const { screen, router } = routed;
      await expect.element(page.getByRole("heading", { name: "Edit Bot" })).toBeVisible();
      await expect
        .element(page.getByRole("textbox", { name: "Standing instructions" }))
        .toHaveValue("Scout instructions");
      await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Laptop");
      expect(router.state.location.search).toEqual({ environmentId, botId: "2" });

      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await vi.waitFor(() =>
        expect(router.state.location.search).toEqual({ view: "bot", logicalBotId: "2" }),
      );
      await vi.waitFor(() => expect(page.getByRole("dialog").query()).toBeNull());
      await screen.getByRole("button", { name: "Manage Bots" }).click();
      // The mirrored identity still spans both hosts: the link filtered nothing.
      await expect.element(screen.getByText(/2 of 2 enabled/)).toBeVisible();
      expect(screen.getByText("Scout", { exact: true }).elements()).toHaveLength(2);
      expect(state.bot).not.toHaveBeenCalled();
    });

    it("saves a shared runtime limit only to the selected installations, one revision-checked patch each", async () => {
      setupIdentities();
      state.botsByEnv = new Map([
        [environmentId, [state.botsByEnv!.get(secondaryId)![0]!]],
        [secondaryId, [{ ...state.botsByEnv!.get(secondaryId)![0]!, limitMinutes: 30 }]],
      ]);
      state.botFeatures = { skills: true, cloud: true, configPatchVersion: 1 };
      state.botIdentities = [{ botId: "1", logicalBotId: "1", revision: 3 }];
      state.canPatch = true;
      state.patch.mockImplementation(
        (_context: unknown, request: { readonly input: { readonly operationId: string } }) =>
          Effect.succeed({
            status: "applied",
            version: 1,
            operationId: request.input.operationId,
            botId: "1",
            revision: 4,
            changedFields: ["limitMinutes"],
            linkChangedFields: [],
            appliedAt: "2026-12-20T00:00:00.000Z",
            replayed: false,
          }),
      );
      await using routed = await renderRoutedBots(
        `/settings/bots${defaultStringifySearch({ view: "configure", logicalBotId: "1" })}`,
      );
      const { screen, router } = routed;
      await screen.getByRole("button", { name: "Edit Runtime limit" }).click();
      await userEvent.fill(screen.getByLabelText("New runtime limit"), "60");
      await screen.getByRole("button", { name: "Use changes" }).click();
      await screen.getByRole("button", { name: "Review changes" }).click();
      await expect.element(screen.getByText("Value changes").first()).toBeVisible();
      expect(state.patch).not.toHaveBeenCalled();
      await screen.getByRole("button", { name: "Save changes" }).click();
      await vi.waitFor(() => expect(state.patch).toHaveBeenCalledTimes(2));
      const sent = state.patch.mock.calls.map((call) => {
        const request = call[1] as {
          readonly environmentId: EnvironmentId;
          readonly input: Record<string, unknown>;
        };
        const { operationId: _operation, ...input } = request.input;
        return [request.environmentId, input];
      });
      expect(sent.toSorted(([left], [right]) => String(left).localeCompare(String(right)))).toEqual(
        [environmentId, secondaryId]
          .toSorted((left, right) => left.localeCompare(right))
          .map((id) => [
            id,
            { version: 1, botId: "1", expectedRevision: 3, set: { limitMinutes: 60 } },
          ]),
      );
      await vi.waitFor(() =>
        expect(router.state.location.search).toEqual({ view: "bot", logicalBotId: "1" }),
      );
      expect(state.bot).not.toHaveBeenCalled();
    });

    it("clears a mixed runtime limit with No limit, without typing", async () => {
      setupIdentities();
      state.botsByEnv = new Map([
        [environmentId, [state.botsByEnv!.get(secondaryId)![0]!]],
        [secondaryId, [{ ...state.botsByEnv!.get(secondaryId)![0]!, limitMinutes: 30 }]],
      ]);
      state.botFeatures = { skills: true, cloud: true, configPatchVersion: 1 };
      state.botIdentities = [{ botId: "1", logicalBotId: "1", revision: 3 }];
      state.canPatch = true;
      state.patch.mockImplementation(
        (_context: unknown, request: { readonly input: { readonly operationId: string } }) =>
          Effect.succeed({
            status: "applied",
            version: 1,
            operationId: request.input.operationId,
            botId: "1",
            revision: 4,
            changedFields: ["limitMinutes"],
            linkChangedFields: [],
            appliedAt: "2026-12-20T00:00:00.000Z",
            replayed: false,
          }),
      );
      await using routed = await renderRoutedBots(
        `/settings/bots${defaultStringifySearch({ view: "configure", logicalBotId: "1" })}`,
      );
      const { screen } = routed;
      await screen.getByRole("button", { name: "Edit Runtime limit" }).click();
      await expect.element(screen.getByRole("button", { name: "Use changes" })).toBeDisabled();
      await screen.getByRole("button", { name: "No limit" }).click();
      await screen.getByRole("button", { name: "Use changes" }).click();
      await screen.getByRole("button", { name: "Review changes" }).click();
      await screen.getByRole("button", { name: "Save changes" }).click();
      await vi.waitFor(() => expect(state.patch).toHaveBeenCalledTimes(1));
      const request = state.patch.mock.calls[0]![1] as {
        readonly environmentId: EnvironmentId;
        readonly input: Record<string, unknown>;
      };
      const { operationId: _operation, ...input } = request.input;
      expect([request.environmentId, input]).toEqual([
        secondaryId,
        { version: 1, botId: "1", expectedRevision: 3, clear: ["limitMinutes"] },
      ]);
    });

    it("keeps a New Bot draft while the page behind it changes views", async () => {
      setupIdentities();
      await using routed = await renderRoutedBots("/settings/bots?view=manage");
      const { router } = routed;
      await page.getByRole("button", { name: "New Bot" }).click();
      const field = page.getByRole("textbox", { name: "Name" });
      await userEvent.fill(field, "Night shift");
      await act(() => router.navigate({ to: "/settings/bots", search: {} }));
      await expect.element(field).toHaveValue("Night shift");
      await act(() =>
        router.navigate({ to: "/settings/bots", search: { view: "bot", logicalBotId: "1" } }),
      );
      await expect.element(field).toHaveValue("Night shift");
      expect(state.bot).not.toHaveBeenCalled();
    });
  });

  it("shows one Bot entry across multiple environments and pauses all of them from its overview", async () => {
    const selection = setupEffortTask();
    state.secondary = true;
    const sharedBot: UltraBot = {
      id: "shared-bot",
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
    };
    state.botsByEnv = new Map([
      [environmentId, [sharedBot]],
      [secondaryId, [sharedBot]],
    ]);
    await using routed = await renderRoutedBots("/settings/bots?view=manage");
    const { screen } = routed;
    await expect.element(screen.getByText("Reviewer", { exact: true })).toBeVisible();
    expect(screen.getByText("Reviewer", { exact: true }).elements()).toHaveLength(1);
    await expect.element(screen.getByText(/2 of 2 enabled/)).toBeVisible();
    expect(screen.getByRole("button", { name: "New Bot" }).elements()).toHaveLength(1);
    await screen.getByRole("button", { name: "Open Reviewer overview" }).click();
    await screen.getByRole("button", { name: "Pause on 2 environments" }).click();
    await vi.waitFor(() => expect(state.bot).toHaveBeenCalledTimes(2));
    expect(state.bot).toHaveBeenCalledWith(expect.anything(), {
      environmentId,
      input: { type: "setEnabled", id: "shared-bot", enabled: false },
    });
    expect(state.bot).toHaveBeenCalledWith(expect.anything(), {
      environmentId: secondaryId,
      input: { type: "setEnabled", id: "shared-bot", enabled: false },
    });
  });
});

describe("ScheduledTasksSettings", () => {
  it("renders exclusively standalone scheduled tasks without Bots directory or leaked Bot triggers, and redirects legacy Bot trigger links", async () => {
    const selection = setupEffortTask();
    const botTriggerId = ScheduledTaskId.make("bot-trigger-1");
    state.bots = [
      {
        id: "bot-ops",
        name: "Ops Bot",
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
    state.tasks = [
      {
        ...task,
        id: ScheduledTaskId.make("standalone-6h"),
        title: "Standalone six-hour",
        schedule: { type: "interval", everyMs: 6 * 60 * 60_000 },
      },
      {
        ...task,
        id: botTriggerId,
        title: "Morning bot trigger",
        botId: "bot-ops",
        threadId: null,
      },
    ];

    await using screen = await render(<ScheduledTasksSettings />, {
      router: "/settings/scheduled-tasks",
    });
    await expect
      .element(screen.getByRole("heading", { name: "Scheduled tasks", exact: true }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "New task" })).toBeVisible();
    await expect.element(screen.getByText("Standalone six-hour")).toBeVisible();
    await expect.element(screen.getByText(/Every 360 min/)).toBeVisible();
    expect(screen.getByRole("button", { name: "New Bot" }).query()).toBeNull();
    expect(screen.getByText("Ops Bot").query()).toBeNull();
    expect(screen.getByText(/Morning bot trigger/).query()).toBeNull();

    // A saved /settings/scheduled-tasks?taskId=<botTriggerId> URL redirects to /settings/bots.
    await screen.rerender(
      <ScheduledTasksSettings environmentId={environmentId} taskId={botTriggerId} />,
    );
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/settings/bots"));
    expect(page.getByRole("dialog").query()).toBeNull();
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

  it("shows loading instead of disconnected while a machine's config is pending", async () => {
    setup();
    state.connected = false;
    await using screen = await render(<ScheduledTasksSettings />);
    for (const phase of ["connecting", "connected"] as const) {
      state.pendingPhase = phase;
      await screen.rerender(<ScheduledTasksSettings key={phase} />);
      await expect
        .element(screen.getByRole("status", { name: "Loading scheduled tasks…" }))
        .toBeVisible();
      await expect.element(screen.getByText("Environment disconnected")).not.toBeInTheDocument();
    }
    state.secondary = true;
    await screen.rerender(<ScheduledTasksSettings key="multi" />);
    await expect.element(screen.getByText(/Not connected/)).not.toBeInTheDocument();
    state.pendingPhase = null;
    await screen.rerender(<ScheduledTasksSettings key="disconnected" />);
    await expect.element(screen.getByText(/Not connected: Laptop/)).toBeVisible();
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
