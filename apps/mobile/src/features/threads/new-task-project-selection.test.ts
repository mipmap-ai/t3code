import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type HomeProjectScope } from "../home/homeThreadList";
import {
  filterProjectScopes,
  getProjectScopeSelectionTarget,
  isSameRepository,
  newTaskDestination,
  newTaskListEnvironmentId,
  resolveDraftProjectSelection,
  resolveEnvironmentProjectMatch,
  resolveNewTaskScratchOption,
} from "./new-task-project-selection";

function makeProject(
  id: string,
  environmentId = "environment",
  options: {
    readonly title?: string;
    readonly workspaceRoot?: string;
    readonly repositoryKey?: string;
  } = {},
): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(id),
    title: options.title ?? id,
    workspaceRoot: options.workspaceRoot ?? `/work/${id}`,
    repositoryIdentity: options.repositoryKey
      ? {
          canonicalKey: options.repositoryKey,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://${options.repositoryKey}.git`,
          },
        }
      : null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
}

function makeScope(projects: ReadonlyArray<EnvironmentProject>): HomeProjectScope {
  return {
    key: "github.com/t3tools/t3code",
    title: "T3 Code",
    representative: projects[0]!,
    projects,
    projectRefs: projects.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    pinned: false,
    archived: false,
  };
}

describe("getProjectScopeSelectionTarget", () => {
  it("prefers a connected copy of a project that spans environments", () => {
    const mac = makeProject("t3code", "mac");
    const server = makeProject("t3code", "server");
    const target = (connected: ReadonlyArray<string>, preferred: string | null = null) =>
      getProjectScopeSelectionTarget(
        makeScope([mac, server]),
        preferred === null ? null : EnvironmentId.make(preferred),
        new Set(connected.map((id) => EnvironmentId.make(id))),
      );
    expect(target(["server"])).toBe(server);
    expect(target(["server"], "mac")).toBe(server);
    expect(target(["mac", "server"], "server")).toBe(server);
    expect(target(["mac", "server"])).toBe(mac);
    // With nothing connected, the usual order still applies.
    expect(target([], "server")).toBe(server);
    expect(target([])).toBe(mac);
  });
});

describe("filterProjectScopes", () => {
  it("finds a project typed without its accents", () => {
    const composed = makeScope([makeProject("cv", "environment", { title: "Résumé" })]);
    const decomposed = makeScope([
      makeProject("cv", "environment", { title: "Re\u0301sume\u0301" }),
    ]);
    expect(filterProjectScopes([composed], "resume")).toEqual([composed]);
    expect(filterProjectScopes([decomposed], "résumé")).toEqual([decomposed]);
  });

  it("finds a checkout by its own name when it shares a repository group", () => {
    const repo = "github.com/t3tools/t3code";
    const main = makeProject("main", "mac", { title: "t3code", repositoryKey: repo });
    const fork = makeProject("fork", "mac", {
      title: "Ultra",
      workspaceRoot: "/volumes/cache/integration",
      repositoryKey: repo,
    });
    const scope = makeScope([main, fork]);

    for (const query of ["ultra", "integration"]) {
      const [found, ...rest] = filterProjectScopes([scope], query);
      expect(rest).toEqual([]);
      expect(found?.title).toBe("Ultra");
      expect(found?.projects).toEqual([fork]);
      expect(found?.projectRefs).toEqual([
        { environmentId: fork.environmentId, projectId: fork.id },
      ]);
      expect(getProjectScopeSelectionTarget(found!, null, new Set([fork.environmentId]))).toBe(
        fork,
      );
    }
    // The group's own name still offers the whole group.
    expect(filterProjectScopes([scope], "t3 code")).toEqual([scope]);
  });

  it("prefers a checkout named for the search over one whose folder path contains it", () => {
    const repo = "github.com/t3tools/t3code";
    const named = makeProject("named", "mac", { title: "Ultra", repositoryKey: repo });
    const nested = makeProject("nested", "mac", {
      title: "server",
      workspaceRoot: "/work/ultra-search/apps/server",
      repositoryKey: repo,
    });
    const other = makeProject("other", "mac", {
      title: "t3code",
      workspaceRoot: "/home/t3code",
      repositoryKey: repo,
    });
    const scope = makeScope([other, named, nested]);

    expect(filterProjectScopes([scope], "ultra").map((found) => found.projects)).toEqual([[named]]);
    // With only path matches, each differently named checkout gets its own row.
    const byPath = filterProjectScopes([scope], "/work/");
    expect(byPath.map((found) => [found.title, found.projects])).toEqual([
      ["Ultra", [named]],
      ["server", [nested]],
    ]);
    expect(new Set(byPath.map((found) => found.key)).size).toBe(2);
  });

  it("never gives an archived checkout its own row", () => {
    const repo = "github.com/t3tools/t3code";
    const open = makeProject("open", "mac", { title: "t3code", repositoryKey: repo });
    const archived = {
      ...makeProject("archived", "mac", { title: "Ultra", repositoryKey: repo }),
      archivedAt: "2026-07-02T00:00:00.000Z",
    };
    expect(filterProjectScopes([makeScope([open, archived])], "ultra")).toEqual([]);
  });

  it("names each checkout when every checkout in the group matches", () => {
    const repo = "github.com/t3tools/t3code";
    const ultra = makeProject("ultra", "mac", { title: "Ultra", repositoryKey: repo });
    const ultra2 = makeProject("ultra-2", "mac", { title: "Ultra-2", repositoryKey: repo });
    const found = filterProjectScopes([makeScope([ultra, ultra2])], "ultra");
    expect(found.map((row) => [row.title, row.projects])).toEqual([
      ["Ultra", [ultra]],
      ["Ultra-2", [ultra2]],
    ]);
  });

  it("keeps copies whose names differ only in case or accents in one row", () => {
    const repo = "github.com/t3tools/t3code";
    const mac = makeProject("cv", "mac", { title: "Résumé", repositoryKey: repo });
    const server = makeProject("cv", "server", { title: "résumé", repositoryKey: repo });
    const other = makeProject("other", "mac", { title: "t3code", repositoryKey: repo });
    const found = filterProjectScopes([makeScope([other, mac, server])], "resume");
    expect(found.map((row) => row.projects)).toEqual([[mac, server]]);
  });
});

describe("newTaskListEnvironmentId", () => {
  it("reads a disabled or removed host's filter as all environments, like the thread list", () => {
    const disabled = EnvironmentId.make("disabled");
    const enabled = EnvironmentId.make("enabled");
    const environments = [
      { environmentId: disabled, isEnabled: false },
      { environmentId: enabled, isEnabled: true },
    ];

    expect(newTaskListEnvironmentId(disabled, environments)).toBeNull();
    expect(newTaskListEnvironmentId(EnvironmentId.make("removed"), environments)).toBeNull();
    expect(newTaskListEnvironmentId(enabled, environments)).toBe(enabled);
  });
});

describe("resolveEnvironmentProjectMatch", () => {
  it("follows the same repository onto the target machine", () => {
    const selected = makeProject("t3code", "mac", { repositoryKey: "github.com/t3tools/t3code" });
    const target = [
      makeProject("other", "server", { repositoryKey: "github.com/t3tools/other" }),
      makeProject("t3code-clone", "server", { repositoryKey: "github.com/t3tools/t3code" }),
    ];
    expect(resolveEnvironmentProjectMatch(target, selected)).toBe(target[1]);
    expect(isSameRepository(target[1]!, selected)).toBe(true);
  });
});

describe("resolveDraftProjectSelection", () => {
  const projects = [makeProject("t3code"), makeProject("t3code-2")];
  const draft = { incomingShareId: undefined, pickerClosed: false };

  it("selects the only logical project for shared content", () => {
    expect(
      resolveDraftProjectSelection(null, projects, [makeScope(projects)], {
        ...draft,
        incomingShareId: "share",
      }),
    ).toEqual({ kind: "select", project: projects[0] });
  });

  it("dismisses the draft when the first picker closes without a choice", () => {
    expect(
      resolveDraftProjectSelection(null, projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "dismiss" });
  });

  it("keeps the draft when the picker closes after a choice", () => {
    expect(
      resolveDraftProjectSelection("environment:t3code-2", projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "preserve" });
  });
});

describe("newTaskDestination", () => {
  const picker = { draft: { requestId: "request" } };

  function destination(options: {
    readonly useLastProject: boolean | undefined;
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly current?: EnvironmentProject;
    readonly filtered?: EnvironmentProject;
    readonly last?: { readonly environmentId: string; readonly projectId: string };
  }) {
    return newTaskDestination({
      projects: options.projects,
      requestId: "request",
      useLastProject: options.useLastProject,
      currentProject: options.current && {
        environmentId: options.current.environmentId,
        projectId: options.current.id,
      },
      filteredProject: options.filtered && {
        environmentId: options.filtered.environmentId,
        projectId: options.filtered.id,
      },
      lastProject: options.last,
      onReadyMachine: (project) => project,
    });
  }

  it("starts in the current thread's project ahead of the filtered and remembered ones", () => {
    const projects = [makeProject("remembered"), makeProject("current", "other-environment")];
    expect(
      destination({
        useLastProject: true,
        projects,
        current: projects[1],
        filtered: projects[0],
        last: { environmentId: "environment", projectId: "remembered" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "other-environment", projectId: "current" },
    });
  });

  it("starts in the remembered project of its own environment when there is no current one", () => {
    const projects = [makeProject("chosen"), makeProject("chosen", "other-environment")];
    expect(
      destination({
        useLastProject: true,
        projects,
        last: { environmentId: "other-environment", projectId: "chosen" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "other-environment", projectId: "chosen" },
    });
  });

  it("always opens the picker when the preference is off", () => {
    const only = makeProject("only");
    expect(
      destination({
        useLastProject: false,
        projects: [only],
        current: only,
        filtered: only,
        last: { environmentId: "environment", projectId: "only" },
      }),
    ).toEqual(picker);
  });
});

describe("resolveNewTaskScratchOption", () => {
  const environmentId = EnvironmentId.make("environment");
  const otherId = EnvironmentId.make("other");

  it("keeps the selected environment when every offering environment is connected", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [
          { environmentId: otherId, connectionState: "connected" },
          { environmentId, connectionState: "connected" },
        ],
        serverConfigs: new Map([
          [environmentId, { scratchWorkspaceRoot: "/scratch" }],
          [otherId, { scratchWorkspaceRoot: "/other-scratch" }],
        ]),
        selectedEnvironmentId: environmentId,
      }),
    ).toEqual({ environmentId, ready: true, existingProject: null });
  });

  it("reuses a cached scratch project immediately even while the environment is offline", () => {
    const scratchProject = {
      ...makeProject("scratch", environmentId),
      title: "No project",
      workspaceRoot: "/scratch",
      isScratch: true as const,
    };
    expect(
      resolveNewTaskScratchOption({
        environments: [{ environmentId, connectionState: "offline" }],
        serverConfigs: new Map([[environmentId, { scratchWorkspaceRoot: "/scratch" }]]),
        selectedEnvironmentId: environmentId,
        projects: [scratchProject],
      }),
    ).toEqual({ environmentId, ready: true, existingProject: scratchProject });
  });

  it("ignores archived scratch projects when checking cached availability", () => {
    const archivedScratch = {
      ...makeProject("scratch", environmentId),
      title: "No project",
      workspaceRoot: "/scratch",
      isScratch: true as const,
      archivedAt: "2026-01-01T00:00:00.000Z",
    };
    expect(
      resolveNewTaskScratchOption({
        environments: [{ environmentId, connectionState: "offline" }],
        serverConfigs: new Map([[environmentId, { scratchWorkspaceRoot: "/scratch" }]]),
        selectedEnvironmentId: environmentId,
        projects: [archivedScratch],
      }),
    ).toEqual({ environmentId, ready: false, existingProject: null });
  });

  it("prefers a connected offering environment when the selected offline environment has no cached scratch project", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [
          { environmentId, connectionState: "offline" },
          { environmentId: otherId, connectionState: "connected" },
        ],
        serverConfigs: new Map([
          [environmentId, { scratchWorkspaceRoot: "/scratch" }],
          [otherId, { scratchWorkspaceRoot: "/other-scratch" }],
        ]),
        selectedEnvironmentId: environmentId,
        projects: [],
      }),
    ).toEqual({ environmentId: otherId, ready: true, existingProject: null });
  });
});
