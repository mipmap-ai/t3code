import { EnvironmentId, ThreadId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  allowed: true,
  toggle: vi.fn(),
  run: vi.fn(),
  navigate: vi.fn(),
  tasks: [] as ScheduledTask[],
}));
vi.mock(import("../../state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => state.allowed,
  readEnvironmentScope: () => state.allowed,
}));
vi.mock(import("@effect/atom-react"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomValue: (() => state.allowed) as never,
}));
vi.mock(import("@tanstack/react-router"), async (importOriginal) => ({
  ...(await importOriginal()),
  useNavigate: () => state.navigate,
}));
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => {
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await importOriginal()),
    useAtomCommand: ((command: unknown) =>
      command === serverEnvironment.setScheduledTaskEnabled ? state.toggle : state.run) as never,
  };
});
vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({ data: { tasks: state.tasks }, error: null })) as never,
}));

import { act, render as renderUi } from "../../../test/render";
import { ThreadAutomationsPanel } from "./ThreadAutomationsPanel";
const environmentId = EnvironmentId.make("remote");
const threadId = ThreadId.make("thread");
const task = {
  id: ScheduledTaskId.make("task"),
  threadId,
  title: "Daily review",
  enabled: true,
  schedule: { type: "interval", everyMs: 60000 },
  lastRunStatus: "never",
} as ScheduledTask;

async function setup(tasks: ScheduledTask[] = [task]) {
  state.allowed = true;
  state.tasks = tasks;
  state.toggle.mockReset().mockResolvedValue({ _tag: "Success" });
  state.run.mockReset().mockResolvedValue({ _tag: "Success" });
  state.navigate.mockReset();

  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await renderUi(null));
  const container = screen.container;
  async function renderPanel() {
    await act(
      async () =>
        await screen.rerender(
          <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />,
        ),
    );
  }

  const byLabel = (label: string) =>
    container.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;

  const environment = stack.move();
  return { renderPanel, byLabel, [Symbol.asyncDispose]: () => environment.disposeAsync() };
}
it.each([true, false])("runs scheduled work only with task permission (%s)", async (allowed) => {
  await using fixture = await setup();
  const { renderPanel, byLabel } = fixture;
  state.allowed = allowed;
  await renderPanel();
  await act(async () => byLabel("Run Daily review now").click());
  expect(state.run).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it("routes standalone automation clicks to Scheduled tasks and Bot-owned triggers to Bots", async () => {
  const botTrigger: ScheduledTask = {
    ...task,
    id: ScheduledTaskId.make("bot-trigger"),
    title: "Bot wake-up",
    botId: "bot-1",
  };
  await using mixed = await setup([task, botTrigger]);
  await mixed.renderPanel();

  await act(async () => mixed.byLabel("Edit Daily review").click());
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/settings/scheduled-tasks",
    search: { environmentId, taskId: task.id },
  });

  await act(async () => mixed.byLabel("Edit Bot wake-up").click());
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/settings/bots",
    search: { environmentId, taskId: botTrigger.id },
  });

  await act(async () => mixed.byLabel("Manage scheduled tasks").click());
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/settings/scheduled-tasks",
    search: { environmentId },
  });

  await using botOnly = await setup([botTrigger]);
  await botOnly.renderPanel();
  // The thread's host is not a Fleet filter: Manage Bots opens the list across every host.
  await act(async () => botOnly.byLabel("Manage Bots").click());
  expect(state.navigate).toHaveBeenLastCalledWith({
    to: "/settings/bots",
    search: { view: "manage" },
  });
});
