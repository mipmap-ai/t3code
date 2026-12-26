import { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
  type ParsedLocation,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";
import {
  lastSettingsPath,
  redirectSettingsEntry,
  rememberSettingsPath,
  retainSettingsScope,
  validateSettingsRouteSearch,
} from "./settingsScopeNavigation";

import { Route as ProvidersRoute } from "../../routes/_chat.settings.providers";
import { validateBotsSettingsSearch } from "./botsSettings.logic";
import { validateScheduledTasksSearch } from "./scheduledTasksSettings.logic";

const checkoutSearch = {
  project: "repository:t3code",
  machine: "remote-server",
  checkout: "remote-server:/home/user/T3 Code",
};

function createSettingsRouter(initialEntry = "/settings/general") {
  const root = createRootRoute();
  const settings = createRoute({
    getParentRoute: () => root,
    path: "settings",
    validateSearch: validateSettingsRouteSearch,
    search: { middlewares: [retainSettingsScope] },
    beforeLoad: ({ location }) => {
      if (location.pathname === "/settings") {
        throw redirect({ to: "/settings/general", replace: true });
      }
    },
  });
  const general = createRoute({ getParentRoute: () => settings, path: "general" });
  const projects = createRoute({ getParentRoute: () => settings, path: "projects" });
  const integrations = createRoute({ getParentRoute: () => settings, path: "integrations" });
  const sourceControl = createRoute({ getParentRoute: () => settings, path: "source-control" });
  const providers = createRoute({
    getParentRoute: () => settings,
    path: "providers",
    validateSearch: ProvidersRoute.options.validateSearch,
  });
  const bots = createRoute({
    getParentRoute: () => settings,
    path: "bots",
    validateSearch: validateBotsSettingsSearch,
  });
  const scheduledTasks = createRoute({
    getParentRoute: () => settings,
    path: "scheduled-tasks",
    validateSearch: validateScheduledTasksSearch,
  });
  const legacyProject = createRoute({
    getParentRoute: () => root,
    path: "projects/$projectKey",
    beforeLoad: ({ params }) => {
      throw redirect({
        to: "/settings/projects",
        search: { project: params.projectKey, machine: undefined },
        replace: true,
      });
    },
  });
  return createRouter({
    routeTree: root.addChildren([
      settings.addChildren([
        general,
        projects,
        integrations,
        sourceControl,
        providers,
        bots,
        scheduledTasks,
      ]),
      legacyProject,
    ]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
}

describe("settings scope navigation", () => {
  it.each([
    ["/settings", "", "/settings/general"],
    ["/settings/", "", "/settings/general"],
    ["/settings/integrations/", "", "/settings/browser"],
    ["/settings/scheduled-tasks", "bots", "/settings/bots"],
  ])("redirects %s#%s to %s", (pathname, hash, to) => {
    const location = { pathname, hash } as ParsedLocation;
    expect(() => redirectSettingsEntry({ location })).toThrow(
      expect.objectContaining({ options: expect.objectContaining({ to }) }),
    );
  });

  it("reopens Settings on the last section viewed, ignoring unknown or moved paths", () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
    const open = () =>
      redirectSettingsEntry(
        { location: { pathname: "/settings", hash: "" } as ParsedLocation },
        storage,
      );
    expect(open).toThrow(
      expect.objectContaining({ options: expect.objectContaining({ to: "/settings/general" }) }),
    );

    rememberSettingsPath("/settings/bots/", storage);
    expect(open).toThrow(
      expect.objectContaining({ options: expect.objectContaining({ to: "/settings/bots" }) }),
    );

    rememberSettingsPath("/settings/not-a-section", storage);
    rememberSettingsPath("/elsewhere", storage);
    expect(lastSettingsPath(storage)).toBe("/settings/bots");

    values.set("t3code:settings:last-section", "/settings/integrations");
    expect(lastSettingsPath(storage)).toBe("/settings/browser");
    values.set("t3code:settings:last-section", "junk");
    expect(lastSettingsPath(storage)).toBe("/settings/general");

    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    expect(() => rememberSettingsPath("/settings/bots", broken)).not.toThrow();
    expect(lastSettingsPath(broken)).toBe("/settings/general");
  });

  it("sends a root settings link to the page that holds its anchor", async () => {
    const root = createRootRoute();
    const settings = createRoute({
      getParentRoute: () => root,
      path: "settings",
      beforeLoad: redirectSettingsEntry,
    });
    const router = createRouter({
      routeTree: root.addChildren([
        settings.addChildren(
          ["general", "access"].map((path) =>
            createRoute({ getParentRoute: () => settings, path }),
          ),
        ),
      ]),
      history: createMemoryHistory({ initialEntries: ["/settings/access"] }),
    });
    await router.navigate({ href: "/settings#authorized-clients" });
    expect(router.state.redirect?.options.href).toBe("/settings/general#authorized-clients");
    await router.navigate({ href: "/settings/general#authorized-clients" });
    expect(router.state.redirect?.options.href).toBe("/settings/access#authorized-clients");
  });

  it("clears a checkout when selecting all environments and all projects", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch, hash: "old-setting" });
    await router.navigate({
      to: "/settings/general",
      search: { project: undefined, machine: undefined, checkout: undefined },
      hash: "",
    });
    expect(router.state.location.search).toEqual({});
    expect(router.state.location.hash).toBe("");
  });

  it("preserves the checkout through category and settings-search navigation", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch, hash: "new-threads" });
    await router.navigate({ to: "/settings/integrations", hash: "", replace: true });
    expect(router.state.location.search).toEqual(checkoutSearch);
    expect(router.state.location.hash).toBe("");
    await router.navigate({ to: "/settings/source-control", hash: "source-control-writing-style" });
    expect(router.state.location.search).toEqual(checkoutSearch);
    expect(router.state.location.hash).toBe("source-control-writing-style");
    await router.navigate({ to: "/settings/projects", hash: "project-defaults" });
    expect(router.state.location.search).toEqual(checkoutSearch);
  });

  it.each(["/settings/bots", "/settings/scheduled-tasks"] as const)(
    "keeps %s when regrouping or selecting a target from the shared settings layout",
    async (to) => {
      const router = createSettingsRouter();
      await router.navigate({ to, search: checkoutSearch });

      const regroupedCheckout = { ...checkoutSearch, project: "separate:t3code" };
      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => regroupedCheckout,
        replace: true,
        hashScrollIntoView: false,
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual(regroupedCheckout);
      expect(router.state.redirect).toBeUndefined();

      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => ({ machine: "another-server" }),
        hash: "",
        resetScroll: false,
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual({ machine: "another-server" });
      expect(router.state.location.hash).toBe("");

      const selectedCheckout = {
        project: "another-project",
        machine: "another-server",
        checkout: "another-server:/home/user/Another checkout",
      };
      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => selectedCheckout,
        hash: "requested-setting",
      });
      expect(router.state.location.pathname).toBe(to);
      expect(router.state.location.search).toEqual(selectedCheckout);
      expect(router.state.location.hash).toBe("requested-setting");
    },
  );

  it("honors an explicit provider environment and drops its instance on category navigation", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/general", search: checkoutSearch });
    await router.navigate({
      to: "/settings/providers",
      search: {
        environmentId: EnvironmentId.make("provider-server"),
        instanceId: ProviderInstanceId.make("codex-work"),
      },
    });
    expect(router.state.location.search).toEqual({
      machine: "provider-server",
      environmentId: "provider-server",
      instanceId: "codex-work",
    });
    await router.navigate({ to: "/settings/general", hash: "" });
    expect(router.state.location.search).toEqual({ machine: "provider-server" });
  });
});

describe("scheduled task scope navigation", () => {
  it.each(["/settings/bots", "/settings/scheduled-tasks"] as const)(
    "opens a task link on %s without narrowing the scope, then clears the task when changing filters",
    async (to) => {
      const router = createSettingsRouter();
      await router.navigate({
        to,
        search: {
          environmentId: EnvironmentId.make("remote-server"),
          taskId: ScheduledTaskId.make("task-1"),
        },
      });
      expect(router.state.matches.at(-1)?.search).toEqual({
        environmentId: "remote-server",
        taskId: "task-1",
      });
      await router.navigate({
        from: "/settings",
        to: router.state.location.pathname,
        search: () => ({ machine: "remote-server", project: undefined, checkout: undefined }),
      });
      expect(router.state.matches.at(-1)?.search).toEqual({ machine: "remote-server" });
    },
  );

  it("opens an exact Bot link across the whole Fleet and keeps an explicit machine filter", async () => {
    const router = createSettingsRouter();
    await router.navigate({
      to: "/settings/bots",
      search: { environmentId: EnvironmentId.make("remote-server"), botId: "scout" },
    });
    expect(router.state.matches.at(-1)?.search).toEqual({
      environmentId: "remote-server",
      botId: "scout",
    });

    await router.navigate({
      to: "/settings/bots",
      search: {
        machine: "laptop",
        environmentId: EnvironmentId.make("remote-server"),
        botId: "scout",
      },
    });
    expect(router.state.matches.at(-1)?.search).toEqual({
      machine: "laptop",
      environmentId: "remote-server",
      botId: "scout",
    });
  });

  it("keeps the Bots page and its scope across Manage and Overview, and returns to Fleet from the sidebar", async () => {
    const router = createSettingsRouter();
    await router.navigate({ to: "/settings/bots", search: { machine: "laptop" } });
    await router.navigate({
      to: "/settings/bots",
      search: { view: "manage" },
    });
    expect(router.state.matches.at(-1)?.search).toEqual({ machine: "laptop", view: "manage" });
    await router.navigate({
      to: "/settings/bots",
      search: { view: "bot", logicalBotId: "scout" },
    });
    expect(router.state.matches.at(-1)?.search).toEqual({
      machine: "laptop",
      view: "bot",
      logicalBotId: "scout",
    });
    await router.navigate({ to: "/settings/bots" });
    expect(router.state.matches.at(-1)?.search).toEqual({ machine: "laptop" });
  });
});
