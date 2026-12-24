import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import ThreadSidebar from "../components/Sidebar";
import { ComposerPrimaryActions } from "../components/chat/ComposerPrimaryActions";
import { Button } from "../components/ui/button";
import { Sidebar, SidebarInset, SidebarProvider } from "../components/ui/sidebar";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { refreshTheme, setTheme } from "../hooks/useTheme";
import { environmentProjects } from "../state/projects";
import { environmentPresentations } from "../state/presentation";
import { environmentThreadShells } from "../state/threads";
import { makeThreadFixture } from "../test-fixtures";
import { SUPERNOVA_THEME_ID } from "./supernovaTheme";

const environmentId = EnvironmentId.make("local");
const projectId = ProjectId.make("ultra");
const noop = () => {};
const evidenceDir = (import.meta.env as Record<string, string | undefined>)
  .VITE_SUPERNOVA_EVIDENCE_DIR;

const thread = (id: string, title: string, overrides = {}) =>
  makeThreadFixture({
    environmentId,
    projectId,
    id: ThreadId.make(id),
    title,
    branch: "feat/flat",
    ...overrides,
  });

/**
 * A registry whose readers get `values` in place of those atoms. Registry initial values do not
 * last: the atoms rebuild as soon as the environment catalog they derive from settles.
 */
function seededRegistry(values: ReadonlyArray<readonly [Atom.Atom<any>, unknown]>) {
  const seeds = new Map<Atom.Atom<any>, Atom.Atom<any>>(
    values.map(([atom, value]) => [atom, Atom.make(() => value)]),
  );
  const seeded = <A,>(atom: Atom.Atom<A>): Atom.Atom<A> => seeds.get(atom) ?? atom;
  const registry = AtomRegistry.make();
  const { get, subscribe } = registry;
  const overrides: Pick<AtomRegistry.AtomRegistry, "get" | "subscribe"> = {
    get: (atom) => get.call(registry, seeded(atom)) as never,
    subscribe: (atom, listener, options) =>
      subscribe.call(registry, seeded(atom), listener as (value: unknown) => void, options),
  };
  return Object.assign(registry, overrides);
}

/** Real sidebar data with every status section populated and "open" as the open thread. */
function setup(sidebarMode: "status" | "folders") {
  const stack = new DisposableStack();
  const settings = getClientSettings();
  const matchMedia = window.matchMedia.bind(window);
  let dark = true;
  window.matchMedia = (query) =>
    query === "(prefers-color-scheme: dark)"
      ? Object.assign(new EventTarget(), {
          matches: dark,
          media: query,
          onchange: null,
          addListener: noop,
          removeListener: noop,
        })
      : matchMedia(query);
  stack.defer(() => {
    window.matchMedia = matchMedia;
    window.localStorage.clear();
    refreshTheme();
    __setClientSettingsForTests(settings);
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    sidebarWorkingShelfEnabled: true,
    boringSidebarEnabled: sidebarMode === "folders",
  });
  for (const shelf of ["working", "snoozed", "settled"])
    window.localStorage.setItem(`t3code:sidebar:${shelf}-expanded`, "true");
  const registry = seededRegistry([
    [
      environmentProjects.projectsAtom,
      ["ultra", "studio"].map((id) => ({
        id: ProjectId.make(id),
        environmentId,
        title: id,
        workspaceRoot: `/projects/${id}`,
        repositoryIdentity: null,
        defaultModelSelection: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        scripts: [],
      })),
    ],
    [
      environmentThreadShells.quietThreadShellsAtom,
      [
        thread("favorite", "Pin the release checklist"),
        thread("open", "Flat Supernova for desktop"),
        thread("other", "Fix the diff scroll jump", { projectId: ProjectId.make("studio") }),
        thread("working", "Index the workspace", {
          status: "running",
          runtime: { status: "running", activeRunId: RunId.make("run") },
        }),
        thread("snoozed", "Revisit the relay limits", {
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
        thread("settled", "Rename the update pill", {
          settledOverride: "settled",
          settledAt: "2026-01-01T00:00:00.000Z",
        }),
      ],
    ],
    [
      environmentPresentations.serverConfigsAtom,
      new Map([
        [
          environmentId,
          {
            environment: {
              capabilities: { threadFavorites: true, threadSnooze: true, threadSettlement: true },
            },
            settings: { favoriteThreads: { favorite: true } },
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    ],
  ]);
  stack.defer(() => registry.dispose());
  const root = createRootRoute({ component: App });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
    ]),
    history: createMemoryHistory({ initialEntries: ["/local/open"] }),
    disableGlobalCatchBoundary: true,
  });
  return Object.assign(stack, {
    app: (
      <RegistryContext value={registry}>
        <RouterProvider router={router} />
      </RegistryContext>
    ),
    showMode: (mode: "dark" | "light") => {
      dark = mode === "dark";
      setTheme(SUPERNOVA_THEME_ID);
      refreshTheme();
    },
  });
}

function Composer(props: { label: string; sendable?: boolean; running?: boolean }) {
  return (
    <div
      aria-label={props.label}
      role="group"
      data-chat-composer-main-surface="true"
      className="relative mx-6 mb-4 rounded-2xl p-px"
    >
      <div data-chat-composer-surface="true" className="relative rounded-2xl">
        <div className="px-4 pt-3 pb-6 text-sm">{props.label}</div>
        <div data-chat-composer-footer="true" className="flex items-center justify-end px-2 pb-2">
          <ComposerPrimaryActions
            compact={false}
            canOperateThread
            pendingAction={null}
            isRunning={props.running ?? false}
            canInterrupt={props.running ?? false}
            isSendBusy={false}
            sendDisabledReason={null}
            isEnvironmentUnavailable={false}
            isPreparingWorktree={false}
            hasSendableContent={props.sendable ?? false}
            onPreviousPendingQuestion={noop}
            onInterrupt={noop}
          />
        </div>
      </div>
    </div>
  );
}

const App = () => (
  <SidebarProvider className="h-dvh! min-h-0!">
    <Sidebar side="left" collapsible="offcanvas" data-app-sidebar="">
      <ThreadSidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </Sidebar>
    <SidebarInset>
      <header
        data-chat-header=""
        className="flex h-(--workspace-topbar-height) shrink-0 items-center px-5"
      >
        <h2 className="flex-1">Flat Supernova for desktop</h2>
        <Button size="sm" variant="outline">
          Commit
        </Button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-6 pt-4">
        <div data-user-message-bubble="" className="self-end px-4 py-3 text-sm">
          Make it flat, edge to edge.
        </div>
        <div className="chat-markdown text-sm">
          <p>Every surface is a solid fill now.</p>
          <div className="chat-markdown-codeblock">
            <div className="chat-markdown-codeblock-header px-3 py-1">theme.css</div>
            <pre className="px-3 py-2">border-radius: 0;</pre>
          </div>
        </div>
      </div>
      <Composer label="Running composer" running />
      <Composer label="Empty composer" />
      <Composer label="Ready composer" sendable />
    </SidebarInset>
  </SidebarProvider>
);

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)!;

/** Resolves any CSS color to sRGB, so assertions can compare tokens and mixes. */
function rgb(color: string): readonly [number, number, number] {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  context.fillStyle = color;
  context.fillRect(0, 0, 1, 1);
  const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
  return [red, green, blue];
}

function contrast(foreground: string, background: string): number {
  const luminance = (color: string) =>
    rgb(color)
      .map((value) => value / 255)
      .map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4))
      .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index]!, 0);
  const [low, high] = [luminance(foreground), luminance(background)].toSorted((a, b) => a - b);
  return (high! + 0.05) / (low! + 0.05);
}

const token = (name: string) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** How Chromium serializes `background` as a computed color. */
function painted(background: string): string {
  const element = document.createElement("i");
  element.style.background = background;
  document.body.append(element);
  const { backgroundColor } = getComputedStyle(element);
  element.remove();
  return backgroundColor;
}

describe.each(["dark", "light"] as const)("flat Supernova, %s", (mode) => {
  it("runs the sidebar edge to edge with flat status bands and rows", async () => {
    await page.viewport(1100, 820);
    using env = setup("status");
    env.showMode(mode);
    await using screen = await render(env.app, {
      // The app element brings a router whose route opens the thread.
      router: false,
    });
    const row = screen.getByTestId("sidebar-row-card").filter({ hasText: "Flat Supernova" });
    await expect.element(row).toHaveAttribute("aria-current", "page");

    const container = getComputedStyle(slot("sidebar-container"));
    const inner = getComputedStyle(slot("sidebar-inner"));
    expect([container.padding, inner.borderRadius, inner.boxShadow, inner.backgroundImage]).toEqual(
      ["0px", "0px", "none", "none"],
    );
    const sidebar = slot("sidebar-container").getBoundingClientRect();
    expect(sidebar.x).toBe(0);
    expect(slot("sidebar-inner").getBoundingClientRect().height).toBe(window.innerHeight);

    for (const [testId, tone] of [
      ["sidebar-pinned-divider", "--sn-ok"],
      ["sidebar-working-header", "--sn-warn"],
      ["sidebar-snoozed-header", "--sn-violet"],
      ["sidebar-settled-header", "--sn-err"],
      ["sidebar-favorites-header", "--sn-warn"],
    ] as const) {
      const header = screen.getByTestId(testId).element();
      const style = getComputedStyle(header);
      expect([style.backgroundImage, style.borderRadius, style.marginTop], testId).toEqual([
        "none",
        "0px",
        "0px",
      ]);
      const band = `color-mix(in srgb, ${token(tone)} 21%, ${token("--sn-side")})`;
      expect(style.backgroundColor, testId).toBe(
        painted(`color-mix(in srgb, ${token(tone)} 21%, transparent)`),
      );
      expect(header.getBoundingClientRect().width, testId).toBe(
        slot("sidebar-inner").getBoundingClientRect().width,
      );
      const label = header.querySelector("span")!;
      expect(contrast(getComputedStyle(label).color, band), testId).toBeGreaterThanOrEqual(4.5);
    }

    const selected = getComputedStyle(row.element());
    expect([selected.backgroundImage, selected.borderRadius, selected.boxShadow]).toEqual([
      "none",
      "0px",
      "none",
    ]);
    expect(rgb(selected.backgroundColor)).toEqual(rgb(token("--sn-sel")));
    expect(row.element().getBoundingClientRect().width).toBe(
      slot("sidebar-inner").getBoundingClientRect().width,
    );
    if (evidenceDir) await page.screenshot({ path: `${evidenceDir}/flat-status-${mode}.png` });
  });

  it("tints project folders and later status headers with their own tones", async () => {
    await page.viewport(1100, 820);
    using env = setup("folders");
    env.showMode(mode);
    await using screen = await render(env.app, {
      // The app element brings a router whose route opens the thread.
      router: false,
    });
    const folders = screen.getByTestId("sidebar-project-folder");
    await expect.element(folders.nth(1)).toBeVisible();
    for (const [header, tone] of [
      [folders.nth(0), "--sn-cyan"],
      [folders.nth(1), "--sn-violet"],
      [screen.getByTestId("sidebar-settled-header"), "--sn-err"],
    ] as const) {
      const style = getComputedStyle(header.element());
      expect(style.getPropertyValue("--tone").trim()).toBe(token(tone));
      expect([style.backgroundImage, style.borderRadius]).toEqual(["none", "0px"]);
    }
    if (evidenceDir) await page.screenshot({ path: `${evidenceDir}/flat-folders-${mode}.png` });
  });

  it("draws the flat ribbon clear of the header and keeps the bottom prism art", async () => {
    await page.viewport(1100, 820);
    using env = setup("status");
    env.showMode(mode);
    await using screen = await render(env.app, {
      // The app element brings a router whose route opens the thread.
      router: false,
    });
    const wrapper = slot("sidebar-wrapper");
    const top = getComputedStyle(wrapper, "::before");
    const bottom = getComputedStyle(wrapper, "::after");
    expect(top.backgroundImage).toContain("data:image/svg+xml");
    expect([top.height, top.pointerEvents, top.maskImage, top.animationName]).toEqual([
      "18px",
      "none",
      "none",
      "none",
    ]);
    const header = screen.container.querySelector("[data-chat-header]")!;
    expect(Number.parseFloat(top.top)).toBe(header.getBoundingClientRect().bottom);
    expect(Number.parseFloat(top.left)).toBe(
      slot("sidebar-container").getBoundingClientRect().right,
    );
    expect(bottom.backgroundImage).toContain("data:image/webp");
    expect([bottom.height, bottom.opacity]).toEqual(["212px", "0.72"]);
  });

  it("flattens send and stop without losing the disabled look or the focus ring", async () => {
    await page.viewport(1100, 820);
    using env = setup("status");
    env.showMode(mode);
    await using screen = await render(env.app, {
      // The app element brings a router whose route opens the thread.
      router: false,
    });
    const action = (composer: string, name: string) =>
      screen
        .getByRole("group", { name: composer })
        .getByRole("button", { name, exact: true })
        .element() as HTMLButtonElement;
    const ready = action("Ready composer", "Submit message");
    const empty = action("Empty composer", "Submit message");
    const stop = action("Running composer", "Stop generation");
    const mix = (color: string, amount: number) =>
      painted(`color-mix(in srgb, ${token(color)} ${amount}%, ${token("--sn-pane")})`);
    for (const [button, color, amount] of [
      [ready, "--sn-a", 26],
      [empty, "--sn-sub", 12],
      [stop, "--sn-err", 26],
    ] as const) {
      const style = getComputedStyle(button);
      expect(style.backgroundImage).toBe("none");
      expect(style.boxShadow).toBe("none");
      expect(style.backgroundColor).toBe(mix(color, amount));
      expect(rgb(style.color)).toEqual(rgb(token(color)));
      expect(contrast(style.color, style.backgroundColor)).toBeGreaterThanOrEqual(3);
    }
    expect([ready.disabled, empty.disabled]).toEqual([false, true]);
    ready.focus({ focusVisible: true } as FocusOptions);
    await expect
      .element(page.elementLocator(ready))
      .toHaveStyle({ outlineStyle: "solid", outlineWidth: "2px" });
  });
});
