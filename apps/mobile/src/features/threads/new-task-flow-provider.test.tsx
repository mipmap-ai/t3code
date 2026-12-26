import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { createEnvironmentSubscriptionAtomFamily } from "@t3tools/client-runtime/state/runtime";
import { AuthFilesystemReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { VcsListRefsResult } from "@t3tools/contracts/git";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { act, useEffect, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import type { ComposerDraft } from "../../state/use-composer-drafts";

const mocks = vi.hoisted(() => ({
  restoreModelOptions: vi.fn((value: unknown) => value),
  projects: vi.fn(),
  status: vi.fn(),
  refs: vi.fn(),
  readFile: vi.fn(),
  session: vi.fn(),
  readScope: vi.fn(),
  presentation: vi.fn(),
  registry: vi.fn(),
  drafts: vi.fn(),
  snapshot: vi.fn(),
  createDraft: vi.fn(),
  retargetDraft: vi.fn(),
  writeSettings: vi.fn(),
  writeText: vi.fn(),
  serverConfig: vi.fn(),
  serverConfigs: vi.fn(),
  openScratch: vi.fn(),
  prepareTriage: vi.fn(),
  repositoryChoices: vi.fn(),
  refreshRepositoryChoices: vi.fn(),
  pickBalancedProject: vi.fn(),
  runAtomCommand: vi.fn(),
  appActive: new Set<() => void>(),
}));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: {
    get: (atom: Atom.Atom<unknown>) => mocks.registry().get(atom),
    set: (atom: Atom.Writable<unknown, unknown>, value: unknown) =>
      mocks.registry().set(atom, value),
  },
}));
vi.mock("../../state/entities", () => ({
  useProjects: mocks.projects,
  useThreadShells: () => [],
  useEnvironmentServerConfig: () => mocks.serverConfig() ?? null,
  useServerConfigs: mocks.serverConfigs,
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { hostResources: vi.fn() } }));
vi.mock("../../state/preferences", () => ({
  // Read lazily: the module is imported before this file's atoms are created.
  get mobilePreferencesAtom() {
    return preferencesAtom;
  },
  saveMobilePreferences: {},
}));
vi.mock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
  runAtomCommand: mocks.runAtomCommand,
}));
vi.mock("@t3tools/client-runtime/load-balancing", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/load-balancing")>()),
  pickBalancedProject: mocks.pickBalancedProject,
}));
vi.mock("../../state/vcs", () => ({
  vcsEnvironment: { status: mocks.status, listRefs: mocks.refs, readRefs: {} },
}));
vi.mock("../../state/filesystem", () => ({ filesystemEnvironment: {} }));
vi.mock("../../state/projects", () => ({
  projectEnvironment: { readFile: mocks.readFile, openScratch: {} },
}));
vi.mock("../../state/session", () => ({
  environmentSession: { sessionStateAtom: mocks.session },
  readEnvironmentScope: mocks.readScope,
}));
vi.mock("../../state/presentation", () => ({
  useEnvironmentConnection: mocks.presentation,
}));
vi.mock("../../state/orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("../../state/threads", () => ({ olderSettledThreads: {}, threadFamilies: {} }));
vi.mock("../../state/pull-requests", () => ({ composerPullRequests: {} }));
vi.mock("../../state/project-grouping", () => ({
  useMobileProjectGroupingSettings: () => ({ sidebarProjectGroupingMode: "none" }),
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => mocks.openScratch }));
vi.mock("../triage/usePrepareTriage", () => ({ usePrepareTriage: () => mocks.prepareTriage }));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useSavedRemoteConnections: () => ({
    savedConnectionsById: {
      one: { environmentLabel: "Laptop" },
      two: { environmentLabel: "Mini" },
    },
  }),
  useRemoteConnectionStatus: () => ({
    connectedEnvironments: ["one", "two"].map((environmentId) => ({
      environmentId,
      connectionState: "connected",
    })),
  }),
  setPendingConnectionError: vi.fn(),
}));
vi.mock("../../state/use-model-option-memory", () => ({
  rememberModelOptions: vi.fn(),
  withRememberedModelOptions: mocks.restoreModelOptions,
}));
vi.mock("../../state/use-composer-drafts", () => ({
  composerDraftsLoadedAtom: Atom.make(true),
  useComposerDraft: mocks.drafts,
  getComposerDraftSnapshot: mocks.snapshot,
  createNewTaskDraft: mocks.createDraft,
  retargetNewTaskDraft: mocks.retargetDraft,
  newWorktreeBase: () => null,
  updateComposerDraftSettings: mocks.writeSettings,
  setComposerDraftText: mocks.writeText,
  useStickyComposerModelSelection: () => null,
  isNewTaskDraftKey: (key: string) => key.startsWith("new-task:"),
  clearComposerDraft: vi.fn(),
  appendComposerDraftAttachments: vi.fn(),
  removeComposerDraftAttachment: vi.fn(),
  replaceComposerDraftAttachments: vi.fn(),
  setStickyComposerModelSelection: vi.fn(),
  setComposerDraftContext: vi.fn(),
  scheduleUnusedComposerAttachmentCleanup: vi.fn(),
  isComposerDraftEmpty: (draft: ComposerDraft) =>
    draft.text === "" && draft.attachments.length === 0,
}));

vi.mock("../../state/peerLinks", () => ({ useLinkedEnvironments: () => new Map() }));
vi.mock("../../state/project-has-threads", () => ({ useProjectHasThreads: () => false }));
vi.mock("../../state/workspace", () => ({
  useConnectionsReady: () => true,
  useWorkspaceEnvironments: () => [],
}));
vi.mock("../../state/shell", () => ({ useEnvironmentShellReadiness: () => ({}) }));
vi.mock("../../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../../lib/appState", () => ({
  subscribeAppActive: (onActive: () => void) => {
    mocks.appActive.add(onActive);
    return () => mocks.appActive.delete(onActive);
  },
}));
vi.mock("../../state/use-worktree-repository-choices", () => ({
  useWorktreeRepositoryChoices: () => mocks.repositoryChoices(),
}));

import { NewTaskFlowProvider, useNewTaskFlow } from "./new-task-flow-provider";

interface SavedPreferences {
  readonly newThreadAutoEnvironment?: boolean;
  readonly newThreadAutoExcludedEnvironments?: ReadonlyArray<EnvironmentId>;
}
const preferencesAtom = Atom.make<AsyncResult.AsyncResult<SavedPreferences>>(
  AsyncResult.success({}),
).pipe(Atom.keepAlive);

function project(environment: string, id: string): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environment),
    id: ProjectId.make(id),
    title: id,
    workspaceRoot: `/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "worktree",
    scripts: [],
    createdAt: "2026-10-26T00:00:00Z",
    updatedAt: "2026-10-26T00:00:00Z",
  };
}

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.appActive.clear();
  mocks.repositoryChoices.mockReturnValue({
    choices: [],
    tracksGitRepositories: false,
    refresh: mocks.refreshRepositoryChoices,
  });
  const registry = AtomRegistry.make();
  mocks.registry.mockReturnValue(registry);
  mocks.runAtomCommand.mockImplementation(
    async (target: AtomRegistry.AtomRegistry, _command: unknown, patch: SavedPreferences) => {
      const current = target.get(preferencesAtom);
      target.set(
        preferencesAtom,
        AsyncResult.success({ ...(AsyncResult.isSuccess(current) ? current.value : {}), ...patch }),
      );
    },
  );
  const projects = [project("one", "a"), project("one", "b"), project("two", "b")];
  mocks.projects.mockReturnValue(projects);
  mocks.presentation.mockReturnValue({
    isReady: true,
    connection: { phase: "connected", error: null },
  });
  const events: string[] = [];
  let checkout = "main";
  let checkoutIsRepo = true;
  let holdStatus = false;
  const emitters = new Map<string, (branch: string, isRepo?: boolean) => void>();
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
      followStream: (_environmentId, source) => source,
    } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
  );
  const status = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "test:new-task-status",
    idleTtlMs: 10_000,
    subscribe: ({ cwd }: { cwd: string }) =>
      Stream.callback<{ refName: string; isRepo: boolean }>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            events.push(`start:${cwd}`);
            const emit = (refName: string, isRepo = true) =>
              void Queue.offerUnsafe(queue, { refName, isRepo });
            emitters.set(cwd, emit);
            if (!holdStatus) emit(checkout, checkoutIsRepo);
          }),
          () => Effect.sync(() => void events.push(`stop:${cwd}`)),
        ),
      ),
  });
  mocks.status.mockImplementation(status);
  const refs = Atom.family((key: string) =>
    Atom.make(() => {
      const [, cwd] = JSON.parse(key) as [string, string];
      const result: VcsListRefsResult = {
        refs: [{ name: "main", current: true, isDefault: true, worktreePath: cwd }],
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: 1,
      };
      return AsyncResult.success(result);
    }).pipe(Atom.keepAlive),
  );
  mocks.refs.mockImplementation(({ environmentId, input }) =>
    refs(JSON.stringify([environmentId, input.cwd])),
  );
  const session = Atom.make(
    AsyncResult.success({ authenticated: true, scopes: [AuthFilesystemReadScope] }),
  );
  mocks.session.mockReturnValue(session);
  mocks.readScope.mockReturnValue(true);
  mocks.serverConfigs.mockReturnValue(new Map());
  const file = Atom.make(AsyncResult.success({ exists: true, contents: "{}" }));
  mocks.readFile.mockReturnValue(file);

  const empty: ComposerDraft = { text: "", attachments: [] };
  const drafts = Atom.make<Record<string, ComposerDraft>>({}).pipe(Atom.keepAlive);
  const snapshot = (key: string | null): ComposerDraft =>
    (key === null ? undefined : registry.get(drafts)[key]) ?? empty;
  const write = (key: string, patch: Partial<ComposerDraft>) =>
    registry.set(drafts, { ...registry.get(drafts), [key]: { ...snapshot(key), ...patch } });
  mocks.drafts.mockImplementation((key: string | null) => {
    const all = useAtomValue(drafts);
    return (key === null ? undefined : all[key]) ?? empty;
  });
  mocks.snapshot.mockImplementation(snapshot);
  mocks.createDraft.mockImplementation((target) => {
    const key = `new-task:${Object.keys(registry.get(drafts)).length}`;
    write(key, { project: target });
    return key;
  });
  mocks.retargetDraft.mockImplementation((key, target) =>
    write(key, { project: target, workspaceSelection: undefined }),
  );
  mocks.writeSettings.mockImplementation(write);
  mocks.writeText.mockImplementation((key, text) => write(key, { text }));
  let current: ReturnType<typeof useNewTaskFlow>;
  function Probe(props: { readonly pickOnMount?: EnvironmentProject }) {
    const value = useNewTaskFlow();
    useLayoutEffect(() => {
      current = value;
    });
    // Mirrors the draft screen applying its route project on mount, before the provider's effects run.
    useEffect(() => {
      if (props.pickOnMount) value.setProject(props.pickOnMount);
    }, []);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  return {
    projects,
    events,
    checkout(branch: string, isRepo = true) {
      checkout = branch;
      checkoutIsRepo = isRepo;
    },
    holdStatus() {
      holdStatus = true;
    },
    offline() {
      mocks.presentation.mockReturnValue({
        isReady: true,
        connection: { phase: "offline", error: null },
      });
      holdStatus = true;
    },
    snapshot,
    registry,
    clearWorkspace(key: string) {
      act(() => write(key, { workspaceSelection: undefined }));
    },
    get current() {
      return current;
    },
    async render(active: boolean, pickOnMount?: EnvironmentProject, routeDraftId?: string) {
      await act(async () =>
        root.render(
          <RegistryContext.Provider value={registry}>
            <NewTaskFlowProvider active={active} flowKey="test-flow" routeDraftId={routeDraftId}>
              <Probe pickOnMount={pickOnMount} />
            </NewTaskFlowProvider>
          </RegistryContext.Provider>,
        ),
      );
      // The draft screen applies a project whenever it shows without a draft.
      if (active && current.draftKey === null) {
        await act(async () => current.setProject(projects[0]!));
      }
    },
    async emit(cwd: string, branch: string, isRepo = true) {
      await act(async () => emitters.get(cwd)!(branch, isRepo));
    },
    async expireIdle() {
      await act(async () => vi.advanceTimersByTime(11_000));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      registry.dispose();
      vi.useRealTimers();
    },
  };
}

it("keeps the draft on a project the screen picks as it mounts", async () => {
  using screen = setup();
  await screen.render(true, screen.projects[2]);
  expect(screen.current.selectedProject).toEqual(screen.projects[2]);
  expect(screen.snapshot(screen.current.draftKey).project).toEqual({
    environmentId: "two",
    projectId: "b",
  });
});

it.each(["new", "saved"])("blocks a %s draft after its project is removed", async (source) => {
  using screen = setup();
  mocks.serverConfig.mockReturnValue({
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
      },
    ],
  });
  const originalProject = screen.projects[0]!;
  const project = screen.projects[1]!;
  const routeDraftId =
    source === "saved"
      ? mocks.createDraft({
          environmentId: originalProject.environmentId,
          projectId: originalProject.id,
        })
      : undefined;
  await screen.render(true, source === "new" ? originalProject : undefined, routeDraftId);
  const draftId = screen.current.draftKey!;
  const text = "Update the billing logic in this repository";
  act(() =>
    mocks.writeSettings(draftId, {
      text,
      modelSelection: { instanceId: "codex", model: "test-model" },
      workspaceSelection: { mode: "local", branch: "main", worktreePath: null },
    }),
  );
  expect(screen.current.selectedProject).toEqual(originalProject);
  act(() => screen.current.setProject(project));
  expect(screen.current.selectedProject).toEqual(project);
  const metadata = {
    commandId: "command-1",
    messageId: "message-1",
    threadId: "thread-1",
    createdAt: "2026-10-26T00:00:00Z",
  };
  expect(screen.current.buildPendingTaskMessage(metadata)?.creation?.projectId).toBe(project.id);

  mocks.projects.mockReturnValue(screen.projects.filter((candidate) => candidate !== project));
  await screen.render(true, undefined, routeDraftId);

  expect(screen.snapshot(draftId).project).toEqual({
    environmentId: project.environmentId,
    projectId: project.id,
  });
  expect(screen.current.buildPendingTaskMessage(metadata)).toBeNull();
  expect(screen.current.selectedProject).toBeNull();
  expect(screen.current.unopenableRouteDraft).toEqual({
    flowKey: "test-flow",
    kind: "pickProject",
    draftId,
  });
  expect(screen.current.prompt).toBe(text);

  await act(async () => screen.current.switchEnvironment(EnvironmentId.make("two")));
  expect(screen.current.selectedProject).toBeNull();
  act(() => screen.current.setProject(originalProject));
  expect(screen.current.draftKey).toBe(draftId);
  expect(screen.current.unopenableRouteDraft).toBeNull();
  expect(screen.current.buildPendingTaskMessage(metadata)).toMatchObject({
    text,
    creation: { projectId: originalProject.id },
  });
});

it("keeps the first line's indentation in a multiline first message", async () => {
  using screen = setup();
  mocks.serverConfig.mockReturnValue({
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
      },
    ],
  });
  const project = screen.projects[0]!;
  const draftId = mocks.createDraft({
    environmentId: project.environmentId,
    projectId: project.id,
  });
  mocks.writeSettings(draftId, {
    text: '\n    if ready:\n        print("go")\n',
    modelSelection: { instanceId: "codex", model: "test-model" },
    workspaceSelection: { mode: "local", branch: "main", worktreePath: null },
  });
  await screen.render(true, undefined, draftId);

  const message = screen.current.buildPendingTaskMessage({
    commandId: "command-1",
    messageId: "message-1",
    threadId: "thread-1",
    createdAt: "2026-10-26T00:00:00Z",
  });
  expect(message?.text).toBe('    if ready:\n        print("go")');
});

it("owns a status stream only while the draft is active, retaining draft choices on reopen", async () => {
  using screen = setup();
  await screen.render(false);
  expect(screen.current.selectedProject).toEqual(screen.projects[0]);
  expect.soft([...screen.events]).toEqual([]);
  expect(mocks.createDraft).not.toHaveBeenCalled();

  await screen.render(true);
  expect(screen.events).toEqual(["start:/a"]);
  const draftKey = screen.current.draftKey!;
  act(() => screen.current.setPrompt("keep this draft"));

  await act(async () => screen.current.setProject(screen.projects[1]!));
  expect(screen.current.prompt).toBe("keep this draft");
  expect(screen.current.draftKey).toBe(draftKey);
  expect(screen.events).toEqual(["start:/a", "start:/b"]);
  await act(async () => screen.current.selectEnvironment(EnvironmentId.make("two")));
  expect(screen.current.selectedProject).toEqual(screen.projects[2]);
  expect(screen.snapshot(draftKey).project).toEqual({
    environmentId: "two",
    projectId: "b",
  });
  expect(screen.events).toEqual(["start:/a", "start:/b", "start:/b"]);
  // A late old-project result cannot replace the current environment's checkout.
  await screen.emit("/a", "stale-branch");
  expect(screen.current.currentCheckoutBranchName).toBe("main");
  expect(screen.snapshot(draftKey).workspaceSelection).toBeUndefined();
  act(() => screen.current.setWorkspaceMode("worktree"));
  act(() =>
    screen.current.selectBranch({
      name: "feature",
      current: false,
      isDefault: false,
      worktreePath: null,
    }),
  );
  act(() => screen.current.setStartFromOrigin(true));
  const chosenWorkspace = screen.snapshot(draftKey).workspaceSelection;
  expect(chosenWorkspace).toEqual({
    mode: "worktree",
    branch: "feature",
    worktreePath: null,
    startFromOrigin: true,
  });

  await screen.render(false);
  const settingsWrites = mocks.writeSettings.mock.calls.length;
  await screen.expireIdle();
  expect.soft(screen.events.filter((event) => event.startsWith("stop:"))).toHaveLength(3);
  expect(mocks.writeSettings).toHaveBeenCalledTimes(settingsWrites);
  expect(screen.snapshot(draftKey).workspaceSelection).toEqual(chosenWorkspace);
  expect(screen.current.prompt).toBe("keep this draft");

  screen.checkout("updated-checkout");
  await screen.render(true);
  expect.soft(screen.events.filter((event) => event.startsWith("start:"))).toHaveLength(4);
  expect.soft(screen.current.currentCheckoutBranchName).toBe("updated-checkout");
  expect(screen.current.prompt).toBe("keep this draft");
  expect(screen.snapshot(draftKey).workspaceSelection).toEqual(chosenWorkspace);
});

it("saves the effort chosen in the picker over the previously remembered effort", async () => {
  using screen = setup();
  mocks.serverConfig.mockReturnValue({
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
      },
    ],
  });
  await screen.render(true);
  const options = [{ id: "reasoningEffort", value: "high" }];
  const selection = { instanceId: "codex", model: "test-model" };
  mocks.restoreModelOptions.mockReturnValueOnce({
    ...selection,
    options: [{ id: "reasoningEffort", value: "low" }],
  });
  act(() => screen.current.setSelectedModelKey("codex:test-model", options));
  expect(screen.snapshot(screen.current.draftKey).modelSelection).toEqual({
    ...selection,
    options,
  });
});

const codexConfig = {
  settings: DEFAULT_SERVER_SETTINGS,
  providers: [
    {
      instanceId: "codex",
      driver: "codex",
      displayName: "Codex",
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models: [{ slug: "test-model", name: "Test Model", isCustom: false, capabilities: null }],
    },
  ],
};
const sharedRepository = {
  canonicalKey: "github.com/acme/repo",
  rootPath: "/b",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/acme/repo.git",
  },
};
const autoMetadata = {
  commandId: "command-1",
  messageId: "message-1",
  threadId: "thread-1",
  createdAt: "2026-10-26T00:00:00Z",
};

/** Project "b" is checked out on machines "one" and "two", so Auto can choose between them. */
async function renderSharedDraft(screen: ReturnType<typeof setup>, preferences: SavedPreferences) {
  mocks.serverConfig.mockReturnValue(codexConfig);
  const projects = screen.projects.map((candidate) =>
    candidate.id === "b" ? { ...candidate, repositoryIdentity: sharedRepository } : candidate,
  );
  mocks.projects.mockReturnValue(projects);
  screen.registry.set(preferencesAtom, AsyncResult.success(preferences));
  const draftId = mocks.createDraft({
    environmentId: projects[1]!.environmentId,
    projectId: projects[1]!.id,
  });
  mocks.writeSettings(draftId, {
    text: "Fix the flaky test",
    modelSelection: { instanceId: "codex", model: "test-model" },
    workspaceSelection: { mode: "local", branch: "main", worktreePath: null },
  });
  await screen.render(true, undefined, draftId);
  return projects;
}

const savedAuto = (screen: ReturnType<typeof setup>) => {
  const preferences = screen.registry.get(preferencesAtom);
  return AsyncResult.isSuccess(preferences) ? preferences.value.newThreadAutoEnvironment : null;
};

it("keeps a draft on Auto, remembering it, until a machine is picked by hand", async () => {
  using screen = setup();
  await renderSharedDraft(screen, {});
  expect(screen.current.autoEnvironmentSelected).toBe(false);

  act(() => screen.current.selectAutoEnvironment());
  expect(screen.current.autoEnvironmentSelected).toBe(true);
  expect(savedAuto(screen)).toBe(true);
  expect(screen.current.selectedEnvironmentId).toBe("one");
  expect(mocks.pickBalancedProject).not.toHaveBeenCalled();

  // Picking the machine the draft already shows still leaves Auto.
  await act(async () => void (await screen.current.chooseEnvironment(EnvironmentId.make("one"))));
  expect(screen.current.autoEnvironmentSelected).toBe(false);
  expect(savedAuto(screen)).toBe(false);
});

it("offers and picks only open checkouts when a machine is chosen by hand", async () => {
  using screen = setup();
  const [, own, open] = await renderSharedDraft(screen, {});
  const archivedAt = "2026-12-01T00:00:00.000Z";
  const offered = async (...projects: ReadonlyArray<EnvironmentProject>) => {
    mocks.projects.mockReturnValue(projects);
    await screen.render(true, undefined, screen.current.draftKey!);
    return screen.current.environments.map((environment) => environment.environmentId);
  };
  expect(await offered(own!, { ...open!, archivedAt })).toEqual(["one"]);
  // A draft opened on an archived project keeps its own machine.
  expect(await offered({ ...own!, archivedAt }, open!)).toEqual(["one", "two"]);

  await offered(own!, { ...open!, id: ProjectId.make("old"), archivedAt }, open!);
  await act(async () => void (await screen.current.chooseEnvironment(open!.environmentId)));
  expect(screen.current.selectedProject).toBe(open);
});

it("offers Auto only while another machine is left to it", async () => {
  using screen = setup();
  const [one, two] = [EnvironmentId.make("one"), EnvironmentId.make("two")];
  await renderSharedDraft(screen, {
    newThreadAutoEnvironment: true,
    newThreadAutoExcludedEnvironments: [two],
  });
  expect(screen.current.pickAutoEnvironment).toBeNull();
  expect(screen.current.autoEnvironmentSelected).toBe(false);

  act(() =>
    screen.registry.set(
      preferencesAtom,
      AsyncResult.success({
        newThreadAutoEnvironment: true,
        newThreadAutoExcludedEnvironments: [one],
      }),
    ),
  );
  expect(screen.current.autoEnvironmentSelected).toBe(true);

  // Never auto as the machine has it, which this phone's own list does not say.
  mocks.serverConfigs.mockReturnValue(new Map([[two, { settings: { neverAuto: true } }]]));
  await screen.render(true, undefined, screen.current.draftKey!);
  expect(screen.current.pickAutoEnvironment).toBeNull();
  expect(screen.current.autoEnvironmentSelected).toBe(false);
});

it("never offers Auto a machine this phone may only view", async () => {
  using screen = setup();
  await renderSharedDraft(screen, { newThreadAutoEnvironment: true });
  mocks.readScope.mockImplementation(
    (id: string, scope: string) => scope === AuthOrchestrationOperateScope && id !== "two",
  );
  mocks.pickBalancedProject.mockResolvedValue(null);
  await act(() => screen.current.resolveAutoTarget());
  expect(mocks.pickBalancedProject.mock.calls.map(([input]) => input.connected)).toEqual([
    new Set(["one"]),
  ]);
});

it("sends an Auto worktree only from a base branch its machine confirmed", async () => {
  using screen = setup();
  const projects = await renderSharedDraft(screen, { newThreadAutoEnvironment: true });
  act(() =>
    mocks.writeSettings(screen.current.draftKey, {
      workspaceSelection: { mode: "worktree", branch: "feature", worktreePath: null },
    }),
  );
  mocks.pickBalancedProject.mockResolvedValue(projects[2]);
  const resolve = () => act(() => screen.current.resolveAutoTarget());
  const listing = (...names: ReadonlyArray<string>) =>
    AsyncResult.success({
      refs: names.map((name) => ({ name, current: name === "wip", isDefault: name === "main" })),
      nextCursor: null,
    });

  mocks.runAtomCommand.mockResolvedValueOnce(AsyncResult.initial());
  expect.soft(await resolve()).toEqual({ project: projects[2], unconfirmedBranch: "feature" });

  mocks.runAtomCommand.mockResolvedValueOnce(listing("feature"));
  expect.soft(await resolve()).toEqual({ project: projects[2], branch: "feature" });

  // It lacks the branch, so its default branch stands in, or its checkout when none is marked.
  mocks.runAtomCommand
    .mockResolvedValueOnce(listing())
    .mockResolvedValueOnce(listing("wip", "main"));
  expect.soft(await resolve()).toEqual({ project: projects[2], branch: "main" });
  mocks.runAtomCommand.mockResolvedValueOnce(listing()).mockResolvedValueOnce(listing("wip"));
  expect.soft(await resolve()).toEqual({ project: projects[2], branch: "wip" });

  // Its project folder is gone, so Auto goes on to the next machine.
  mocks.pickBalancedProject.mockImplementation(
    async ({ excluded }: { excluded: ReadonlySet<EnvironmentId> }) =>
      [projects[2]!, projects[1]!].find((copy) => !excluded.has(copy.environmentId)) ?? null,
  );
  mocks.runAtomCommand.mockResolvedValueOnce(listing()).mockResolvedValueOnce(listing());
  expect.soft(await resolve()).toEqual({ project: projects[1], branch: "feature" });
});

it("starts a new draft on Auto and sends it to the machine Auto picks, staying on Auto", async () => {
  using screen = setup();
  const projects = await renderSharedDraft(screen, { newThreadAutoEnvironment: true });
  expect(screen.current.autoEnvironmentSelected).toBe(true);

  mocks.pickBalancedProject.mockResolvedValue(projects[2]);
  let target: Awaited<ReturnType<typeof screen.current.resolveAutoTarget>> = null;
  await act(async () => {
    target = await screen.current.resolveAutoTarget();
  });
  // The other machine takes its own checkout, not this one's branch.
  expect(target).toEqual({ project: projects[2], branch: null });
  if (target === null || !("branch" in target)) throw new Error("No confirmed target");
  const message = screen.current.buildPendingTaskMessage(autoMetadata, {
    currentCheckoutBranch: "main",
    autoTarget: target,
  });
  expect(message?.environmentId).toBe("two");
  expect(message?.creation).toMatchObject({ projectId: "b", projectCwd: "/b", branch: null });
  expect(savedAuto(screen)).toBe(true);
  expect(mocks.runAtomCommand).not.toHaveBeenCalled();

  // Switching to a project Auto cannot serve runs on its own machine without forgetting Auto.
  await act(async () => screen.current.setProject(screen.projects[0]!));
  expect(screen.current.pickAutoEnvironment).toBeNull();
  expect(screen.current.autoEnvironmentSelected).toBe(false);
  expect(savedAuto(screen)).toBe(true);
  expect(mocks.runAtomCommand).not.toHaveBeenCalled();
});
