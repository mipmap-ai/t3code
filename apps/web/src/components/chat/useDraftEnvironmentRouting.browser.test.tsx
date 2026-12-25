import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import * as Option from "effect/Option";
import type { VcsListRefsInput, VcsRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import type { EnvironmentPresentation } from "../../state/environments";
import type { ProjectReadFileResult, ServerConfig, ServerProvider } from "@t3tools/contracts";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { createModelSelection } from "@t3tools/shared/model";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useDraftEnvironmentRouting } from "./useDraftEnvironmentRouting";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { draftFanoutSelectionsAtom } from "./chatViewSend";
import { toastManager } from "../ui/toast";
import { watchComposerSendEdits } from "./preparingComposerImages";

const resources = vi.hoisted(() => ({
  projects: [] as EnvironmentProject[],
  openScratchProject: vi.fn<(id: EnvironmentId) => Promise<EnvironmentProject | null>>(),
  reportScratchFailure: vi.fn<() => Promise<void>>(),
  refs: [] as VcsRef[],
  refsEnvironment: "machine-b",
  listRefs: vi.fn(),
  beforeRefs: vi.fn<() => Promise<void>>(),
  projectListeners: new Set<(projects: readonly EnvironmentProject[]) => void>(),
  getProjectFileQueryAtom:
    vi.fn<
      (
        environmentId: EnvironmentId,
        root: string,
      ) => Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, never>>
    >(),
  pickedEnvironmentId: null as EnvironmentId | null,
  refreshSelection: vi.fn<(ids: readonly EnvironmentId[]) => Promise<EnvironmentId | null>>(),
  links: new Map<EnvironmentId, ReadonlyMap<EnvironmentId, string>>(),
}));
// The machines each environment links to, as the composer's send guard reads them.
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: (environmentId: EnvironmentId | null) =>
    (environmentId && resources.links.get(environmentId)) || new Map(),
}));
vi.mock("../../hooks/useLoadBalancedEnvironment", () => ({
  // The preferred machine while it is a candidate, else the first one left.
  useLoadBalancedEnvironment: (ids: readonly EnvironmentId[]) => ({
    pending: false,
    failed: false,
    environmentId:
      resources.pickedEnvironmentId === null || ids.includes(resources.pickedEnvironmentId)
        ? resources.pickedEnvironmentId
        : (ids[0] ?? null),
    refresh: () => {},
    refreshSelection: resources.refreshSelection,
  }),
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => resources.projects,
  readProjects: () => resources.projects,
  subscribeProjects: (listener: (projects: readonly EnvironmentProject[]) => void) => {
    resources.projectListeners.add(listener);
    return () => resources.projectListeners.delete(listener);
  },
  readThreadShells: () => [],
  readProject: (ref: { environmentId: EnvironmentId; projectId: ProjectId }) =>
    resources.projects.find(
      (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
    ) ?? null,
}));
vi.mock("../../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    openScratchProject: resources.openScratchProject,
    tryOpenScratchProject: async (id: EnvironmentId) => {
      const project = await resources.openScratchProject(id);
      return project ? { project } : { project, reportFailure: resources.reportScratchFailure };
    },
  }),
}));

vi.mock(import("../../state/vcs"), async (original) => {
  const { vcsEnvironment } = await original();
  const Effect = await import("effect/Effect");
  return {
    vcsEnvironment: {
      ...vcsEnvironment,
      listRefs: resources.listRefs,
      readRefs: {
        ...vcsEnvironment.readRefs,
        run: (
          _registry,
          {
            environmentId,
            input,
          }: {
            environmentId: EnvironmentId;
            input: VcsListRefsInput;
          },
        ) =>
          Effect.promise(async () => {
            await resources.beforeRefs();
            const refs =
              environmentId === resources.refsEnvironment
                ? resources.refs.filter((ref) => {
                    if (
                      !input.includeMatchingRemoteRefs &&
                      ref.isRemote &&
                      resources.refs.some(
                        (local) => !local.isRemote && ref.name === `origin/${local.name}`,
                      )
                    )
                      return false;
                    return !input.query || ref.name.includes(input.query);
                  })
                : [];
            return {
              refs,
              isRepo: true,
              hasPrimaryRemote: false,
              nextCursor: null,
              totalCount: refs.length,
            };
          }),
      },
    },
  };
});
vi.mock(import("../files/projectFilesQueryState"), async (original) => ({
  ...(await original()),
  getProjectFileQueryAtom: resources.getProjectFileQueryAtom,
}));

function projectFileResult(contents: string) {
  return AsyncResult.success<ProjectReadFileResult>({
    relativePath: "t3.json",
    byteLength: new TextEncoder().encode(contents).byteLength,
    contents,
    truncated: false,
  });
}

function projectFileAtom(contents: string) {
  return Atom.make(projectFileResult(contents));
}

function holdProjectFile() {
  const pending = Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(
    AsyncResult.initial(),
  );
  resources.getProjectFileQueryAtom.mockReturnValue(pending);
  return (contents: string) => appAtomRegistry.set(pending, projectFileResult(contents));
}

function setup() {
  resources.refreshSelection.mockReset();
  resources.listRefs.mockReset();
  resources.openScratchProject.mockReset();
  resources.reportScratchFailure.mockReset();
  resources.getProjectFileQueryAtom.mockReset().mockReturnValue(projectFileAtom("{}"));
  resources.refs = [];
  resources.refsEnvironment = "machine-b";
  resources.beforeRefs.mockReset().mockResolvedValue(undefined);
  resources.projects = [];
  resources.projectListeners.clear();
  resources.links.clear();
  resources.pickedEnvironmentId = null;
  const a = EnvironmentId.make("machine-a");
  const b = EnvironmentId.make("machine-b");
  const draftId = DraftId.make("fresh-routing-draft");
  const projectId = ProjectId.make("project");
  const store = useComposerDraftStore.getState();
  store.clearDraftThread(draftId);
  store.setProjectDraftThreadId(scopeProjectRef(a, projectId), draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  store.setPrompt(draftId, "Keep this prompt");
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
    version: null,
    checkedAt: "2026-11-10T01:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
  };
  const input: Parameters<typeof useDraftEnvironmentRouting>[0] = {
    draftId,
    draftThread: store.getDraftSession(draftId),
    envLocked: false,
    automaticEnvironment: true,
    logicalProjectEnvironments: [a, b].map((environmentId) => ({
      environmentId,
      projectId,
      label: environmentId,
      isPrimary: environmentId === a,
      machine: "desktop",
    })),
    environmentById: new Map(
      [a, b].map((id): [EnvironmentId, EnvironmentPresentation] => [
        id,
        {
          environmentId: id,
          label: id,
          displayUrl: null,
          relayManaged: false,
          pinned: false,
          entry: {
            target: new PrimaryConnectionTarget({
              environmentId: id,
              label: id,
              httpBaseUrl: "http://localhost:3000",
              wsBaseUrl: "ws://localhost:3000",
            }),
            profile: Option.none(),
            enabled: true,
          },
          connection: { phase: "connected", error: null, traceId: null },
          refusedRouteIds: [],
          serverConfig: null,
        },
      ]),
    ),
    providersByEnvironment: new Map([a, b].map((id) => [id, [provider]])),
    excludedEnvironmentIds: [],
    rememberedEnvironmentId: null,
    referencedThreadContexts: [],
    activeProviderInstanceId: provider.instanceId,
    selectedProvider: provider.driver,
    modelSources: {
      providers: [provider],
      requestedInstanceId: provider.instanceId,
      threadModelSelection: null,
      projectModelSelection: null,
      settings: DEFAULT_UNIFIED_SETTINGS,
    },
    composerHasAttachments: false,
    activeProjectKey: "project",
    activeProjectIsScratch: false,
    projectGroupingSettings: DEFAULT_UNIFIED_SETTINGS,
    sendInFlightRef: { current: false },
  };
  resources.refreshSelection.mockImplementation(async (ids) => (ids.includes(b) ? b : null));
  return { a, b, draftId, input, store };
}

function withOfflineMachine(
  input: Parameters<typeof useDraftEnvironmentRouting>[0],
  id: EnvironmentId,
) {
  const environmentById = new Map(input.environmentById);
  const machine = environmentById.get(id)!;
  environmentById.set(id, { ...machine, connection: { ...machine.connection, phase: "offline" } });
  return { ...input, environmentById };
}

it("moves an automatic draft off the preferred machine when it goes offline", async () => {
  const { a, b, draftId, input, store } = setup();
  resources.pickedEnvironmentId = a;
  await using screen = await render(<Harness input={input} />);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
  await screen.rerender(<Harness input={withOfflineMachine(input, a)} />);
  expect(store.getDraftSession(draftId)).toMatchObject({
    environmentId: b,
    environmentSelection: "auto",
    loadBalancedEnvironmentId: b,
  });
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
});

interface HarnessProps {
  input: Parameters<typeof useDraftEnvironmentRouting>[0];
  onPrepared?: (ready: boolean | "changed" | null) => void;
}

function Harness(props: HarnessProps) {
  return (
    <AppAtomRegistryProvider>
      <RoutingProbe {...props} />
    </AppAtomRegistryProvider>
  );
}

function RoutingProbe({ input, onPrepared }: HarnessProps) {
  const routing = useDraftEnvironmentRouting(input);
  const draft = useComposerDraftStore((state) => state.getDraftSession(input.draftId!));
  const selections = useAtomValue(
    draftFanoutSelectionsAtom(
      scopedThreadKey(scopeThreadRef(draft!.environmentId, draft!.threadId)),
    ),
  );
  return (
    <>
      <output>
        {selections?.map((selection) => selection.model).join(", ") ?? "single model"}
      </output>
      {input.logicalProjectEnvironments.map(({ environmentId }) => (
        <button
          key={environmentId}
          onClick={() => routing.onEnvironmentChangeStable(environmentId)}
        >
          Switch to {environmentId}
        </button>
      ))}
      <span>{draft?.environmentId}</span>
      <button onClick={routing.onAutoEnvironmentStable}>Auto balance</button>
      <button
        disabled={routing.isEnvironmentChanging}
        onClick={async () => {
          const readEdits = watchComposerSendEdits(input.draftId!);
          const ready = await routing.refreshBeforeSend(true, readEdits);
          readEdits();
          onPrepared?.(ready);
        }}
      >
        Send
      </button>
    </>
  );
}

it.each([
  { picked: null, base: "trunk", auto: false, expected: true },
  { picked: "trunk", base: "trunk", auto: false, expected: true },
  { picked: "chosen", base: "trunk", auto: false, expected: "changed" },
  { picked: "chosen", base: "trunk", auto: true, expected: "changed" },
  { picked: "chosen", base: null, auto: false, expected: true },
  { picked: "chosen", base: null, auto: true, expected: true },
])(
  "checks a concurrent pick of $picked against base $base (auto: $auto)",
  async ({ picked, base, auto, expected }) => {
    const { a, draftId, input, store } = fanoutSetup();
    store.setDraftThreadContext(draftId, {
      branch: null,
      environmentSelection: auto ? "auto" : "manual",
    });
    const page = Atom.make<AsyncResult.AsyncResult<{ refs: VcsRef[] }>>(AsyncResult.initial());
    resources.listRefs.mockReturnValue(page);
    const prepared = vi.fn();
    const props = {
      ...input,
      automaticEnvironment: false,
      draftThread: store.getDraftSession(draftId),
    };
    await using screen = await render(<Harness input={props} onPrepared={prepared} />);
    await screen.getByRole("button", { name: "Send" }).click();
    expect(prepared).not.toHaveBeenCalled();
    if (picked) await act(async () => store.setDraftThreadContext(draftId, { branch: picked }));
    resources.pickedEnvironmentId = a;
    await screen.rerender(<Harness input={{ ...props }} onPrepared={prepared} />);
    await act(async () =>
      appAtomRegistry.set(
        page,
        AsyncResult.success({
          refs: base ? [{ name: base, current: true, isDefault: true, worktreePath: null }] : [],
        }),
      ),
    );
    await vi.waitFor(() => expect(prepared).toHaveBeenCalledWith(expected));
    expect(store.getDraftSession(draftId)).toMatchObject({
      branch: picked ?? base,
      environmentId: a,
      environmentSelection: "manual",
    });
    expect(resources.refreshSelection).not.toHaveBeenCalled();
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
  },
);

it("keeps a base picked before the draft rerenders", async () => {
  const { draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, { branch: null });
  const props = {
    ...input,
    automaticEnvironment: false,
    draftThread: store.getDraftSession(draftId),
  };
  const prepared = vi.fn();
  await using screen = await render(<Harness input={props} onPrepared={prepared} />);
  await act(async () => store.setDraftThreadContext(draftId, { branch: "chosen" }));
  await screen.getByRole("button", { name: "Send" }).click();
  expect(prepared).toHaveBeenCalledWith(null);
  expect(store.getDraftSession(draftId)?.branch).toBe("chosen");
});

it("refreshes a stored automatic choice before sending an unsent draft", async () => {
  const { a, b, draftId, input, store } = fanoutSetup();
  resources.refs = [{ name: "main", current: true, isDefault: true, worktreePath: null }];
  const selections = ["model-a", "model-b"].map((model) =>
    createModelSelection(ProviderInstanceId.make("codex"), model),
  );
  const threadId = input.draftThread!.threadId;
  const destinationSelections = draftFanoutSelectionsAtom(
    scopedThreadKey(scopeThreadRef(b, threadId)),
  );
  appAtomRegistry.set(destinationSelections, null);
  appAtomRegistry.set(
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(a, threadId))),
    selections,
  );
  store.setDraftThreadContext(draftId, {
    branch: "main",
    envMode: "worktree",
    workspaceExplicit: true,
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  await using screen = await render(
    <Harness input={{ ...input, draftThread: store.getDraftSession(draftId) }} />,
  );
  await expect.element(screen.getByText(a)).toBeInTheDocument();
  await screen.getByRole("button", { name: "Send" }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(resources.refreshSelection).toHaveBeenCalledWith([a, b]);
  expect(store.getDraftSession(draftId)).toMatchObject({
    loadBalancedEnvironmentId: b,
    branch: "main",
    envMode: "worktree",
  });
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
  expect(appAtomRegistry.get(destinationSelections)).toEqual(selections);
});

it.each(["manual", "promoted"] as const)("keeps the machine for %s drafts", async (kind) => {
  const { a, draftId, input, store } = setup();
  if (kind === "manual") store.setDraftThreadContext(draftId, { environmentSelection: "manual" });
  const guardedInput = {
    ...input,
    automaticEnvironment: kind !== "manual",
    draftThread:
      kind === "promoted"
        ? {
            ...input.draftThread!,
            promotedTo: { environmentId: a, threadId: input.draftThread!.threadId },
          }
        : input.draftThread,
  };
  await using screen = await render(<Harness input={withOfflineMachine(guardedInput, a)} />);
  await screen.getByRole("button", { name: "Send" }).click();
  expect(resources.refreshSelection).not.toHaveBeenCalled();
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
});

it("routes to a machine that reads the other attached threads through a link", async () => {
  const { a, b, draftId, input, store } = setup();
  resources.links.set(a, new Map([[b, "machine-b"]]));
  resources.refreshSelection.mockImplementation(async (ids) => ids[0] ?? null);
  const onPrepared = vi.fn<NonNullable<HarnessProps["onPrepared"]>>();
  const attached = {
    ...input,
    referencedThreadContexts: [
      threadContextRecord(scopeThreadRef(a, ThreadId.make("thread-on-a")), "On A"),
      threadContextRecord(scopeThreadRef(b, ThreadId.make("thread-on-b")), "On B"),
    ],
  };
  await using screen = await render(<Harness input={attached} onPrepared={onPrepared} />);
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalled());
  expect(resources.refreshSelection).toHaveBeenCalledWith([a]);
  expect(onPrepared).toHaveBeenCalledWith(true);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
});

function fanoutSetup() {
  const routing = setup();
  const { a, b, draftId, input, store } = routing;
  resources.projects = [a, b].map((environmentId) => ({
    environmentId,
    id: input.draftThread!.projectId,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-11-10T01:00:00.000Z",
    updatedAt: "2026-11-10T01:00:00.000Z",
  }));
  const threadId = input.draftThread!.threadId;
  const selectionsOn = (environmentId: EnvironmentId) =>
    draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
  const models = (...names: string[]) =>
    names.map((model) => createModelSelection(ProviderInstanceId.make("codex"), model));
  appAtomRegistry.set(selectionsOn(b), null);
  appAtomRegistry.set(selectionsOn(a), models("gpt-6.1-sol", "gpt-6.1-luna"));
  store.setDraftThreadContext(draftId, {
    environmentSelection: "manual",
    loadBalancedEnvironmentId: null,
    branch: "main",
    envMode: "worktree",
  });
  return { ...routing, selectionsOn, models };
}

it.each([
  { branch: "source-only", expected: "remote-base" },
  { branch: "shared", expected: "shared" },
])("sends on a usable destination worktree base from $branch", async ({ branch, expected }) => {
  const { a, b, draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, {
    envMode: "local",
    branch,
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
  });
  resources.refs = [
    { name: "remote-base", current: true, isDefault: true, worktreePath: null },
    { name: "shared", current: false, isDefault: false, worktreePath: null },
    { name: "release", current: false, isDefault: false, worktreePath: null },
    {
      name: "origin/release",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  const resolveFile = holdProjectFile();
  const onPrepared = vi.fn();
  await using screen = await render(
    <Harness
      input={{ ...input, draftThread: store.getDraftSession(draftId) }}
      onPrepared={onPrepared}
    />,
  );

  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(resources.getProjectFileQueryAtom).toHaveBeenCalled());
  expect(onPrepared).not.toHaveBeenCalled();
  await act(async () => resolveFile('{"defaultThreadEnvMode":"worktree"}'));
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalledWith(true));
  expect(store.getDraftSession(draftId)).toMatchObject({
    environmentId: b,
    envMode: "worktree",
    branch: expected,
  });
});

it("starts an untouched draft on the remembered machine once", async () => {
  const { a, b, draftId, input, store } = fanoutSetup();
  store.clearDraftThread(draftId);
  store.setProjectDraftThreadId(scopeProjectRef(a, ProjectId.make("project")), draftId);
  await using screen = await render(
    <Harness
      input={{
        ...input,
        automaticEnvironment: false,
        rememberedEnvironmentId: b,
        draftThread: store.getDraftSession(draftId),
      }}
    />,
  );
  await vi.waitFor(() =>
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: b,
      environmentSelection: "manual",
    }),
  );
  await expect.element(screen.getByText(b)).toBeInTheDocument();
});

it("keeps the selected models when the draft switches machine by hand", async () => {
  const { a, b, draftId, input, store, selectionsOn, models } = fanoutSetup();
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol, gpt-6.1-luna")).toBeInTheDocument();
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");

  // Changes made on the new machine come back with the draft.
  await act(async () => appAtomRegistry.set(selectionsOn(b), models("gpt-6.1-sol")));
  await screen.getByRole("button", { name: `Switch to ${a}` }).click();
  await expect.element(screen.getByText(a)).toBeInTheDocument();
  await expect.element(screen.getByText("gpt-6.1-sol", { exact: true })).toBeInTheDocument();
});

it.each([
  { name: "takes the destination default", explicit: false, remoteDefault: true, model: "luna" },
  { name: "keeps a model the user picked", explicit: true, remoteDefault: true, model: "sol" },
])("$name when the draft switches machine by hand", async ({ explicit, remoteDefault, model }) => {
  const { b, draftId, input, store } = fanoutSetup();
  const codex = ProviderInstanceId.make("codex");
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b && remoteDefault
      ? { ...project, defaultModelSelection: createModelSelection(codex, "luna") }
      : project,
  );
  store.setStickyModelSelection(createModelSelection(codex, "sol"));
  store.setModelSelection(draftId, createModelSelection(codex, "sol"), { explicit });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  const draft = store.getComposerDraft(draftId);
  expect(draft?.activeProvider).toBe(codex);
  expect(draft?.modelSelectionByProvider[codex]?.model).toBe(model);
  expect(draft?.modelSelectionExplicit === true).toBe(explicit);
});

it("takes the destination's default workspace when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  // The source's own default, never picked by the user.
  store.setDraftThreadContext(draftId, { envMode: "local", startFromOrigin: false });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe("worktree");
});

it("keeps a workspace the user picked when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) =>
    project.environmentId === b
      ? { ...project, defaultThreadEnvMode: "worktree" as const }
      : project,
  );
  // Picked by hand, even though it is also the source's default.
  store.setDraftThreadContext(draftId, {
    envMode: "local",
    startFromOrigin: false,
    workspaceExplicit: true,
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.envMode).toBe("local");
});

it("keeps a remote base the user picked when the draft switches machine by hand", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.refs = [
    { name: "main", current: true, isDefault: true, worktreePath: null },
    {
      name: "origin/release/next",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  // New worktree picked by hand, so the destination's default workspace does not apply.
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    workspaceExplicit: true,
    branch: "origin/release/next",
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.branch).toBe("origin/release/next");
});

it("takes the destination's default base when the picked one is missing there", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.refs = [{ name: "main", current: true, isDefault: true, worktreePath: null }];
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    workspaceExplicit: true,
    branch: "origin/release/next",
  });
  await using screen = await render(
    <Harness
      input={{ ...input, automaticEnvironment: false, draftThread: store.getDraftSession(draftId) }}
    />,
  );
  await screen.getByRole("button", { name: `Switch to ${b}` }).click();
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  expect(store.getDraftSession(draftId)?.branch).toBe("main");
});

it("keeps a remote base the user picked when the draft switches to Auto balance", async () => {
  const { draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, { envMode: "worktree", branch: "origin/release/next" });
  await using screen = await render(
    <Harness input={{ ...input, draftThread: store.getDraftSession(draftId) }} />,
  );
  await screen.getByRole("button", { name: "Auto balance" }).click();
  expect(store.getDraftSession(draftId)?.environmentSelection).toBe("explicit-auto");
  expect(store.getDraftSession(draftId)?.branch).toBe("origin/release/next");
});

it("keeps a remote base the user picked when Auto balance moves the draft to another machine", async () => {
  const { b, draftId, input, store } = fanoutSetup();
  resources.projects = resources.projects.map((project) => ({
    ...project,
    defaultThreadEnvMode: "worktree" as const,
  }));
  resources.refs = [
    { name: "main", current: true, isDefault: true, worktreePath: null },
    {
      name: "origin/release/next",
      isRemote: true,
      current: false,
      isDefault: false,
      worktreePath: null,
    },
  ];
  // Worktree mode is the project's default; only the base was picked by hand.
  store.setDraftThreadContext(draftId, {
    envMode: "worktree",
    branch: "origin/release/next",
    environmentSelection: "auto",
    loadBalancedEnvironmentId: null,
  });
  resources.pickedEnvironmentId = b;
  await using screen = await render(
    <Harness
      input={{
        ...input,
        draftThread: store.getDraftSession(draftId),
      }}
    />,
  );
  await expect.element(screen.getByText(b)).toBeInTheDocument();
  await expect
    .poll(() => store.getDraftSession(draftId))
    .toMatchObject({ environmentId: b, envMode: "worktree", branch: "origin/release/next" });
  // The destination's refs and default workspace settle after the move.
  await vi.waitFor(() => expect(resources.beforeRefs).toHaveBeenCalled());
  await act(async () => {});
  expect(store.getDraftSession(draftId)).toMatchObject({
    envMode: "worktree",
    branch: "origin/release/next",
  });
});

it("opens only the chosen machine's first scratch folder at send time", async () => {
  const { a, b, input, store, draftId } = fanoutSetup();
  const project = {
    ...resources.projects[1]!,
    id: ProjectId.make("new-scratch"),
    isScratch: true as const,
  };
  resources.openScratchProject.mockResolvedValue(project);
  store.setDraftThreadContext(draftId, {
    environmentSelection: "explicit-auto",
    loadBalancedEnvironmentId: null,
    envMode: "local",
    branch: null,
  });
  const onPrepared = vi.fn();
  await using screen = await render(
    <Harness
      onPrepared={onPrepared}
      input={{
        ...input,
        activeProjectIsScratch: true,
        draftThread: store.getDraftSession(draftId),
        logicalProjectEnvironments: input.logicalProjectEnvironments.map((option) =>
          option.environmentId === a ? option : { ...option, projectId: null },
        ),
      }}
    />,
  );
  expect(resources.openScratchProject).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalledWith(true));
  expect(resources.openScratchProject).toHaveBeenCalledWith(b);
  expect(store.getDraftSession(draftId)).toMatchObject({
    environmentId: b,
    projectId: project.id,
    envMode: "local",
    branch: null,
  });
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this prompt");
});

it.each<{
  readonly left: string;
  readonly excluded: readonly string[];
  readonly ready: boolean;
  readonly told: number;
}>([
  { left: "the draft's own machine", excluded: [], ready: true, told: 0 },
  { left: "no machine", excluded: ["machine-a"], ready: false, told: 1 },
])("goes on when a scratch folder will not open, with $left left", async (row) => {
  const { a, b, input, store, draftId } = fanoutSetup();
  resources.openScratchProject.mockResolvedValue(null);
  resources.refreshSelection.mockImplementation(
    async (ids) => [b, a].find((id) => ids.includes(id)) ?? null,
  );
  store.setDraftThreadContext(draftId, {
    environmentSelection: "explicit-auto",
    loadBalancedEnvironmentId: null,
    envMode: "local",
    branch: null,
  });
  const onPrepared = vi.fn();
  await using screen = await render(
    <Harness
      onPrepared={onPrepared}
      input={{
        ...input,
        activeProjectIsScratch: true,
        draftThread: store.getDraftSession(draftId),
        excludedEnvironmentIds: row.excluded.map((id) => EnvironmentId.make(id)),
        logicalProjectEnvironments: input.logicalProjectEnvironments.map((option) =>
          option.environmentId === a ? option : { ...option, projectId: null },
        ),
      }}
    />,
  );
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalledWith(row.ready));
  expect(resources.openScratchProject).toHaveBeenCalledExactlyOnceWith(b);
  expect(resources.reportScratchFailure).toHaveBeenCalledTimes(row.told);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
});

it("refreshes and assigns a machine on send even when loadBalancedEnvironmentId was still null", async () => {
  const { a, b, draftId, input, store } = fanoutSetup();
  store.setDraftThreadContext(draftId, {
    environmentSelection: "explicit-auto",
    loadBalancedEnvironmentId: null,
    envMode: "local",
    branch: null,
  });
  const onPrepared = vi.fn();
  await using screen = await render(
    <Harness
      input={{ ...input, draftThread: store.getDraftSession(draftId) }}
      onPrepared={onPrepared}
    />,
  );
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalledWith(true));
  expect(resources.refreshSelection).toHaveBeenCalledWith([a, b]);
  expect(store.getDraftSession(draftId)).toMatchObject({
    environmentId: b,
    loadBalancedEnvironmentId: b,
  });
});

function balancedSetup() {
  const routing = fanoutSetup();
  const { a, draftId, input, store } = routing;
  resources.refs = [{ name: "main", current: true, isDefault: true, worktreePath: null }];
  appAtomRegistry.set(routing.selectionsOn(a), null);
  store.setDraftThreadContext(draftId, {
    environmentSelection: "auto",
    loadBalancedEnvironmentId: a,
    workspaceExplicit: true,
  });
  return { ...routing, input: { ...input, draftThread: store.getDraftSession(draftId) } };
}

type RoutingInput = HarnessProps["input"];
const B = EnvironmentId.make("machine-b");
// As in ChatView, Auto balance needs a second machine.
const withoutMachineB = (input: RoutingInput): RoutingInput => ({
  ...input,
  automaticEnvironment: false,
  logicalProjectEnvironments: input.logicalProjectEnvironments.filter(
    ({ environmentId }) => environmentId !== B,
  ),
});
const neverAutoOnA = (input: RoutingInput): RoutingInput => ({
  ...input,
  excludedEnvironmentIds: [EnvironmentId.make("machine-a")],
});

it.each<{
  readonly change: string;
  readonly inputs: (input: RoutingInput) => readonly [before: RoutingInput, after: RoutingInput];
  readonly reading: "load" | "base branch";
  readonly prompt?: string;
  readonly ready: boolean | "changed";
  readonly machine: string;
}>([
  {
    change: "machine-b connects",
    inputs: (input) => [withOfflineMachine(input, B), input],
    reading: "load",
    ready: true,
    machine: "machine-b",
  },
  {
    change: "machine-b drops",
    inputs: (input) => [input, withOfflineMachine(input, B)],
    reading: "base branch",
    ready: true,
    machine: "machine-a",
  },
  {
    change: "only machine-a is left",
    inputs: (input) => [input, withoutMachineB(input)],
    reading: "load",
    ready: true,
    machine: "machine-a",
  },
  {
    change: "only machine-a is left, which is set to Never auto",
    inputs: (input) => [neverAutoOnA(input), withoutMachineB(neverAutoOnA(input))],
    reading: "load",
    ready: false,
    machine: "machine-a",
  },
  {
    change: "machine-b connects and the prompt is edited",
    inputs: (input) => [withOfflineMachine(input, B), input],
    reading: "load",
    prompt: "Another prompt",
    ready: "changed",
    machine: "machine-a",
  },
])("prepares a send as $ready when $change while the $reading is read", async (row) => {
  const { draftId, input, store } = balancedSetup();
  const [before, after] = row.inputs(input);
  const read = Promise.withResolvers<void>();
  const readingLoad = row.reading === "load";
  resources.refreshSelection.mockImplementation(async (ids) => {
    if (readingLoad) await read.promise;
    return ids.includes(B) ? B : (ids[0] ?? null);
  });
  if (!readingLoad) resources.beforeRefs.mockReturnValue(read.promise);
  using toast = vi.spyOn(toastManager, "add");
  const prepared = vi.fn();
  await using screen = await render(<Harness input={before} onPrepared={prepared} />);
  await screen.getByRole("button", { name: "Send" }).click();
  const held = readingLoad ? resources.refreshSelection : resources.beforeRefs;
  await vi.waitFor(() => expect(held).toHaveBeenCalled());
  await screen.rerender(<Harness input={after} onPrepared={prepared} />);
  if (row.prompt) await act(async () => store.setPrompt(draftId, row.prompt!));
  await act(async () => read.resolve());
  await vi.waitFor(() => expect(prepared).toHaveBeenCalledWith(row.ready));
  expect(store.getDraftSession(draftId)?.environmentId).toBe(row.machine);
  // A send that ends here has said why.
  expect(toast).toHaveBeenCalledTimes(row.ready === false ? 1 : 0);
});

it("holds a send when the picked machine cannot say whether it has the base branch", async () => {
  const { a, draftId, input, store } = balancedSetup();
  resources.beforeRefs.mockRejectedValue(new Error("Git did not answer"));
  using toast = vi.spyOn(toastManager, "add");
  const prepared = vi.fn();
  await using screen = await render(<Harness input={input} onPrepared={prepared} />);
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(prepared).toHaveBeenCalledWith(false));
  expect(toast).toHaveBeenCalledOnce();
  expect(store.getDraftSession(draftId)).toMatchObject({ environmentId: a, branch: "main" });
});

it.each<{
  readonly machineB: string;
  readonly models: string[];
  readonly selected?: readonly string[];
  readonly machine: string;
}>([
  { machineB: "defaults to another model", models: ["luna", "sol"], machine: "machine-b" },
  { machineB: "does not offer that model", models: ["luna"], machine: "machine-a" },
  { machineB: "is still loading its models", models: [], machine: "machine-a" },
  {
    machineB: "lacks another selected model",
    models: ["sol"],
    selected: ["sol", "luna"],
    machine: "machine-a",
  },
])("sends the model the composer shows when machine-b $machineB", async (row) => {
  const { a, draftId, input, store, selectionsOn, models } = balancedSetup();
  if (row.selected) appAtomRegistry.set(selectionsOn(a), models(...row.selected));
  const [codex] = input.providersByEnvironment.get(a)!;
  const offering = (slugs: string[]): ServerProvider[] => [
    {
      ...codex!,
      models: slugs.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    },
  ];
  // The draft saved no model, so the composer shows machine-a's default.
  const providers = offering(["sol", "luna"]);
  resources.refreshSelection.mockImplementation(async (ids) => (ids.includes(B) ? B : ids[0]!));
  const prepared = vi.fn();
  await using screen = await render(
    <Harness
      input={{
        ...input,
        providersByEnvironment: new Map([
          [a, providers],
          [B, offering(row.models)],
        ]),
        modelSources: { ...input.modelSources, providers },
      }}
      onPrepared={prepared}
    />,
  );
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(prepared).toHaveBeenCalledWith(true));
  expect(store.getDraftSession(draftId)?.environmentId).toBe(row.machine);
  expect(store.getComposerDraft(draftId)?.modelSelectionByProvider[codex!.instanceId]?.model).toBe(
    row.machine === "machine-b" ? "sol" : undefined,
  );
});

it.each([
  { copy: "its local bytes", bytes: true, ready: true, machine: "machine-b" },
  { copy: "only its upload", bytes: false, ready: false, machine: "machine-a" },
])("sends a draft whose machine is offline when a file has $copy", async (row) => {
  const { a, draftId, input, store } = balancedSetup();
  const file = new File(["notes"], "notes.txt", { type: "text/plain" });
  store.addFiles(draftId, [
    {
      type: "file",
      id: "notes",
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file: row.bytes ? file : null,
      uploadedAttachmentId: "stored-on-a",
      uploadEnvironmentId: a,
    },
  ]);
  const takesFiles = {
    environment: { capabilities: { fileAttachments: { maxUploadBytes: file.size } } },
  } as unknown as ServerConfig;
  const offline = withOfflineMachine(input, a);
  const read = Promise.withResolvers<void>();
  resources.refreshSelection.mockImplementation(async (ids) => {
    await read.promise;
    return ids[0] ?? null;
  });
  const prepared = vi.fn();
  await using screen = await render(
    <Harness
      input={{
        ...offline,
        composerHasAttachments: true,
        environmentById: new Map(
          [...offline.environmentById].map(([id, machine]) => [
            id,
            { ...machine, serverConfig: takesFiles },
          ]),
        ),
      }}
      onPrepared={prepared}
    />,
  );
  await screen.getByRole("button", { name: "Send" }).click();
  // An upload that finishes while loads are read is not an edit.
  await act(async () => store.setFileUpload(draftId, "notes", a, "stored-again-on-a"));
  await act(async () => read.resolve());
  await vi.waitFor(() => expect(prepared).toHaveBeenCalledWith(row.ready));
  expect(store.getDraftSession(draftId)?.environmentId).toBe(row.machine);
  expect(store.getComposerDraft(draftId)?.files).toMatchObject([
    row.bytes ? { file } : { uploadedAttachmentId: "stored-again-on-a" },
  ]);
});

it.each([
  { picked: "machine-a", ready: true },
  { picked: "machine-b", ready: false },
])("picks at most 3 times while machine-b keeps reconnecting: $picked", async (row) => {
  const { a, draftId, input, store } = balancedSetup();
  using toast = vi.spyOn(toastManager, "add");
  const prepared = vi.fn();
  await using screen = await render(<Harness input={input} onPrepared={prepared} />);
  let online = true;
  resources.refreshSelection.mockImplementation(async () => {
    online = !online;
    const next = online ? { ...input } : withOfflineMachine(input, B);
    await screen.rerender(<Harness input={next} onPrepared={prepared} />);
    return EnvironmentId.make(row.picked);
  });
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(prepared).toHaveBeenCalledWith(row.ready));
  expect(resources.refreshSelection).toHaveBeenCalledTimes(3);
  expect(toast).toHaveBeenCalledTimes(row.ready ? 0 : 1);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(a);
});

it("includes a host with a differently-named instance of the same driver and remaps modelSelection", async () => {
  const { a, b, draftId, input, store, selectionsOn } = fanoutSetup();
  const directId = ProviderInstanceId.make("antigravity");
  const proxyId = ProviderInstanceId.make("antigravity_easyproxy");
  const driver = ProviderDriverKind.make("antigravity");
  const makeProvider = (instanceId: ProviderInstanceId, enabled: boolean): ServerProvider => ({
    instanceId,
    driver,
    enabled,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    availability: "available",
    version: null,
    checkedAt: "2026-12-15T14:00:00.000Z",
    models: [{ slug: "gemini-4-neon", name: "Gemini 4 Neon", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });
  store.setDraftThreadContext(draftId, {
    environmentSelection: "explicit-auto",
    loadBalancedEnvironmentId: null,
    envMode: "local",
    branch: null,
  });
  store.setModelSelection(draftId, createModelSelection(directId, "gemini-4-neon"), {
    explicit: true,
  });
  appAtomRegistry.set(selectionsOn(a), [createModelSelection(directId, "gemini-4-neon")]);
  const onPrepared = vi.fn();
  await using screen = await render(
    <Harness
      input={{
        ...input,
        draftThread: store.getDraftSession(draftId),
        activeProviderInstanceId: directId,
        selectedProvider: driver,
        modelSources: { ...input.modelSources, providers: [makeProvider(directId, true)] },
        providersByEnvironment: new Map([
          [a, [makeProvider(directId, true)]],
          [b, [makeProvider(directId, false), makeProvider(proxyId, true)]],
        ]),
      }}
      onPrepared={onPrepared}
    />,
  );
  const finishWatching = watchComposerSendEdits(draftId);
  await screen.getByRole("button", { name: "Send" }).click();
  await vi.waitFor(() => expect(onPrepared).toHaveBeenCalledWith(true));
  // The send drops a draft it sees edited, which its own remap must not count as.
  expect(finishWatching()).toBe("ready");
  expect(resources.refreshSelection).toHaveBeenCalledWith([a, b]);
  expect(store.getDraftSession(draftId)?.environmentId).toBe(b);
  const draft = store.getComposerDraft(draftId);
  expect(draft?.activeProvider).toBe(proxyId);
  expect(draft?.modelSelectionByProvider[proxyId]?.model).toBe("gemini-4-neon");
  expect(appAtomRegistry.get(selectionsOn(b))).toEqual([
    createModelSelection(proxyId, "gemini-4-neon"),
  ]);
});
