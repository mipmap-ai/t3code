import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { act, isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    upsert: vi.fn(),
    mutateBot: vi.fn(),
    botCommand: vi.fn(),
    deleteTask: vi.fn(),
    setEnabled: vi.fn(),
    runNow: vi.fn(),
    alert: vi.fn(),
    menus: [] as Array<{
      readonly accessible?: boolean;
      readonly accessibilityRole?: string;
      readonly accessibilityLabel?: string;
      readonly className?: string;
      readonly actions: readonly { id: string; title: string }[];
      readonly children?: ReactNode;
    }>,
    tasks: [] as ScheduledTask[],
    bots: [] as import("@t3tools/contracts/scheduledTask").UltraBot[],
    botFeatures: undefined as { readonly skills: boolean; readonly cloud: boolean } | undefined,
    providers: [] as unknown[],
    uuidSeq: 0,
    preventRemove: {
      enabled: false,
      callback: null as ((arg: { data: { action: unknown } }) => void) | null,
    },
    timePicker: null as {
      value: Date;
      onValueChange: (event: unknown, selected: Date) => void;
    } | null,
  },
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: Children,
  TextInput: ({
    accessibilityLabel,
    placeholder,
    value,
    onChangeText,
    className,
  }: {
    accessibilityLabel?: string;
    placeholder?: string;
    value?: string;
    onChangeText?: (value: string) => void;
    className?: string;
  }) => (
    <input
      aria-label={accessibilityLabel}
      placeholder={placeholder}
      className={className}
      value={value ?? ""}
      onChange={(event) => onChangeText?.(event.target.value)}
    />
  ),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    className,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    className?: string;
  }) => (
    <button
      aria-label={accessibilityLabel}
      className={className}
      disabled={disabled}
      onClick={onPress}
    >
      {children}
    </button>
  ),
}));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => {},
  useIsFocused: () => useAtomValue(isFocusedAtom),
  useNavigation: () => ({
    isFocused: () => false,
    navigate: vi.fn(),
    goBack: vi.fn(),
    dispatch: vi.fn(),
  }),
  usePreventRemove: (enabled: boolean, callback: (arg: { data: { action: unknown } }) => void) => {
    mocks.preventRemove = { enabled, callback };
  },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@expo/ui/community/datetime-picker", () => ({
  DateTimePicker: (props: NonNullable<typeof mocks.timePicker>) => {
    mocks.timePicker = props;
    return null;
  },
}));
vi.mock("../../../components/ui/Dialog", () => ({ alert: mocks.alert }));
vi.mock("../../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
  ENVIRONMENT_MACHINE_SYMBOLS: {},
}));
vi.mock("../../../components/ui/Menu", () => ({
  Menu: (props: {
    accessible?: boolean;
    accessibilityRole?: string;
    accessibilityLabel?: string;
    className?: string;
    actions: readonly { id: string; title: string }[];
    onPressAction: (event: { nativeEvent: { event: string } }) => void;
    children?: ReactNode;
  }) => {
    mocks.menus.push({
      accessible: props.accessible,
      accessibilityRole: props.accessibilityRole,
      accessibilityLabel: props.accessibilityLabel,
      className: props.className,
      actions: props.actions,
      children: props.children,
    });
    return props.actions.map(({ id, title }) => (
      <button key={id} onClick={() => props.onPressAction({ nativeEvent: { event: id } })}>
        Select {title}
      </button>
    ));
  },
}));
vi.mock("../../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../components/SettingsScreen", () => ({
  SettingsScreen: ({ title, children }: { title: string; children: ReactNode }) => (
    <>
      <h1>{title}</h1>
      {children}
    </>
  ),
}));
vi.mock("../components/SettingsSection", () => ({ SettingsSection: Children }));
vi.mock("../components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => null,
}));
vi.mock("../components/ScheduledTaskPromptField", () => ({
  ScheduledTaskPromptField: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock("../../layout/workspace/useSelectWorkspaceDetail", () => ({
  useSelectWorkspaceDetail: () => vi.fn(),
}));
vi.mock("../../../state/threads", () => ({ threadFamilies: {} }));
vi.mock("../../../lib/copyTextWithHaptic", () => ({ tryCopyTextWithHaptic: vi.fn() }));
vi.mock("../../voice-input/useVoiceInputController", () => ({
  useVoiceInputController: () => ({ blocksSubmission: false, isBusy: false, discard: vi.fn() }),
}));
vi.mock("../../../components/ui/Button", () => ({
  Button: ({
    label,
    accessibilityLabel,
    onPress,
    disabled,
  }: {
    label: string;
    accessibilityLabel?: string;
    onPress: () => void;
    disabled?: boolean;
  }) => (
    <button aria-label={accessibilityLabel ?? label} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("../../../components/ui/SegmentedControl", () => ({
  SegmentedControl: ({
    options,
    onSelect,
  }: {
    options: readonly { value: string; label: string }[];
    onSelect: (value: string) => void;
  }) =>
    options.map(({ value, label }) => (
      <button key={value} onClick={() => onSelect(value)}>
        {label}
      </button>
    )),
}));
vi.mock("../../../components/ui/ThemedSwitch", () => ({
  ThemedSwitch: ({
    value,
    onValueChange,
  }: {
    value: boolean;
    onValueChange: (value: boolean) => void;
  }) => <button onClick={() => onValueChange(!value)}>Toggle enabled</button>,
}));
const migrationAtom = Atom.make(136);
const isFocusedAtom = Atom.make(true);
const botFeaturesAtom = Atom.make<
  | {
      readonly skills: boolean;
      readonly cloud: boolean;
      readonly fallbackModel?: boolean;
      readonly mutationVersion?: number;
    }
  | undefined
>(undefined);
vi.mock("../../../state/entities", () => ({
  useProjects: () => [
    { environmentId: "environment", id: "project", title: "Project", workspaceRoot: "/repo" },
    {
      environmentId: "target",
      id: "target-project",
      title: "Target project",
      workspaceRoot: "/target",
    },
  ],
  useServerConfigs: () => new Map(),
  useEnvironmentServerConfig: () => ({
    environment: {
      databaseMigration: useAtomValue(migrationAtom),
      capabilities: {
        oneTimeSchedules: true,
        scheduledTaskThreadModes: true,
        threadTags: true,
      },
      platform: { machine: "desktop" },
    },
    providers: mocks.providers,
  }),
  useQuietThreadShell: () => null,
}));
vi.mock("../settings-environment-filter", () => ({
  useSettingsEnvironmentFilter: () => ({
    selectedTargets: [{ environmentId: "environment", label: "Environment" }],
    availableTargets: [
      { environmentId: "environment", label: "Environment" },
      { environmentId: "target", label: "Target" },
    ],
    selectedProjectKey: null,
    projectGroups: [],
  }),
}));
vi.mock("../../../state/projects", () => ({ projectEnvironment: { openScratch: {} } }));
vi.mock("../../../lib/uuid", () => ({
  uuidv4: () => `bot:fixture:${++mocks.uuidSeq}`,
}));
vi.mock("../../../lib/modelOptions", () => ({
  buildModelOptions: () => [],
  resolveDefaultableModelSelection: () => null,
  resolveNewTaskModelSelection: () => null,
}));
vi.mock("../../../state/session", () => ({
  readEnvironmentScope: () => true,
  usePreparedConnection: () => ({ _tag: "None" }),
}));
vi.mock("../../../state/server", () => ({
  serverEnvironment: {
    scheduledTasksLive: () => ({}),
    upsertScheduledTask: { permissionAtom: () => Atom.make(true), __kind: "upsert" },
    setScheduledTaskEnabled: { __kind: "setEnabled" },
    runScheduledTaskNow: { __kind: "runNow" },
    deleteScheduledTask: { __kind: "delete" },
    botCommand: { __kind: "bot" },
    mutateBot: { permissionAtom: () => Atom.make(true), __kind: "mutate" },
  },
}));
vi.mock("../../../state/query", () => ({
  useEnvironmentQuery: () => {
    const botFeatures = useAtomValue(botFeaturesAtom);
    return {
      data: {
        tasks: mocks.tasks,
        bots: mocks.bots,
        ...(botFeatures ? { botFeatures } : {}),
        threads: [],
      },
    };
  },
}));
vi.mock("../../../state/use-atom-command", () => ({
  useAtomCommand: (atom?: { readonly __kind?: string }) =>
    atom?.__kind === "bot"
      ? mocks.botCommand
      : atom?.__kind === "mutate"
        ? mocks.mutateBot
        : atom?.__kind === "delete"
          ? mocks.deleteTask
          : atom?.__kind === "setEnabled"
            ? mocks.setEnabled
            : atom?.__kind === "runNow"
              ? mocks.runNow
              : mocks.upsert,
}));
vi.mock("../../../state/queries", () => ({
  usePaginatedBranches: () => ({ refs: [], data: null, error: null }),
}));
vi.mock("./botMutationSession", () => ({
  useBotMutationSend:
    () =>
    async (
      environmentId: unknown,
      input: import("@t3tools/contracts/botFleet").BotMutationInput,
    ) => {
      const result = await mocks.mutateBot({ environmentId, input });
      if (result._tag !== "Success") throw new Error("send failed");
      return result.value;
    },
}));

import { appAtomRegistry } from "../../../state/atom-registry";
import { botMutationsAtom, setBotMutationStorageForTests } from "./botMutationRuns";
import { FabSuppressionContext } from "../../home/FabScrollContext";
import { editDraft, type ScheduledTaskDraft } from "../scheduledTaskDraft";
import {
  scheduledTaskEditorSessionAtom,
  startScheduledTaskEditor,
  updateScheduledTaskEditor,
} from "../scheduled-task-editor-state";
import { SettingsScheduledTasksRouteScreen } from "../SettingsScheduledTasksRouteScreen";
import { SettingsBotsRouteScreen } from "./BotsByHostScreen";
import {
  SettingsScheduledTaskEditRouteScreen,
  SettingsScheduledTaskNewRouteScreen,
} from "./ScheduledTaskEditorRouteScreens";

const mutationFiles = new Map<string, string>();
const mutationStorage: import("@t3tools/client-runtime/bot-mutations").BotMutationStorage = {
  read: async (planId) => mutationFiles.get(planId) ?? null,
  write: async (planId, text) => void mutationFiles.set(planId, text),
  remove: async (planId) => void mutationFiles.delete(planId),
  list: async () => [...mutationFiles.keys()],
};

let root: Root;
let container: HTMLDivElement;
let fabSuppressionCount = 0;
function acquireFabSuppression() {
  let released = false;
  fabSuppressionCount += 1;
  return () => {
    if (released) return;
    released = true;
    fabSuppressionCount -= 1;
  };
}
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  fabSuppressionCount = 0;
  appAtomRegistry.set(migrationAtom, 136);
  appAtomRegistry.set(isFocusedAtom, true);
  appAtomRegistry.set(botFeaturesAtom, undefined);
  mocks.alert.mockReset();
  mocks.upsert.mockReset();
  mocks.mutateBot.mockReset();
  mutationFiles.clear();
  setBotMutationStorageForTests(mutationStorage);
  appAtomRegistry.set(botMutationsAtom, new Map());
  mocks.botCommand.mockReset();
  mocks.deleteTask.mockReset();
  mocks.setEnabled.mockReset();
  mocks.runNow.mockReset();
  mocks.menus = [];
  mocks.bots = [];
  mocks.botFeatures = undefined;
  mocks.providers = [];
  mocks.uuidSeq = 0;
  mocks.preventRemove = { enabled: false, callback: null };
  mocks.timePicker = null;
  mocks.upsert.mockResolvedValue({ _tag: "Success" });
  mocks.botCommand.mockResolvedValue({ _tag: "Success", value: { runs: [] } });
  mocks.deleteTask.mockResolvedValue({ _tag: "Success" });
  mocks.setEnabled.mockResolvedValue({ _tag: "Success" });
  mocks.runNow.mockResolvedValue({ _tag: "Success" });
  const task: ScheduledTask = {
    id: ScheduledTaskId.make("task"),
    title: "Task",
    prompt: "Prompt",
    enabled: true,
    schedule: { type: "fixed_time", timeOfDay: "05:00" },
    projectId: ProjectId.make("project"),
    threadId: null,
    sendMode: "queue",
    workspaceStrategy: { type: "root" },
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "model",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "mobile",
    createdAt: "2026-10-22T00:00:00.000Z",
    updatedAt: "2026-10-22T00:00:00.000Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  };
  mocks.tasks = [task];
  const draft = editDraft(task);
  startScheduledTaskEditor({
    environmentId: EnvironmentId.make("environment"),
    environmentLabel: "Environment",
    draft: { ...draft, schedule: { ...draft.schedule, intervalMinutes: "60" } },
  });
  act(() =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <FabSuppressionContext value={acquireFabSuppression}>
          <SettingsScheduledTaskEditRouteScreen />
        </FabSuppressionContext>
      </RegistryContext.Provider>,
    ),
  );
});
afterEach(() => {
  act(() => root.unmount());
  appAtomRegistry.set(scheduledTaskEditorSessionAtom, null);
});
function button(label: string) {
  const element = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === label,
  );
  if (!element) throw new Error(`Missing button: ${label}`);
  return element;
}
describe("scheduled task batched edits", () => {
  it("keeps the draft and refuses Bot submission until the host updates", async () => {
    const editor = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
    if (!editor) throw new Error("Missing editor");
    const renderEditor = () =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <SettingsScheduledTaskNewRouteScreen />
        </RegistryContext.Provider>,
      );
    act(() => {
      appAtomRegistry.set(migrationAtom, 135);
      startScheduledTaskEditor({
        ...editor,
        draft: {
          ...editor.draft,
          task: null,
          bot: null,
          title: "Joker",
          prompt: "Tell a new joke.",
        },
      });
      renderEditor();
    });
    expect(container.textContent).toContain("Update the host or choose another environment");
    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.botCommand).not.toHaveBeenCalled();
    act(() => appAtomRegistry.set(migrationAtom, 136));
    expect(container.textContent).not.toContain("Update the host");
    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.botCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          type: "save",
          bot: expect.objectContaining({ name: "Joker", instructions: "Tell a new joke." }),
        }),
      }),
    );
  });

  it("creates a Bot from the mobile editor without scheduling a task", async () => {
    const editor = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
    if (!editor) throw new Error("Missing editor");
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsBotsRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    expect(fabSuppressionCount).toBe(0);
    act(() => button("New Bot").click());
    const created = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
    if (!created) throw new Error("Missing new Bot draft");
    expect(created.draft).toMatchObject({ bot: null, task: null, prompt: "", title: "" });
    act(() =>
      startScheduledTaskEditor({
        ...created,
        draft: {
          ...created.draft,
          title: "Task",
          prompt: "Prompt",
          modelSelection: editor.draft.modelSelection,
        },
      }),
    );
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <SettingsScheduledTaskNewRouteScreen />
        </RegistryContext.Provider>,
      ),
    );
    expect(container.querySelector("h1")?.textContent).toBe("New Bot");
    expect(container.textContent).toContain("Standing instructions");
    expect(container.textContent).toContain("On demand only");
    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="Name"]');
    const promptLabel = Array.from(container.querySelectorAll("span")).find(
      (el) => el.textContent === "Standing instructions",
    );
    expect(nameInput).not.toBeNull();
    expect(container.querySelector('input[aria-label="Description"]')).toBeNull();
    expect(container.textContent).not.toContain("Description");
    expect(container.textContent).not.toContain("Helps you find this Bot");
    expect(promptLabel).not.toBeUndefined();
    expect(
      Boolean(nameInput!.compareDocumentPosition(promptLabel!) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(button("Add trigger")).toBeDefined();
    const runSettingsBtn = Array.from(container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Run settings"),
    );
    if (!runSettingsBtn) throw new Error("Missing Run settings button");
    act(() => runSettingsBtn.click());
    expect(container.querySelectorAll('input[aria-label="Description"]')).toHaveLength(0);
    act(() => button("Select Manage Self").click());
    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.botCommand).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: {
        type: "save",
        create: true,
        bot: expect.objectContaining({
          name: "Task",
          description: "",
          instructions: "Prompt",
          scheduling: "self",
          limitMinutes: 15,
          runtimeMode: "approval-required",
        }),
      },
    });
  });

  it("hides legacy Bot description in the list and editor while preserving it opaquely on edit", async () => {
    const legacyBot = {
      id: "bot:legacy-desc",
      name: "Monitor",
      instructions: "Watch alerts.",
      description: "Legacy hidden summary",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    mocks.bots = [legacyBot];
    mocks.tasks = [];

    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsBotsRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    expect(fabSuppressionCount).toBe(0);
    expect(container.textContent).toContain("Monitor");
    expect(container.textContent).not.toContain("Legacy hidden summary");

    act(() => button("Edit").click());
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsScheduledTaskEditRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    expect(fabSuppressionCount).toBe(1);
    expect(container.querySelector("h1")?.textContent).toBe("Edit Bot");
    expect(container.querySelector('input[aria-label="Description"]')).toBeNull();
    expect(container.textContent).not.toContain("Description");
    expect(container.textContent).not.toContain("Legacy hidden summary");

    const nameInput = container.querySelector<HTMLInputElement>('input[aria-label="Name"]');
    if (!nameInput) throw new Error("Missing Name input");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(nameInput, "Monitor v2");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.botCommand).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: {
        type: "save",
        create: false,
        bot: expect.objectContaining({
          id: "bot:legacy-desc",
          name: "Monitor v2",
          instructions: "Watch alerts.",
          description: "Legacy hidden summary",
        }),
      },
    });
  });

  it("supports adding triggers with presets and fallback names, editing with cancel, partial failure and retry without duplicating the Bot", async () => {
    const editor = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
    if (!editor) throw new Error("Missing editor");
    act(() => {
      startScheduledTaskEditor({
        ...editor,
        draft: {
          ...editor.draft,
          task: null,
          bot: null,
          botDraftId: "bot:stable-id",
          botBaseline: null,
          botTriggers: [],
          removedBotTriggerIds: [],
          title: "Joker",
          prompt: "Tell a joke.",
          runtimeMode: "approval-required",
        },
      });
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <SettingsScheduledTaskNewRouteScreen />
        </RegistryContext.Provider>,
      );
    });

    // Add first unnamed trigger with 6 hr preset -> fallback title "Every 6 hours"
    act(() => button("Add trigger").click());
    expect(container.querySelector("h1")?.textContent).toBe("New trigger");
    act(() => button("6 hr").click());
    act(() => button("Add trigger").click());
    expect(container.querySelector("h1")?.textContent).toBe("New Bot");
    expect(container.textContent).toContain("Every 6 hours");

    // Edit trigger, change to 15 min, then Cancel -> original "Every 6 hours" stays intact
    const editFirst = Array.from(container.querySelectorAll("button")).find(
      (el) => el.getAttribute("aria-label") === "Edit Every 6 hours",
    );
    if (!editFirst) throw new Error("Missing Edit Every 6 hours button");
    act(() => editFirst.click());
    expect(container.querySelector("h1")?.textContent).toBe("Edit trigger");
    act(() => button("15 min").click());
    mocks.alert.mockImplementationOnce(
      (_title: string, _msg: string, buttons?: Array<{ onPress?: () => void }>) => {
        buttons?.[1]?.onPress?.();
      },
    );
    act(() => button("Cancel").click());
    expect(container.textContent).toContain("Every 6 hours");
    expect(container.textContent).not.toContain("Every 15 minutes");

    // Add second unnamed 6 hr trigger -> unique fallback "Every 6 hours (2)"
    act(() => button("Add trigger").click());
    act(() => button("6 hr").click());
    act(() => button("Add trigger").click());
    expect(container.textContent).toContain("Every 6 hours (2)");

    // First Save Bot: Bot succeeds, trigger 1 succeeds, trigger 2 fails
    mocks.upsert
      .mockResolvedValueOnce({ _tag: "Success" })
      .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error("disk full")) });
    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.botCommand).toHaveBeenCalledTimes(1);
    expect(mocks.botCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          type: "save",
          create: true,
          bot: expect.objectContaining({ id: "bot:stable-id" }),
        }),
      }),
    );
    expect(mocks.upsert).toHaveBeenCalledTimes(2);
    const failedCall = mocks.upsert.mock.calls[1]?.[0] as { input: { id: string } } | undefined;
    if (!failedCall) throw new Error("Missing failed trigger call");
    const failedTriggerId = failedCall.input.id;
    expect(container.textContent).toContain("without duplicating the Bot");

    // Retry Save Bot: Bot is NOT duplicated, trigger 1 is NOT re-upserted, only trigger 2 retries with same ID
    mocks.upsert.mockResolvedValueOnce({ _tag: "Success" });
    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.botCommand).toHaveBeenCalledTimes(1);
    expect(mocks.upsert).toHaveBeenCalledTimes(3);
    expect(mocks.upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          id: failedTriggerId,
          botId: "bot:stable-id",
          title: "Every 6 hours (2)",
        }),
      }),
    );
  });

  it("gates skills and cloud mode on botFeatures and blocks enabled cloud Bots when cloud is unavailable", async () => {
    const editor = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
    if (!editor) throw new Error("Missing editor");
    mocks.providers = [
      {
        instanceId: ProviderInstanceId.make("codex"),
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        models: [],
        skills: [{ name: "code-review", path: "/skills/code-review", enabled: true }],
      },
    ];
    act(() => {
      appAtomRegistry.set(botFeaturesAtom, { skills: true, cloud: true });
      startScheduledTaskEditor({
        ...editor,
        draft: {
          ...editor.draft,
          task: null,
          bot: null,
          botDraftId: "bot:cloud-1",
          botBaseline: null,
          botTriggers: [],
          removedBotTriggerIds: [],
          skills: [],
          cloudMode: undefined,
          title: "Reviewer",
          prompt: "Review PRs.",
          runtimeMode: "approval-required",
        },
      });
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsScheduledTaskNewRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      );
    });
    expect(fabSuppressionCount).toBe(1);
    const botNameInput = container.querySelector<HTMLInputElement>('input[aria-label="Name"]');
    const customSkillInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Add skill by name"]',
    );
    const addSkillButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Add skill"]',
    );
    for (const input of [botNameInput, customSkillInput]) {
      expect(input?.className.split(/\s+/u).filter((token) => token.includes("min-h-"))).toEqual([
        "min-h-[44px]",
        "android:min-h-[48px]",
      ]);
    }
    expect(addSkillButton?.textContent).toBe("Add");
    expect(addSkillButton?.disabled).toBe(true);
    act(() => button("Select code-review").click());
    act(() => button("Select Cloud · Pinned host").click());
    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.botCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          type: "save",
          create: true,
          bot: expect.objectContaining({
            skills: ["code-review"],
            cloudMode: "pinned",
          }),
        }),
      }),
    );

    // The fallback model shows only where the host keeps it, and Clear saves it as none.
    const runSettings = Array.from(container.querySelectorAll("button")).find((element) =>
      element.textContent?.includes("Run settings"),
    );
    act(() => runSettings?.click());
    expect(container.textContent).not.toContain("Fallback model");
    mocks.botCommand.mockClear();
    act(() => {
      appAtomRegistry.set(botFeaturesAtom, { skills: true, cloud: true, fallbackModel: true });
      updateScheduledTaskEditor(
        (current) =>
          current
            ? {
                ...current,
                draft: {
                  ...current.draft,
                  fallbackModelSelection: {
                    instanceId: ProviderInstanceId.make("claude"),
                    model: "opus-fallback",
                  },
                },
              }
            : current,
        null,
      );
    });
    expect(container.textContent).toContain("opus-fallback");
    act(() => button("Clear fallback model").click());
    expect(container.textContent).not.toContain("opus-fallback");
    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.botCommand.mock.lastCall?.[0]).toMatchObject({
      input: { bot: { fallbackModelSelection: null } },
    });

    // Fail-closed when cloud becomes unavailable on an enabled cloud Bot
    mocks.botCommand.mockClear();
    act(() => appAtomRegistry.set(botFeaturesAtom, { skills: true, cloud: false }));
    expect(container.textContent).toContain("Cloud Bots are not configured on this host");
    expect(button("Save Bot").disabled).toBe(true);

    // Leaving focus or unmounting restores the Android Home FAB promptly
    act(() => appAtomRegistry.set(isFocusedAtom, false));
    expect(fabSuppressionCount).toBe(0);
    act(() => appAtomRegistry.set(isFocusedAtom, true));
    expect(fabSuppressionCount).toBe(1);
    act(() => root.render(null));
    expect(fabSuppressionCount).toBe(0);
  });

  it("edits a Bot with persisted triggers: upserts only edited triggers with requireExisting, preserves webhook signature/filters, and deletes only explicit removals", async () => {
    const existingBot = {
      id: "bot:existing",
      name: "Monitor",
      instructions: "Watch alerts.",
      description: "",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const intervalTask: ScheduledTask = {
      id: ScheduledTaskId.make("trig-interval"),
      botId: existingBot.id,
      title: "Heartbeat",
      prompt: "",
      enabled: true,
      schedule: { type: "interval", everyMs: 30 * 60_000 },
      projectId: existingBot.projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: existingBot.modelSelection,
      runtimeMode: existingBot.runtimeMode,
      interactionMode: existingBot.interactionMode,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const webhookTask: ScheduledTask = {
      ...intervalTask,
      id: ScheduledTaskId.make("trig-webhook"),
      title: "Disk alert",
      prompt: "Check disk usage",
      schedule: {
        type: "webhook",
        signature: {
          header: "x-hub-signature-256",
          encoding: "hex",
          prefix: "sha256=",
        },
        maxDeliveryAgeMinutes: 60,
        dedupe: { replayKey: "{{headers.delivery-id}}" },
        filters: [{ path: "body.severity", op: "equals", value: "critical" }],
      },
      webhook: { path: "/hooks/trig-webhook", url: null, hasSecret: true },
    };
    mocks.bots = [existingBot];
    mocks.tasks = [intervalTask, webhookTask];

    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsBotsRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    expect(fabSuppressionCount).toBe(0);
    act(() => button("Edit").click());
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsScheduledTaskEditRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    expect(fabSuppressionCount).toBe(1);
    expect(container.querySelector("h1")?.textContent).toBe("Edit Bot");
    expect(container.textContent).toContain("Heartbeat");
    expect(container.textContent).toContain("Disk alert");

    // Remove the persisted interval trigger via confirmation dialog
    mocks.alert.mockImplementationOnce(
      (_title: string, _msg: string, buttons?: Array<{ onPress?: () => void }>) => {
        buttons?.[1]?.onPress?.();
      },
    );
    const editHeartbeat = Array.from(container.querySelectorAll("button")).find(
      (el) => el.getAttribute("aria-label") === "Edit Heartbeat",
    );
    if (!editHeartbeat) throw new Error("Missing Edit Heartbeat button");
    act(() => editHeartbeat.click());
    act(() => button("Remove trigger").click());
    expect(container.textContent).not.toContain("Heartbeat");
    expect(container.textContent).toContain("Disk alert");

    // Edit the webhook trigger's name without touching signature/filters
    const editWebhook = Array.from(container.querySelectorAll("button")).find(
      (el) => el.getAttribute("aria-label") === "Edit Disk alert",
    );
    if (!editWebhook) throw new Error("Missing Edit Disk alert button");
    act(() => editWebhook.click());
    const nameInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Trigger name (optional)"]',
    );
    if (!nameInput) throw new Error("Missing Trigger name input");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(nameInput, "Low disk alert");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => button("Done").click());

    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.botCommand).not.toHaveBeenCalled();
    expect(mocks.deleteTask).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: { id: "trig-interval" },
    });
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: expect.objectContaining({
        id: "trig-webhook",
        requireExisting: true,
        botId: "bot:existing",
        title: "Low disk alert",
        prompt: "Check disk usage",
        schedule: { type: "webhook" },
      }),
    });
    const firstUpsert = mocks.upsert.mock.calls[0]?.[0] as
      | { input: { schedule: Record<string, unknown> } }
      | undefined;
    if (!firstUpsert) throw new Error("Missing webhook upsert call");
    const sentSchedule = firstUpsert.input.schedule;
    expect(sentSchedule).not.toHaveProperty("signature");
    expect(sentSchedule).not.toHaveProperty("maxDeliveryAgeMinutes");
    expect(sentSchedule).not.toHaveProperty("dedupe");
    expect(sentSchedule).not.toHaveProperty("filters");
  });

  it("saves trigger edits on a mutation host against the revisions the editor opened, and surfaces a moved trigger", async () => {
    appAtomRegistry.set(botFeaturesAtom, { skills: true, cloud: false, mutationVersion: 1 });
    const existingBot = {
      id: "bot:guarded",
      name: "Monitor",
      instructions: "Watch alerts.",
      description: "",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const base: ScheduledTask = {
      id: ScheduledTaskId.make("trig-heartbeat"),
      botId: existingBot.id,
      title: "Heartbeat",
      prompt: "",
      enabled: true,
      schedule: { type: "interval", everyMs: 30 * 60_000 },
      projectId: existingBot.projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: existingBot.modelSelection,
      runtimeMode: existingBot.runtimeMode,
      interactionMode: existingBot.interactionMode,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      revision: 3,
    };
    const release: ScheduledTask = {
      ...base,
      id: ScheduledTaskId.make("trig-release"),
      title: "Release",
      schedule: {
        type: "event",
        event: "git.remote_ref.updated",
        ref: "main",
        cooldownSeconds: 120,
        delaySeconds: 30,
      },
      revision: 5,
    };
    mocks.bots = [existingBot];
    mocks.tasks = [base, release];
    mocks.mutateBot.mockImplementation(
      async ({ input }: { input: import("@t3tools/contracts/botFleet").BotMutationInput }) => {
        const step = input.step;
        if (step.type !== "upsertTrigger" && step.type !== "deleteTrigger")
          throw new Error("unexpected step");
        const common = {
          version: 1,
          operationId: input.operationId,
          step: step.type,
          botId: step.botId,
          triggerId: step.triggerId,
        };
        return step.type === "deleteTrigger"
          ? {
              _tag: "Success",
              value: {
                ...common,
                status: "applied",
                appliedAt: "2026-12-20T00:00:00.000Z",
                replayed: false,
              },
            }
          : {
              _tag: "Success",
              value: {
                ...common,
                status: "conflict",
                target: "trigger",
                expectedRevision: 5,
                currentRevision: 6,
              },
            };
      },
    );

    const render = (screen: ReactElement) =>
      act(() =>
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <FabSuppressionContext value={acquireFabSuppression}>{screen}</FabSuppressionContext>
          </RegistryContext.Provider>,
        ),
      );
    render(<SettingsBotsRouteScreen />);
    act(() => button("Edit").click());
    render(<SettingsScheduledTaskEditRouteScreen />);
    // Another device edits Release after this editor opened.
    mocks.tasks = [base, { ...release, revision: 6 }];

    mocks.alert.mockImplementationOnce(
      (_title: string, _msg: string, buttons?: Array<{ onPress?: () => void }>) => {
        buttons?.[1]?.onPress?.();
      },
    );
    const open = (label: string) => {
      const element = Array.from(container.querySelectorAll("button")).find(
        (el) => el.getAttribute("aria-label") === label,
      );
      if (!element) throw new Error(`Missing ${label}`);
      act(() => element.click());
    };
    open("Edit Heartbeat");
    act(() => button("Remove trigger").click());
    open("Edit Release");
    const nameInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Trigger name (optional)"]',
    );
    if (!nameInput) throw new Error("Missing Trigger name input");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(nameInput, "Release to main");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => button("Done").click());
    await act(async () => {
      button("Save Bot").click();
    });

    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.deleteTask).not.toHaveBeenCalled();
    const steps = mocks.mutateBot.mock.calls.map(
      ([call]) =>
        (call as { input: import("@t3tools/contracts/botFleet").BotMutationInput }).input.step,
    );
    expect(steps).toEqual([
      expect.objectContaining({
        type: "upsertTrigger",
        botId: "bot:guarded",
        triggerId: "trig-release",
        expectedTriggerRevision: 5,
        trigger: expect.objectContaining({
          title: "Release to main",
          schedule: {
            type: "event",
            event: "git.remote_ref.updated",
            ref: "main",
            cooldownSeconds: 120,
            delaySeconds: 30,
          },
        }),
      }),
      {
        type: "deleteTrigger",
        botId: "bot:guarded",
        triggerId: "trig-heartbeat",
        expectedTriggerRevision: 3,
      },
    ]);
    expect(mocks.alert).toHaveBeenLastCalledWith(
      "Partial save",
      expect.stringContaining("changed on another device"),
    );
  });

  it("pauses and deletes Bot triggers from the list against their revisions on a mutation host", async () => {
    appAtomRegistry.set(botFeaturesAtom, { skills: true, cloud: false, mutationVersion: 1 });
    const bot = {
      id: "bot:guarded",
      name: "Monitor",
      instructions: "Watch alerts.",
      description: "",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const release: ScheduledTask = {
      id: ScheduledTaskId.make("trig-release"),
      botId: bot.id,
      title: "Release",
      prompt: "",
      enabled: true,
      schedule: {
        type: "event",
        event: "git.remote_ref.updated",
        ref: "main",
        cooldownSeconds: 120,
        delaySeconds: 30,
      },
      projectId: bot.projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: bot.modelSelection,
      runtimeMode: bot.runtimeMode,
      interactionMode: bot.interactionMode,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      revision: 5,
    };
    const signed: ScheduledTask = {
      ...release,
      id: ScheduledTaskId.make("trig-signed"),
      title: "Deploy hook",
      schedule: {
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
      },
      webhook: { path: "/hooks/deploy", hasSecret: true } as ScheduledTask["webhook"],
      revision: 2,
    };
    const { revision: _omitted, ...unrevised } = {
      ...release,
      id: ScheduledTaskId.make("trig-old"),
    };
    mocks.bots = [bot];
    mocks.tasks = [release, signed, { ...unrevised, title: "Old" }];
    mocks.mutateBot.mockImplementation(
      async ({ input }: { input: import("@t3tools/contracts/botFleet").BotMutationInput }) => {
        const step = input.step;
        if (step.type !== "upsertTrigger" && step.type !== "deleteTrigger")
          throw new Error("unexpected step");
        return {
          _tag: "Success",
          value: {
            version: 1,
            operationId: input.operationId,
            step: step.type,
            botId: step.botId,
            triggerId: step.triggerId,
            status: "applied",
            ...(step.type === "upsertTrigger" ? { triggerRevision: 9 } : {}),
            appliedAt: "2026-12-20T00:00:00.000Z",
            replayed: false,
          },
        };
      },
    );
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsBotsRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    const select = (label: string, index: number) => {
      const element = Array.from(container.querySelectorAll("button")).filter(
        (el) => el.textContent === label,
      )[index];
      if (!element) throw new Error(`Missing ${label} #${index}`);
      return element;
    };
    mocks.alert.mockImplementation(
      (_title: string, _msg: string, buttons?: Array<{ onPress?: () => void }>) => {
        buttons?.[1]?.onPress?.();
      },
    );
    await act(async () => select("Select Pause", 0).click());
    await act(async () => select("Select Pause", 1).click());
    await act(async () => select("Select Delete", 0).click());
    const steps = mocks.mutateBot.mock.calls.map(
      ([call]) =>
        (call as { input: import("@t3tools/contracts/botFleet").BotMutationInput }).input.step,
    );
    expect(steps).toEqual([
      {
        type: "upsertTrigger",
        botId: bot.id,
        triggerId: "trig-release",
        expectedTriggerRevision: 5,
        trigger: { title: "Release", prompt: "", enabled: false, schedule: release.schedule },
      },
      {
        type: "upsertTrigger",
        botId: bot.id,
        triggerId: "trig-signed",
        expectedTriggerRevision: 2,
        trigger: {
          title: "Deploy hook",
          prompt: "",
          enabled: false,
          schedule: { type: "webhook" },
        },
      },
      {
        type: "deleteTrigger",
        botId: bot.id,
        triggerId: "trig-release",
        expectedTriggerRevision: 5,
      },
    ]);

    // A row without a revision is refused rather than written unchecked.
    mocks.mutateBot.mockClear();
    mocks.alert.mockReset();
    await act(async () => select("Select Pause", 2).click());
    expect(mocks.alert).toHaveBeenCalledExactlyOnceWith(
      "Could not update task",
      "Reload this Bot to change it.",
    );
    expect(mocks.mutateBot).not.toHaveBeenCalled();
    expect(mocks.setEnabled).not.toHaveBeenCalled();
    expect(mocks.deleteTask).not.toHaveBeenCalled();
  });

  it("omits untouched webhook fields even when desktop concurrently enables HMAC signing and dedupe", async () => {
    const existingBot = {
      id: "bot:wh",
      name: "Alerts",
      instructions: "Handle webhooks.",
      description: "",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const unsignedTask: ScheduledTask = {
      id: ScheduledTaskId.make("trig-wh"),
      botId: existingBot.id,
      title: "Unsigned hook",
      prompt: "",
      enabled: true,
      schedule: {
        type: "webhook",
        signature: null,
        maxDeliveryAgeMinutes: null,
        dedupe: {},
      },
      projectId: existingBot.projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: existingBot.modelSelection,
      runtimeMode: existingBot.runtimeMode,
      interactionMode: existingBot.interactionMode,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
      webhook: { path: "/hooks/trig-wh", url: null, hasSecret: false },
    };
    mocks.bots = [existingBot];
    mocks.tasks = [unsignedTask];

    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsBotsRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    expect(fabSuppressionCount).toBe(0);
    act(() => button("Edit").click());
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <SettingsScheduledTaskEditRouteScreen />
        </RegistryContext.Provider>,
      ),
    );

    // Desktop concurrently enables HMAC signing and replay dedupe on the server
    mocks.tasks = [
      {
        ...unsignedTask,
        schedule: {
          type: "webhook",
          signature: {
            header: "x-hub-signature-256",
            encoding: "hex",
            prefix: "sha256=",
          },
          maxDeliveryAgeMinutes: 45,
          dedupe: { replayKey: "{{headers.x-delivery}}" },
        },
        webhook: { path: "/hooks/trig-wh", url: null, hasSecret: true },
      },
    ];

    // Mobile only renames the trigger and saves
    const editHook = Array.from(container.querySelectorAll("button")).find(
      (el) => el.getAttribute("aria-label") === "Edit Unsigned hook",
    );
    if (!editHook) throw new Error("Missing Edit Unsigned hook button");
    act(() => editHook.click());
    const nameInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Trigger name (optional)"]',
    );
    if (!nameInput) throw new Error("Missing Trigger name input");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(nameInput, "Renamed hook");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => button("Done").click());

    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          id: "trig-wh",
          requireExisting: true,
          title: "Renamed hook",
          schedule: { type: "webhook" },
        }),
      }),
    );
    const call = mocks.upsert.mock.calls[0]?.[0] as
      | { input: { schedule: Record<string, unknown> } }
      | undefined;
    expect(call?.input.schedule).not.toHaveProperty("signature");
    expect(call?.input.schedule).not.toHaveProperty("maxDeliveryAgeMinutes");
    expect(call?.input.schedule).not.toHaveProperty("dedupe");
    expect(call?.input.schedule).not.toHaveProperty("filters");
  });

  it("keeps a nested trigger edit on its own trigger when the list is reordered, deleted from, or replaced underneath it", async () => {
    const existingBot = {
      id: "bot:existing",
      name: "Monitor",
      instructions: "Watch alerts.",
      description: "",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const intervalTask: ScheduledTask = {
      id: ScheduledTaskId.make("trig-interval"),
      botId: existingBot.id,
      title: "Heartbeat",
      prompt: "",
      enabled: true,
      schedule: { type: "interval", everyMs: 30 * 60_000 },
      projectId: existingBot.projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: existingBot.modelSelection,
      runtimeMode: existingBot.runtimeMode,
      interactionMode: existingBot.interactionMode,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const webhookTask: ScheduledTask = {
      ...intervalTask,
      id: ScheduledTaskId.make("trig-webhook"),
      title: "Disk alert",
      schedule: {
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
      },
      webhook: { path: "/hooks/trig-webhook", url: null, hasSecret: true },
    };
    const eventTask: ScheduledTask = {
      ...intervalTask,
      id: ScheduledTaskId.make("trig-event"),
      title: "Ref watch",
      schedule: {
        type: "event",
        event: "git.remote_ref.updated",
        ref: "refs/heads/main",
        cooldownSeconds: 120,
        delaySeconds: 600,
      },
    };
    mocks.bots = [existingBot];
    mocks.tasks = [intervalTask, webhookTask, eventTask];
    const renderRoute = (screen: ReactElement) =>
      act(() =>
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <FabSuppressionContext value={acquireFabSuppression}>{screen}</FabSuppressionContext>
          </RegistryContext.Provider>,
        ),
      );
    const editTrigger = (title: string) => {
      const target = Array.from(container.querySelectorAll("button")).find(
        (el) => el.getAttribute("aria-label") === `Edit ${title}`,
      );
      if (!target) throw new Error(`Missing Edit ${title} button`);
      act(() => target.click());
    };
    const typeTriggerName = (value: string) => {
      const nameInput = container.querySelector<HTMLInputElement>(
        'input[aria-label="Trigger name (optional)"]',
      );
      if (!nameInput) throw new Error("Missing Trigger name input");
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(nameInput, value);
        nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const updateDraft = (update: (draft: ScheduledTaskDraft) => ScheduledTaskDraft) =>
      act(() =>
        updateScheduledTaskEditor(
          (current) => (current ? { ...current, draft: update(current.draft) } : current),
          null,
        ),
      );

    renderRoute(<SettingsBotsRouteScreen />);
    act(() => button("Edit").click());
    renderRoute(<SettingsScheduledTaskEditRouteScreen />);
    expect(container.querySelector("h1")?.textContent).toBe("Edit Bot");

    // Opened at row 1; the list rotates underneath, so row 1 is now another trigger.
    editTrigger("Disk alert");
    updateDraft((draft) => {
      const [first, ...rest] = draft.botTriggers ?? [];
      return { ...draft, botTriggers: first ? [...rest, first] : rest };
    });
    expect(container.querySelector("h1")?.textContent).toBe("Edit trigger");
    typeTriggerName("Low disk alert");
    act(() => button("Done").click());
    expect(container.querySelector("h1")?.textContent).toBe("Edit Bot");
    const afterReorder = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft;
    expect(afterReorder?.botTriggers?.map((entry) => [entry.id, entry.name, entry.dirty])).toEqual([
      ["trig-webhook", "Low disk alert", true],
      ["trig-event", "Ref watch", false],
      ["trig-interval", "Heartbeat", false],
    ]);

    // Removed while its editor is open: Done neither revives it nor edits a neighbour.
    editTrigger("Heartbeat");
    updateDraft((draft) => ({
      ...draft,
      botTriggers: (draft.botTriggers ?? []).filter((entry) => entry.id !== "trig-interval"),
      removedBotTriggerIds: [{ id: ScheduledTaskId.make("trig-interval"), title: "Heartbeat" }],
    }));
    typeTriggerName("Revived");
    act(() => button("Done").click());
    expect(mocks.alert).toHaveBeenCalledWith(
      "Trigger",
      "This trigger was removed while you were editing. Your changes were not applied.",
    );
    expect(container.querySelector("h1")?.textContent).toBe("Edit Bot");
    expect(container.textContent).not.toContain("Revived");
    expect(
      appAtomRegistry
        .get(scheduledTaskEditorSessionAtom)
        ?.current?.draft.botTriggers?.map((entry) => entry.id),
    ).toEqual(["trig-webhook", "trig-event"]);

    // Changed underneath its editor: Done refuses rather than overwriting the newer value.
    editTrigger("Ref watch");
    updateDraft((draft) => ({
      ...draft,
      botTriggers: (draft.botTriggers ?? []).map((entry) =>
        entry.id === "trig-event" ? { ...entry, eventCooldownSeconds: "900", dirty: true } : entry,
      ),
    }));
    mocks.alert.mockClear();
    act(() => button("Done").click());
    expect(mocks.alert).toHaveBeenCalledWith(
      "Trigger",
      "This trigger changed while you were editing. Your changes were not applied.",
    );
    updateDraft((draft) => ({
      ...draft,
      botTriggers: (draft.botTriggers ?? []).map((entry) =>
        entry.id === "trig-event" ? { ...entry, eventCooldownSeconds: "120", dirty: false } : entry,
      ),
    }));

    // Saving writes only the renamed trigger by ID and keeps its signature and the event untouched.
    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.deleteTask).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: { id: "trig-interval" },
    });
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: expect.objectContaining({
        id: "trig-webhook",
        requireExisting: true,
        title: "Low disk alert",
        schedule: { type: "webhook" },
      }),
    });

    // A link swapping in another Bot closes the open trigger instead of applying it there.
    editTrigger("Ref watch");
    expect(container.querySelector("h1")?.textContent).toBe("Edit trigger");
    const current = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
    if (!current) throw new Error("Missing editor");
    act(() =>
      startScheduledTaskEditor({
        ...current,
        draft: {
          ...current.draft,
          bot: null,
          botDraftId: "bot:other",
          botBaseline: null,
          botTriggers: [],
          removedBotTriggerIds: [],
          title: "Other",
        },
      }),
    );
    expect(container.querySelector("h1")?.textContent).toBe("New Bot");
    expect(container.textContent).not.toContain("Ref watch");
  });

  it("saves a Bot-only edit with zero trigger upserts across interval, once, fixed time, signed webhook and event triggers", async () => {
    const existingBot = {
      id: "bot:existing",
      name: "Monitor",
      instructions: "Watch alerts.",
      description: "",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const base: ScheduledTask = {
      id: ScheduledTaskId.make("trig-interval"),
      botId: existingBot.id,
      title: "Heartbeat",
      prompt: "",
      enabled: true,
      schedule: { type: "interval", everyMs: 30 * 60_000 },
      projectId: existingBot.projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: existingBot.modelSelection,
      runtimeMode: existingBot.runtimeMode,
      interactionMode: existingBot.interactionMode,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const triggers: ScheduledTask[] = [
      base,
      {
        ...base,
        id: ScheduledTaskId.make("trig-once"),
        title: "Launch",
        schedule: { type: "once", runAt: "2099-01-02T09:00:00.000Z" },
      },
      {
        ...base,
        id: ScheduledTaskId.make("trig-fixed"),
        title: "Morning",
        schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      },
      {
        ...base,
        id: ScheduledTaskId.make("trig-webhook"),
        title: "Disk alert",
        schedule: {
          type: "webhook",
          signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
        },
        webhook: { path: "/hooks/trig-webhook", url: null, hasSecret: true },
      },
      {
        ...base,
        id: ScheduledTaskId.make("trig-event"),
        title: "Ref watch",
        schedule: {
          type: "event",
          event: "git.remote_ref.updated",
          ref: "refs/heads/main",
          cooldownSeconds: 60,
          delaySeconds: 600,
        },
      },
    ];
    mocks.bots = [existingBot];
    mocks.tasks = triggers;
    const renderRoute = (screen: ReactElement) =>
      act(() =>
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <FabSuppressionContext value={acquireFabSuppression}>{screen}</FabSuppressionContext>
          </RegistryContext.Provider>,
        ),
      );
    renderRoute(<SettingsBotsRouteScreen />);
    act(() => button("Edit").click());
    renderRoute(<SettingsScheduledTaskEditRouteScreen />);

    // Opening and applying each trigger untouched must not mark any of them for writing.
    for (const task of triggers) {
      const target = Array.from(container.querySelectorAll("button")).find(
        (el) => el.getAttribute("aria-label") === `Edit ${task.title}`,
      );
      if (!target) throw new Error(`Missing Edit ${task.title} button`);
      act(() => target.click());
      act(() => button("Done").click());
    }
    act(() =>
      updateScheduledTaskEditor(
        (current) =>
          current
            ? { ...current, draft: { ...current.draft, prompt: "Watch alerts closely." } }
            : current,
        null,
      ),
    );
    await act(async () => {
      button("Save Bot").click();
    });
    expect(mocks.botCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        input: expect.objectContaining({
          type: "save",
          bot: expect.objectContaining({ instructions: "Watch alerts closely." }),
        }),
      }),
    );
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.deleteTask).not.toHaveBeenCalled();
  });

  it("retries a failed sibling trigger after a persisted once trigger's time has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T09:00:00Z"));
    try {
      const editor = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
      if (!editor) throw new Error("Missing editor");
      const onceRunAtLocal = (() => {
        const d = new Date("2026-12-17T09:05:00Z");
        const pad = (v: number) => String(v).padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
      })();
      act(() => {
        startScheduledTaskEditor({
          ...editor,
          draft: {
            ...editor.draft,
            task: null,
            bot: null,
            botDraftId: "bot:once-retry",
            botBaseline: null,
            botTriggers: [
              {
                id: ScheduledTaskId.make("trig-once"),
                persisted: false,
                dirty: true,
                name: "One-off",
                assignment: "",
                enabled: true,
                mode: "once",
                intervalAmount: "30",
                intervalUnit: "minutes",
                legacySubMinuteInterval: false,
                timeOfDay: "10:00",
                weekdays: [1, 2, 3, 4, 5],
                runAt: onceRunAtLocal,
                savedRunAt: "",
                signatureEnabled: false,
                signatureHeader: "x-hub-signature-256",
                signatureEncoding: "hex",
                signaturePrefix: "sha256=",
                signatureSecret: "",
                hasStoredSecret: false,
                maxDeliveryAgeMinutes: "",
                replayKey: "",
                coalesceKey: "",
                coalesceWindowSeconds: "",
                filters: [],
                savedFilters: [],
              },
              {
                id: ScheduledTaskId.make("trig-360"),
                persisted: false,
                dirty: true,
                name: "",
                assignment: "",
                enabled: true,
                mode: "interval",
                intervalAmount: "360",
                intervalUnit: "minutes",
                legacySubMinuteInterval: false,
                timeOfDay: "10:00",
                weekdays: [1, 2, 3, 4, 5],
                runAt: "",
                savedRunAt: "",
                signatureEnabled: false,
                signatureHeader: "x-hub-signature-256",
                signatureEncoding: "hex",
                signaturePrefix: "sha256=",
                signatureSecret: "",
                hasStoredSecret: false,
                maxDeliveryAgeMinutes: "",
                replayKey: "",
                coalesceKey: "",
                coalesceWindowSeconds: "",
                filters: [],
                savedFilters: [],
              },
            ],
            removedBotTriggerIds: [],
            title: "Notifier",
            prompt: "Send update.",
            runtimeMode: "approval-required",
          },
        });
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <SettingsScheduledTaskNewRouteScreen />
          </RegistryContext.Provider>,
        );
      });

      // Friendly interval summary: 360 minutes displays as Every 6 hours, never Every 360 minutes
      expect(container.textContent).toContain("Every 6 hours");
      expect(container.textContent).not.toContain("360");

      // Attempt 1: Bot + once trigger succeed, interval trigger fails
      mocks.upsert
        .mockResolvedValueOnce({ _tag: "Success" })
        .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error("transient")) });
      await act(async () => {
        button("Save Bot").click();
      });
      expect(mocks.botCommand).toHaveBeenCalledTimes(1);
      expect(mocks.upsert).toHaveBeenCalledTimes(2);
      const persistedOnce = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft
        .botTriggers?.[0];
      expect(persistedOnce?.persisted).toBe(true);
      expect(persistedOnce?.dirty).toBe(false);
      expect(persistedOnce?.savedRunAt).toBe("2026-12-17T09:05:00.000Z");

      // Advance clock past the once trigger's scheduled time and retry
      vi.setSystemTime(new Date("2026-12-17T09:10:00Z"));
      expect(button("Save Bot").disabled).toBe(false);
      mocks.upsert.mockResolvedValueOnce({ _tag: "Success" });
      await act(async () => {
        button("Save Bot").click();
      });
      expect(mocks.botCommand).toHaveBeenCalledTimes(1);
      expect(mocks.upsert).toHaveBeenCalledTimes(3);
      expect(mocks.upsert).toHaveBeenLastCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            id: "trig-360",
            title: "Every 6 hours",
            schedule: { type: "interval", everyMs: 360 * 60_000 },
          }),
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("guards Back with unsaved-changes confirmation when editing a standalone Bot trigger", () => {
    const editor = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
    if (!editor) throw new Error("Missing editor");
    act(() => {
      startScheduledTaskEditor({
        ...editor,
        draft: {
          ...editor.draft,
          task: null,
          bot: undefined,
          triggerBotId: "bot:standalone",
          title: "Standalone Bot",
          prompt: "",
        },
      });
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsScheduledTaskNewRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      );
    });
    expect(fabSuppressionCount).toBe(1);
    expect(mocks.preventRemove.enabled).toBe(false);

    // Edit trigger name -> parent removal guard becomes active
    const nameInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Trigger name (optional)"]',
    );
    if (!nameInput) throw new Error("Missing Trigger name input");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(nameInput, "Unsaved name");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(mocks.preventRemove.enabled).toBe(true);

    // Triggering Back shows standard discard confirmation instead of silently dropping edits
    act(() => mocks.preventRemove.callback?.({ data: { action: { type: "GO_BACK" } } }));
    expect(mocks.alert).toHaveBeenCalledWith(
      "Discard changes?",
      "Your unsaved changes will be lost.",
      expect.any(Array),
    );
    act(() => appAtomRegistry.set(isFocusedAtom, false));
    expect(fabSuppressionCount).toBe(0);
  });

  it("guards Back and Cancel on a dirty nested trigger, closes cleanly when untouched, and applies on Done", () => {
    const editor = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
    if (!editor) throw new Error("Missing editor");
    act(() => {
      startScheduledTaskEditor({
        ...editor,
        draft: {
          ...editor.draft,
          task: null,
          bot: null,
          botDraftId: "bot:nested-guard",
          botBaseline: null,
          botTriggers: [],
          removedBotTriggerIds: [],
          title: "Watcher",
          prompt: "Watch logs.",
          runtimeMode: "approval-required",
        },
      });
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsScheduledTaskNewRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      );
    });

    // Open nested trigger and immediately press Back while untouched -> closes without alert
    expect(fabSuppressionCount).toBe(1);
    act(() => button("Add trigger").click());
    expect(container.querySelector("h1")?.textContent).toBe("New trigger");
    expect(fabSuppressionCount).toBe(1);
    act(() => mocks.preventRemove.callback?.({ data: { action: { type: "GO_BACK" } } }));
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(container.querySelector("h1")?.textContent).toBe("New Bot");

    // Reopen nested trigger, type a name, and press Back -> prompts Discard changes?
    act(() => button("Add trigger").click());
    const nameInput = container.querySelector<HTMLInputElement>(
      'input[aria-label="Trigger name (optional)"]',
    );
    if (!nameInput) throw new Error("Missing Trigger name input");
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(nameInput, "Dirty nested");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => mocks.preventRemove.callback?.({ data: { action: { type: "GO_BACK" } } }));
    expect(mocks.alert).toHaveBeenCalledWith(
      "Discard changes?",
      "Your unsaved changes will be lost.",
      expect.any(Array),
    );
    // Keep editing leaves the nested trigger open
    expect(container.querySelector("h1")?.textContent).toBe("New trigger");

    // Cancel also prompts; choosing Discard closes the nested trigger and drops its draft
    mocks.alert.mockClear();
    mocks.alert.mockImplementationOnce(
      (_title: string, _msg: string, buttons?: Array<{ onPress?: () => void }>) => {
        buttons?.[1]?.onPress?.();
      },
    );
    act(() => button("Cancel").click());
    expect(mocks.alert).toHaveBeenCalledWith(
      "Discard changes?",
      "Your unsaved changes will be lost.",
      expect.any(Array),
    );
    expect(container.querySelector("h1")?.textContent).toBe("New Bot");
    expect(container.textContent).not.toContain("Dirty nested");
  });

  it("shows live seconds on 90s legacy intervals, avoids empty Next 3 runs on elapsed one-time triggers, and sets Bot-scoped accessible action names", () => {
    const previousZone = process.env.TZ;
    process.env.TZ = "UTC";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T10:00:00Z"));
    try {
      const botA = {
        id: "bot:alpha",
        name: "Alpha Bot",
        instructions: "Check Alpha.",
        description: "",
        enabled: true,
        projectId: ProjectId.make("project"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
        runtimeMode: "approval-required" as const,
        interactionMode: "default" as const,
        threadMode: "new_thread" as const,
        scheduling: "disabled" as const,
        limitMinutes: null,
      };
      const botB = { ...botA, id: "bot:beta", name: "Beta Bot" };
      const task90s: ScheduledTask = {
        id: ScheduledTaskId.make("trig-90s"),
        botId: botA.id,
        title: "Fast poll",
        prompt: "",
        enabled: true,
        schedule: { type: "interval", everyMs: 90_000 },
        projectId: botA.projectId,
        threadId: null,
        workspaceStrategy: { type: "root" },
        sendMode: "queue",
        modelSelection: botA.modelSelection,
        runtimeMode: botA.runtimeMode,
        interactionMode: botA.interactionMode,
        createdBy: "user",
        creationSource: "mobile",
        createdAt: "2026-12-17T09:00:00.000Z",
        updatedAt: "2026-12-17T09:00:00.000Z",
        nextRunAt: "2026-12-17T10:01:30.000Z",
        lastRunAt: null,
        lastRunStatus: "never",
        lastRunError: null,
        runCount: 0,
      };
      const elapsedOnce: ScheduledTask = {
        ...task90s,
        id: ScheduledTaskId.make("trig-elapsed"),
        title: "Past release",
        schedule: { type: "once", runAt: "2026-12-17T09:00:00.000Z" },
        nextRunAt: null,
      };
      mocks.bots = [botA, botB];
      mocks.tasks = [task90s, elapsedOnce];

      act(() =>
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <SettingsBotsRouteScreen />
          </RegistryContext.Provider>,
        ),
      );
      const editAlpha = Array.from(container.querySelectorAll("button")).find(
        (el) => el.getAttribute("aria-label") === "Edit Alpha Bot",
      );
      const addBeta = Array.from(container.querySelectorAll("button")).find(
        (el) => el.getAttribute("aria-label") === "Add trigger for Beta Bot",
      );
      expect(editAlpha?.textContent).toBe("Edit");
      expect(addBeta?.textContent).toBe("Add trigger");

      // Open Alpha Bot editor -> inspect 90s trigger preview with updated live nextRunAt & seconds
      if (!editAlpha) throw new Error("Missing Edit Alpha Bot button");
      act(() => editAlpha.click());
      act(() =>
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <SettingsScheduledTaskEditRouteScreen />
          </RegistryContext.Provider>,
        ),
      );
      mocks.tasks = [{ ...task90s, nextRunAt: "2026-12-17T10:04:30.000Z" }, elapsedOnce];
      const editFast = Array.from(container.querySelectorAll("button")).find(
        (el) => el.getAttribute("aria-label") === "Edit Fast poll",
      );
      if (!editFast) throw new Error("Missing Edit Fast poll button");
      act(() => editFast.click());
      expect(container.textContent).toContain("Keeping existing interval (Every 90 seconds)");
      expect(container.textContent).toContain("10:04:30");

      // Close 90s trigger, open elapsed one-time trigger -> must NOT render empty Next 3 runs
      act(() => button("Cancel").click());
      const editElapsed = Array.from(container.querySelectorAll("button")).find(
        (el) => el.getAttribute("aria-label") === "Edit Past release",
      );
      if (!editElapsed) throw new Error("Missing Edit Past release button");
      act(() => editElapsed.click());
      expect(container.textContent).not.toContain("Next 3 runs");
      expect(container.textContent).toContain("Scheduled time has passed.");
    } finally {
      vi.useRealTimers();
      if (previousZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousZone;
    }
  });

  it("displays friendly 6-hour interval summaries in the Bots list", () => {
    const bot = {
      id: "bot:list",
      name: "Digest",
      instructions: "Summarize.",
      description: "",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    mocks.bots = [bot];
    mocks.tasks = [
      {
        id: ScheduledTaskId.make("trig-6h"),
        botId: bot.id,
        title: "Digest check",
        prompt: "",
        enabled: true,
        schedule: { type: "interval", everyMs: 360 * 60_000 },
        projectId: bot.projectId,
        threadId: null,
        workspaceStrategy: { type: "root" },
        sendMode: "queue",
        modelSelection: bot.modelSelection,
        runtimeMode: bot.runtimeMode,
        interactionMode: bot.interactionMode,
        createdBy: "user",
        creationSource: "mobile",
        createdAt: "2026-10-22T00:00:00.000Z",
        updatedAt: "2026-10-22T00:00:00.000Z",
        nextRunAt: null,
        lastRunAt: null,
        lastRunStatus: "never",
        lastRunError: null,
        runCount: 0,
      },
    ];
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsBotsRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    expect(fabSuppressionCount).toBe(0);
    expect(container.textContent).toContain("Every 6 hours");
    expect(container.textContent).not.toContain("360");
  });

  it("submits the selected interval when saved before React commits", async () => {
    expect(fabSuppressionCount).toBe(0);
    await act(async () => {
      button("Interval").click();
      button("Save changes").click();
    });
    expect(mocks.alert).not.toHaveBeenCalled();
    expect(mocks.upsert).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: expect.objectContaining({
        id: "task",
        requireExisting: true,
        schedule: { type: "interval", everyMs: 3_600_000 },
      }),
    });
  });
  it("keeps a fixed time on a DST spring-forward day in the phone's zone", () => {
    const editor = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current;
    if (!editor) throw new Error("Missing editor");
    const previousZone = process.env.TZ;
    process.env.TZ = "America/New_York";
    vi.useFakeTimers({ toFake: ["Date"] });
    // 02:00 to 02:59 does not exist in New York on this day.
    vi.setSystemTime(new Date("2026-03-08T12:00:00-04:00"));
    try {
      act(() =>
        startScheduledTaskEditor({
          ...editor,
          draft: { ...editor.draft, schedule: { ...editor.draft.schedule, timeOfDay: "02:30" } },
        }),
      );
      const timeRow = Array.from(container.querySelectorAll("button")).find((element) =>
        element.textContent?.startsWith("Time"),
      );
      if (!timeRow) throw new Error("Missing time row");
      const label = timeRow.textContent;
      act(() => timeRow.click());
      const picker = mocks.timePicker;
      if (!picker) throw new Error("Missing time picker");
      // Native pickers keep the value's date and set the chosen local hour and minute.
      const picked = new Date(picker.value);
      picked.setHours(2, 30);
      act(() => picker.onValueChange({}, picked));
      expect({
        label,
        pickerTime: [picker.value.getHours(), picker.value.getMinutes()],
        saved: appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft.schedule
          .timeOfDay,
      }).toEqual({
        label: `Time${new Date(Date.UTC(2000, 0, 1, 2, 30)).toLocaleTimeString([], {
          hour: "numeric",
          minute: "2-digit",
          timeZone: "UTC",
        })}`,
        pickerTime: [2, 30],
        saved: "02:30",
      });
    } finally {
      vi.useRealTimers();
      if (previousZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousZone;
    }
  });

  it("separates Bots and Scheduled tasks into dedicated pages with positive and negative coverage", () => {
    const bot = {
      id: "bot:release",
      name: "Release Bot",
      instructions: "Coordinate releases.",
      description: "Hidden legacy text",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const ownedTrigger: ScheduledTask = {
      id: ScheduledTaskId.make("trig-release"),
      botId: bot.id,
      title: "Release trigger",
      prompt: "Check release tags",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId: bot.projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: bot.modelSelection,
      runtimeMode: bot.runtimeMode,
      interactionMode: bot.interactionMode,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const standaloneTask: ScheduledTask = {
      ...ownedTrigger,
      id: ScheduledTaskId.make("task-standalone"),
      botId: undefined,
      title: "Nightly cleanup",
      prompt: "Prune stale caches",
    };
    mocks.bots = [bot];
    mocks.tasks = [ownedTrigger, standaloneTask];

    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsBotsRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    expect(fabSuppressionCount).toBe(0);
    expect(container.querySelector("h1")?.textContent).toBe("Bots");
    expect(container.textContent).toContain("New Bot");
    expect(container.textContent).toContain("Release Bot");
    expect(container.textContent).toContain("Release trigger");
    expect(container.textContent).not.toContain("Nightly cleanup");
    expect(container.textContent).not.toContain("New task");
    expect(container.textContent).not.toContain("Scheduled tasks");
    expect(container.textContent).not.toContain("Hidden legacy text");

    act(() => button("New Bot").click());
    expect(appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft.bot).toBeNull();

    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsScheduledTasksRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    expect(fabSuppressionCount).toBe(0);
    expect(container.querySelector("h1")?.textContent).toBe("Scheduled tasks");
    expect(container.textContent).toContain("New task");
    expect(container.textContent).toContain("Nightly cleanup");
    expect(container.textContent).not.toContain("Release Bot");
    expect(container.textContent).not.toContain("Release trigger");
    expect(container.textContent).not.toContain("New Bot");
    expect(container.textContent).not.toContain("Add trigger");
    expect(container.textContent).not.toContain("Hidden legacy text");

    act(() => button("New task").click());
    const taskDraft = appAtomRegistry.get(scheduledTaskEditorSessionAtom)?.current?.draft;
    expect(taskDraft?.task).toBeNull();
    expect(taskDraft?.bot).toBeUndefined();
  });

  it("renders single >=48dp Android / >=44pt iOS accessible Menu targets for Bot triggers and ordinary tasks, plus Bot-scoped expanded actions", async () => {
    const bot = {
      id: "bot:light",
      name: "Home lights",
      instructions: "Check lights.",
      description: "",
      enabled: true,
      projectId: ProjectId.make("project"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
      runtimeMode: "approval-required" as const,
      interactionMode: "default" as const,
      threadMode: "new_thread" as const,
      scheduling: "disabled" as const,
      limitMinutes: null,
    };
    const botTrigger: ScheduledTask = {
      id: ScheduledTaskId.make("trig-light"),
      botId: bot.id,
      title: "Light check",
      prompt: "",
      enabled: true,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId: bot.projectId,
      threadId: null,
      workspaceStrategy: { type: "root" },
      sendMode: "queue",
      modelSelection: bot.modelSelection,
      runtimeMode: bot.runtimeMode,
      interactionMode: bot.interactionMode,
      createdBy: "user",
      creationSource: "mobile",
      createdAt: "2026-10-22T00:00:00.000Z",
      updatedAt: "2026-10-22T00:00:00.000Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    const standaloneTask: ScheduledTask = {
      ...botTrigger,
      id: ScheduledTaskId.make("task-nightly"),
      botId: undefined,
      title: "Nightly check",
    };
    mocks.bots = [bot];
    mocks.tasks = [botTrigger, standaloneTask];

    mocks.menus = [];
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <FabSuppressionContext value={acquireFabSuppression}>
            <SettingsBotsRouteScreen />
          </FabSuppressionContext>
        </RegistryContext.Provider>,
      ),
    );
    expect(fabSuppressionCount).toBe(0);

    const botTriggerMenu = mocks.menus.find(
      (menu) => menu.accessibilityLabel === "Actions for Light check · Home lights",
    );
    expect(botTriggerMenu).toBeDefined();
    expect(botTriggerMenu?.accessible).toBe(true);
    expect(botTriggerMenu?.accessibilityRole).toBe("button");
    expect(botTriggerMenu?.className).toContain("min-h-[44px]");
    expect(botTriggerMenu?.className).toContain("min-w-[44px]");
    expect(botTriggerMenu?.className).toContain("android:min-h-[48px]");
    expect(botTriggerMenu?.className).toContain("android:min-w-[48px]");
    expect(isValidElement(botTriggerMenu?.children)).toBe(true);
    const botTriggerChild = botTriggerMenu?.children as ReactElement<{
      accessible?: boolean;
      importantForAccessibility?: string;
      className?: string;
    }>;
    // Plain View child (not Pressable) prevents Android's overlapping unnamed native clickable.
    expect(botTriggerChild.type).toBe(Children);
    expect(botTriggerChild.props.accessible).toBe(false);
    expect(botTriggerChild.props.importantForAccessibility).toBe("no-hide-descendants");
    expect(botTriggerChild.props.className).toContain("min-h-[44px]");
    expect(botTriggerChild.props.className).toContain("min-w-[44px]");
    expect(botTriggerChild.props.className).toContain("android:min-h-[48px]");
    expect(botTriggerChild.props.className).toContain("android:min-w-[48px]");

    const editTriggerBtn = Array.from(container.querySelectorAll("button")).find(
      (el) => el.getAttribute("aria-label") === "Edit Light check · Home lights",
    );
    expect(editTriggerBtn?.className).toContain("min-h-[44px]");
    expect(editTriggerBtn?.className).toContain("android:min-h-[48px]");

    // Trigger menu actions still dispatch normally
    await act(async () => {
      button("Select Pause").click();
      button("Select Run now").click();
    });
    expect(mocks.setEnabled).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: { id: "trig-light", enabled: false },
    });
    expect(mocks.runNow).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: { id: "trig-light" },
    });

    // Expanding the Bot card exposes Bot-scoped accessible names for all analogous actions
    const botCardHeader = Array.from(container.querySelectorAll("button")).find((el) =>
      el.textContent?.includes("Home lightsEnabled"),
    );
    if (!botCardHeader) throw new Error("Missing Bot card header button");
    act(() => botCardHeader.click());
    expect(container.querySelector('button[aria-label="Run now, Home lights"]')?.textContent).toBe(
      "Run now",
    );
    expect(container.querySelector('button[aria-label="Pause, Home lights"]')?.textContent).toBe(
      "Pause",
    );
    expect(container.querySelector('button[aria-label="Remove, Home lights"]')?.textContent).toBe(
      "Remove",
    );
    expect(
      container.querySelector('button[aria-label="Run history, Home lights"]')?.textContent,
    ).toBe("Run history");

    // Ordinary scheduled task page keeps the same accessible Menu wrapper and actions
    mocks.menus = [];
    mocks.setEnabled.mockClear();
    mocks.runNow.mockClear();
    act(() =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <SettingsScheduledTasksRouteScreen />
        </RegistryContext.Provider>,
      ),
    );
    const taskMenu = mocks.menus.find(
      (menu) => menu.accessibilityLabel === "Actions for Nightly check",
    );
    if (!taskMenu || !isValidElement(taskMenu.children)) {
      throw new Error("Missing task menu");
    }
    expect(taskMenu.accessible).toBe(true);
    expect(taskMenu.accessibilityRole).toBe("button");
    expect(taskMenu.className).toContain("android:min-h-[48px]");
    expect(taskMenu.className).toContain("android:min-w-[48px]");
    expect(taskMenu.children.type).toBe(Children);
    await act(async () => {
      button("Select Pause").click();
    });
    expect(mocks.setEnabled).toHaveBeenCalledExactlyOnceWith({
      environmentId: "environment",
      input: { id: "task-nightly", enabled: false },
    });
  });

  it("suppresses promised next run for triggers of a paused Bot while distinguishing independently paused triggers", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-22T20:12:00.000Z"));
    try {
      const nextRunAt = "2026-10-23T02:12:00.000Z";
      const pausedBot = {
        id: "bot:joker",
        name: "Joker",
        instructions: "Tell a joke.",
        description: "",
        enabled: false,
        projectId: ProjectId.make("project"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "model" },
        runtimeMode: "approval-required" as const,
        interactionMode: "default" as const,
        threadMode: "new_thread" as const,
        scheduling: "disabled" as const,
        limitMinutes: null,
      };
      const enabledTrigger: ScheduledTask = {
        id: ScheduledTaskId.make("trig-joker-enabled"),
        botId: pausedBot.id,
        title: "Joke cadence",
        prompt: "",
        enabled: true,
        schedule: { type: "interval", everyMs: 6 * 3_600_000 },
        projectId: pausedBot.projectId,
        threadId: null,
        workspaceStrategy: { type: "root" },
        sendMode: "queue",
        modelSelection: pausedBot.modelSelection,
        runtimeMode: pausedBot.runtimeMode,
        interactionMode: pausedBot.interactionMode,
        createdBy: "user",
        creationSource: "mobile",
        createdAt: "2026-10-22T00:00:00.000Z",
        updatedAt: "2026-10-22T00:00:00.000Z",
        nextRunAt,
        lastRunAt: null,
        lastRunStatus: "never",
        lastRunError: null,
        runCount: 0,
      };
      const pausedTrigger: ScheduledTask = {
        ...enabledTrigger,
        id: ScheduledTaskId.make("trig-joker-paused"),
        title: "Muted joke",
        enabled: false,
        nextRunAt: null,
      };
      const standaloneTask: ScheduledTask = {
        ...enabledTrigger,
        id: ScheduledTaskId.make("task-standalone"),
        botId: undefined,
        title: "Standalone cadence",
      };
      mocks.bots = [pausedBot];
      mocks.tasks = [enabledTrigger, pausedTrigger, standaloneTask];

      mocks.menus = [];
      act(() =>
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <SettingsBotsRouteScreen />
          </RegistryContext.Provider>,
        ),
      );

      const enabledRow = container.querySelector('button[aria-label="Edit Joke cadence · Joker"]');
      const pausedRow = container.querySelector('button[aria-label="Edit Muted joke · Joker"]');
      expect(enabledRow?.textContent).toBe("Trigger · Joke cadenceEvery 6 hours");
      expect(enabledRow?.textContent).not.toContain("Next run");
      expect(enabledRow?.textContent).not.toContain("Paused");
      expect(pausedRow?.textContent).toBe("Trigger · Muted jokeEvery 6 hours · Paused");
      expect(
        mocks.menus
          .find((menu) => menu.accessibilityLabel === "Actions for Joke cadence · Joker")
          ?.actions.find((action) => action.id === "toggle")?.title,
      ).toBe("Pause");
      expect(
        mocks.menus
          .find((menu) => menu.accessibilityLabel === "Actions for Muted joke · Joker")
          ?.actions.find((action) => action.id === "toggle")?.title,
      ).toBe("Resume");

      // Re-enabling the parent Bot restores the next run display.
      mocks.bots = [{ ...pausedBot, enabled: true }];
      act(() =>
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <SettingsBotsRouteScreen key="enabled" />
          </RegistryContext.Provider>,
        ),
      );
      expect(
        container.querySelector('button[aria-label="Edit Joke cadence · Joker"]')?.textContent,
      ).toContain("Every 6 hours · Next run");

      // Standalone tasks keep showing their next run unaffected.
      act(() =>
        root.render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <SettingsScheduledTasksRouteScreen />
          </RegistryContext.Provider>,
        ),
      );
      expect(
        container.querySelector('button[aria-label="Edit Standalone cadence"]')?.textContent,
      ).toContain("Every 6 hours · Next run");
    } finally {
      vi.useRealTimers();
    }
  });
});
