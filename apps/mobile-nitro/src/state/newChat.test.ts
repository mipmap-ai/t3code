import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const { enqueueNewChat, preferences } = vi.hoisted(() => ({
  enqueueNewChat: vi.fn(async (_chat: { readonly pullRequestReference?: string }) => ({
    queued: true,
  })),
  preferences: {
    useLastProjectForNewThreads: false,
    newThreadAutoEnvironment: false,
    lastThreadProject: null,
  },
}));

vi.mock("../platform/native.ts", () => ({ randomUUID: () => "thread" }));
vi.mock("../features/modelPicker/modelOptions.ts", () => ({}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => preferences,
  savePreferences: async () => {},
}));
vi.mock("./server.ts", () => ({ serverEnvironment: { configValueAtom: () => Atom.make(null) } }));
vi.mock("./reviewComments.ts", () => ({
  takeReviewComments: (_key: unknown, text: string) => ({ text, restore: () => {} }),
}));
vi.mock("./threadOutbox.ts", () => ({ enqueueNewChat }));
vi.mock("./threads.ts", () => ({
  composerSettingsAtom: () =>
    Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } }),
  environmentProjects: {
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/repo", scripts: [] }),
  },
}));

import {
  beginNewChat,
  beginNewChatFromPullRequest,
  newChatDraftAtom,
  resetNewChat,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";

const pullRequestReference = "https://github.com/acme/repo/pull/123";

beforeEach(() => {
  enqueueNewChat.mockClear();
  preferences.newThreadAutoEnvironment = false;
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });
});

const send = (overrides: { readonly isGitRepo?: boolean } = {}) => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  return startNewChat({
    draft: { ...draft, threadId: ThreadId.make("thread") },
    text: "hello",
    attachments: [],
    currentBranch: "main",
    isGitRepo: overrides.isGitRepo ?? true,
    tracksGitRepositories: false,
  });
};

it("starts a pull request chat switched to the current checkout without the pull request", async () => {
  updateNewChat({ workspaceMode: "local" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps the pull request when the draft switches back to a new worktree", async () => {
  updateNewChat({ workspaceMode: "local" });
  updateNewChat({ workspaceMode: "worktree" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    workspaceMode: "worktree",
    pullRequestReference,
  });
});

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("opens each new draft on Auto while Auto is remembered", () => {
  preferences.newThreadAutoEnvironment = true;
  beginNewChat();
  const sent = appAtomRegistry.get(newChatDraftAtom)!;
  expect(sent.autoEnvironment).toBe(true);
  resetNewChat(sent);
  expect(appAtomRegistry.get(newChatDraftAtom)?.autoEnvironment).toBe(true);

  preferences.newThreadAutoEnvironment = false;
  beginNewChat();
  expect(appAtomRegistry.get(newChatDraftAtom)?.autoEnvironment).toBe(false);
});

it("creates the thread on the machine Auto picked, with the model to run there", async () => {
  const draft = appAtomRegistry.get(newChatDraftAtom)!;
  const target: EnvironmentProject = {
    environmentId: EnvironmentId.make("other"),
    id: ProjectId.make("other-project"),
    title: "Project",
    workspaceRoot: "/other/repo",
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "local",
    scripts: [],
    createdAt: "2026-12-19T00:00:00Z",
    updatedAt: "2026-12-19T00:00:00Z",
  };
  await startNewChat({
    draft: { ...draft, workspaceMode: "local", threadId: ThreadId.make("thread") },
    text: "hello",
    attachments: [],
    currentBranch: null,
    isGitRepo: true,
    tracksGitRepositories: false,
    autoTarget: {
      project: target,
      modelSelection: { instanceId: ProviderInstanceId.make("codex-2"), model: "gpt-5" },
    },
  });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    environmentId: "other",
    projectId: "other-project",
    projectCwd: "/other/repo",
    modelSelection: { instanceId: "codex-2", model: "gpt-5" },
    branch: null,
  });
});
