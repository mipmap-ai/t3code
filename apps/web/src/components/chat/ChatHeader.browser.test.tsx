import * as Atom from "effect/reactivity/Atom";
import {
  type AuthEnvironmentScope,
  mcpClientScopes,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const persisted = vi.hoisted(() => ({ title: "" }));
const openMenu = vi.hoisted(() => vi.fn());
const updateSettings = vi.hoisted(() => vi.fn(async () => ({ _tag: "Success" as const })));
const favoritesState = vi.hoisted(() => ({ entries: {} as Record<string, true>, denied: false }));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: (_, scope: AuthEnvironmentScope) =>
    !sessionGrantsScope(
      {
        authenticated: true,
        permissions: mcpClientScopes(favoritesState.denied ? "approval-required" : "full-access"),
      },
      scope,
    ),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/use-orchestration-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useOrchestrationCommand: (() =>
    async ({ input }: { input: { title: string } }) => {
      persisted.title = input.title;
      return { _tag: "Success" };
    }) as never,
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => updateSettings) as never,
}));
vi.mock(import("../../state/server"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    serverEnvironment: {
      ...original.serverEnvironment,
      threadFavoritesAtom: () => Atom.make(() => favoritesState.entries),
    },
  };
});
vi.mock(import("~/hooks/useThreadActionMenu"), () => ({
  useThreadActionMenu: ({ threadRef }) => ({
    openMenu: () => openMenu(threadRef?.threadId),
    closeMenu: () => {},
    readMenu: () => null,
  }),
}));

import { render } from "../../../test/render";
import { ChatHeader } from "./ChatHeader";

function header(title: string, key?: string) {
  return (
    <>
      <ChatHeader
        key={key}
        activeThreadEnvironmentId={EnvironmentId.make("environment")}
        activeThreadId={ThreadId.make("thread")}
        activeThreadTitle={title}
        isServerThread
        activeProject={null}
        originTitle={null}
        originDescription={null}
        onOpenOrigin={() => {}}
        rightPanelOpen={false}
        onNewThreadInProject={() => {}}
      />
      <div tabIndex={0}>Outside rename</div>
    </>
  );
}

it.each(["blur", "Enter"] as const)(
  "preserves a concurrent title update when an untouched rename ends with %s",
  async (finish) => {
    persisted.title = "New thread";
    await using screen = await render(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for New thread" }).dblClick();
    const input = screen.getByRole("textbox", { name: "Thread title" });
    await expect.element(input).toHaveValue("New thread");

    persisted.title = "Fix login redirect";
    await screen.rerender(header(persisted.title));
    openMenu.mockClear();
    const outside = screen.getByText("Outside rename");
    if (finish === "Enter") await userEvent.keyboard("{Enter}");
    else await outside.click();

    await expect.element(input).not.toBeInTheDocument();
    await expect
      .element(
        finish === "Enter"
          ? screen.getByRole("button", { name: "Thread actions for Fix login redirect" })
          : outside,
      )
      .toHaveFocus();
    expect(openMenu).not.toHaveBeenCalled();
    expect(persisted.title).toBe("Fix login redirect");

    await screen.rerender(header(persisted.title));
    await screen.getByRole("button", { name: "Thread actions for Fix login redirect" }).dblClick();
    await screen.getByRole("textbox", { name: "Thread title" }).fill("My edited title");
    persisted.title = "Another concurrent title";
    await screen.rerender(header(persisted.title));
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("textbox", { name: "Thread title" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Thread actions for Another concurrent title" }))
      .toHaveFocus();
    expect(persisted.title).toBe("My edited title");
  },
);

it("toggles thread favorite state from the header star button", async () => {
  updateSettings.mockClear();
  favoritesState.entries = {};
  await using screen = await render(header("Feature thread"));
  const star = screen.getByRole("button", { name: "Add to favorites" });
  await expect.element(star).toHaveAttribute("aria-pressed", "false");

  await star.click();
  expect(updateSettings).toHaveBeenCalledWith({
    environmentId: EnvironmentId.make("environment"),
    input: { patch: { favoriteThreads: { [ThreadId.make("thread")]: true } } },
  });

  favoritesState.entries = { [ThreadId.make("thread")]: true };
  await screen.rerender(header("Feature thread", "favorited"));
  const unfave = screen.getByRole("button", { name: "Remove from favorites" });
  await expect.element(unfave).toHaveAttribute("aria-pressed", "true");

  updateSettings.mockClear();
  await unfave.click();
  expect(updateSettings).toHaveBeenCalledWith({
    environmentId: EnvironmentId.make("environment"),
    input: { patch: { favoriteThreads: { [ThreadId.make("thread")]: null } } },
  });
});

it("does not open the current thread's menu when the parent is right-clicked", async () => {
  openMenu.mockClear();
  await using screen = await render(
    <ChatHeader
      activeThreadEnvironmentId={EnvironmentId.make("environment")}
      activeThreadId={ThreadId.make("thread")}
      activeThreadTitle="Child thread"
      isServerThread
      activeProject={null}
      originTitle="Parent thread"
      originDescription="Open parent thread: Parent thread"
      onOpenOrigin={() => {}}
      originThreadEnvironmentId={EnvironmentId.make("environment")}
      originThreadId={ThreadId.make("parent")}
      rightPanelOpen={false}
    />,
  );
  await screen
    .getByRole("button", { name: "Open parent thread: Parent thread" })
    .click({ button: "right" });
  expect(openMenu).not.toHaveBeenCalledWith("thread");
  expect(openMenu).toHaveBeenLastCalledWith("parent");

  await screen
    .getByRole("button", { name: "Thread actions for Child thread" })
    .click({ button: "right" });
  expect(openMenu).toHaveBeenLastCalledWith("thread");
});

it("keeps a star across remounts without writing a restricted host's settings", async () => {
  updateSettings.mockClear();
  favoritesState.entries = {};
  favoritesState.denied = true;
  try {
    await using screen = await render(header("Remote thread"));
    await screen.getByRole("button", { name: "Add to favorites" }).click();
    expect(updateSettings).not.toHaveBeenCalled();
    await screen.rerender(header("Remote thread", "reopened"));
    await screen.getByRole("button", { name: "Remove from favorites" }).click();
    await expect.element(screen.getByRole("button", { name: "Add to favorites" })).toBeVisible();
    expect(updateSettings).not.toHaveBeenCalled();
  } finally {
    favoritesState.denied = false;
  }
});
